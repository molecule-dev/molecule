package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class AppleOAuthTest {
  @Test
  void signedAppleIdentity() throws Exception {
    var mapper = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var proc =
        new ProcessBuilder("node", "../reference/apple.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = mapper.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    var generator = KeyPairGenerator.getInstance("EC");
    generator.initialize(new java.security.spec.ECGenParameterSpec("secp256r1"));
    var ec = generator.generateKeyPair();
    var env =
        Map.of(
            "OAUTH_APPLE_CLIENT_ID",
            "test-client",
            "OAUTH_APPLE_TEAM_ID",
            "team",
            "OAUTH_APPLE_KEY_ID",
            "fixture",
            "OAUTH_APPLE_PRIVATE_KEY",
            Base64.getEncoder().encodeToString(ec.getPrivate().getEncoded()));
    var http = new Http(new BondRegistry());
    List<String> calls = new ArrayList<>();
    http.setClient(
        (url, options) -> {
          calls.add(url);
          assertEquals("error", options.get("redirect"));
          assertEquals(15000, options.get("timeout"));
          Object payload;
          if (url.equals("https://appleid.apple.com/auth/keys")) {
            payload = Map.of("keys", List.of(mapper.convertValue(data.get("jwk"), Object.class)));
          } else {
            assertEquals("https://appleid.apple.com/auth/token", url);
            var form = (String) options.get("body");
            assertTrue(form.startsWith("client_id=test-client&client_secret="));
            assertTrue(
                form.endsWith(
                    "&code=code&grant_type=authorization_code&redirect_uri=https%3A%2F%2Fdemo.test"));
            payload =
                Map.of(
                    "access_token",
                    "ephemeral",
                    "refresh_token",
                    "discard",
                    "id_token",
                    data.at("/rows/0/value").asText());
          }
          return new Http.Response(200, "OK", Map.of(), payload, new Http.Request(url));
        });
    var api =
        new AppleOAuth(env, http, Clock.fixed(Instant.ofEpochSecond(1800000000), ZoneOffset.UTC));
    var signed = api.createAppleClientSecret(300).split("\\.");
    for (int i = 0; i < 2; i++)
      assertEquals(
          data.get("client").get(i), mapper.readTree(Base64.getUrlDecoder().decode(signed[i])));
    var verifier = Signature.getInstance("SHA256withECDSAinP1363Format");
    verifier.initVerify(ec.getPublic());
    verifier.update((signed[0] + "." + signed[1]).getBytes(StandardCharsets.US_ASCII));
    assertTrue(verifier.verify(Base64.getUrlDecoder().decode(signed[2])));
    assertThrows(IOException.class, () -> api.createAppleClientSecret(0));
    assertThrows(IOException.class, () -> api.createAppleClientSecret(15777001));
    var profile = api.verify("code", null, "https://demo.test").orElseThrow();
    assertEquals(data.get("profile"), mapper.<JsonNode>valueToTree(profile));
    assertEquals(13, data.get("rows").size());
    int success = 0;
    for (var row : data.get("rows")) {
      String token = row.get("value").asText();
      if (row.get("claims").isNull())
        assertThrows(IOException.class, () -> api.verifyIdToken(token));
      else {
        assertEquals(row.get("claims"), mapper.<JsonNode>valueToTree(api.verifyIdToken(token)));
        success++;
      }
    }
    assertEquals(2, success);
    assertEquals(3, calls.size());
  }
}
