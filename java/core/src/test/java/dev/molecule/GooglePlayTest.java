package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.security.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class GooglePlayTest {
  @Test
  void publishedPublisher() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/play-store.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var keys = KeyPairGenerator.getInstance("RSA").generateKeyPair();
    var service =
        json.writeValueAsString(
            Map.of(
                "client_email",
                "app@example.test",
                "private_key",
                Base64.getEncoder().encodeToString(keys.getPrivate().getEncoded())));
    var sut =
        new GooglePlay(
            registry,
            Map.of(
                "GOOGLE_PLAY_PACKAGE_NAME", "app.test", "GOOGLE_API_SERVICE_KEY_OBJECT", service),
            clock);
    var grants = new AtomicInteger();
    assertEquals(240, data.get("rows").size());
    for (var row : data.get("rows")) {
      var calls = new AtomicInteger();
      new Http(registry)
          .setClient(
              (url, options) -> {
                assertEquals("manual", options.get("redirect"));
                if (url.equals("https://oauth2.googleapis.com/token")) {
                  assertEquals("POST", options.get("method"));
                  grants.incrementAndGet();
                  var form = options.get("body").toString();
                  assertTrue(
                      form.startsWith(
                          "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion="));
                  var parts = form.split("assertion=")[1].split("\\.");
                  var decoder = Base64.getUrlDecoder();
                  var claims = json.readTree(decoder.decode(parts[1]));
                  assertEquals(
                      "https://www.googleapis.com/auth/androidpublisher",
                      claims.get("scope").asText());
                  assertEquals(url, claims.get("aud").asText());
                  assertEquals("app@example.test", claims.get("iss").asText());
                  assertEquals(clock.instant().getEpochSecond(), claims.get("iat").asLong());
                  assertEquals(3600, claims.get("exp").asLong() - claims.get("iat").asLong());
                  try {
                    var verifier = Signature.getInstance("SHA256withRSA");
                    verifier.initVerify(keys.getPublic());
                    verifier.update((parts[0] + "." + parts[1]).getBytes(UTF_8));
                    assertTrue(verifier.verify(decoder.decode(parts[2])));
                  } catch (GeneralSecurityException ex) {
                    throw new AssertionError(ex);
                  }
                  return new Http.Response(
                      200,
                      "OK",
                      Map.of(),
                      Map.of("access_token", "demo", "expires_in", 3600),
                      new Http.Request(url));
                }
                var request = row.get("calls").get(calls.getAndIncrement());
                assertEquals(request.get("url").asText(), url);
                assertEquals(request.get("method").asText(), options.get("method"));
                assertEquals(Map.of("Authorization", "Bearer demo"), options.get("headers"));
                return new Http.Response(
                    200,
                    "OK",
                    Map.of(),
                    row.get(url.contains("/products/") ? "purchase" : "subscription"),
                    new Http.Request(url));
              });
      var product = row.get("product").asText();
      assertEquals(
          row.get("normalized"),
          json.readTree(
              json.writeValueAsBytes(
                  GooglePlay.normalizeSubscription(row.get("subscription"), product))));
      assertEquals(
          row.get("verified"),
          json.valueToTree(sut.verifyPurchase(row.get("token").asText(), product)));
      assertEquals(
          row.get("notification"), json.valueToTree(sut.parseNotification(row.get("body"))));
      assertEquals(row.get("calls").size(), calls.get());
    }
    assertEquals(1, grants.get());
  }
}
