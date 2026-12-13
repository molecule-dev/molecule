package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.*;
import java.net.http.*;
import java.nio.file.Path;
import java.security.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;

class OAuthRoutesTest {
  @TempDir Path temp;
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void publishedFlows() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/oauth-routes.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var rows = JSON.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    assertEquals(15, rows.size());
    try (var context =
            (ServletWebServerApplicationContext)
                SpringApplication.run(
                    BootTest.App.class,
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--APP_ORIGIN=https://app.example",
                    "--molecule.oauth.enabled=true",
                    "--SQLITE_PATH=" + temp.resolve("oauth.db"));
        var http = HttpClient.newHttpClient()) {
      var base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort() + "/api/users/");
      var auth = new AtomicReference<OAuth.AuthorizeUrlParams>();
      var verify = new AtomicReference<List<String>>();
      var oauth = new OAuth(context.getBean(BondRegistry.class));
      oauth.register(new OAuth.ProviderConfig("disabled", null, p -> Optional.empty()));
      oauth.register(
          new OAuth.ProviderConfig(
              "test",
              (code, verifier, redirect) -> {
                verify.set(Arrays.asList(code, verifier, redirect));
                if (code.equals("callback")) return Optional.empty();
                return Optional.of(
                    new OAuth.UserProps(
                        "login",
                        "Name",
                        null,
                        null,
                        "user@example.test",
                        !code.equals("unverified"),
                        "test",
                        code,
                        Map.of()));
              },
              p -> {
                auth.set(p);
                return Optional.of(
                    "https://login.example/?state="
                        + p.state()
                        + "&challenge="
                        + p.codeChallenge());
              }));
      var seen = new HashSet<String>();
      for (var row : rows) {
        var expected = row.get("expected");
        var request = HttpRequest.newBuilder();
        if (row.has("provider"))
          request.uri(
              base.resolve(
                  "oauth/"
                      + row.get("provider").asText()
                      + "?redirect_to="
                      + URLEncoder.encode(row.get("path").asText(), UTF_8)));
        else {
          var cookies = new StringJoiner("; ");
          row.get("cookies")
              .properties()
              .forEach(e -> cookies.add(e.getKey() + "=" + e.getValue().asText()));
          request
              .uri(base.resolve("log-in/oauth"))
              .header("Content-Type", "application/json")
              .header("Cookie", cookies.toString())
              .POST(HttpRequest.BodyPublishers.ofString(row.get("body").toString()));
        }
        var res = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertEquals(expected.get("statusCode").asInt(), res.statusCode(), res.body());
        if (expected.has("body")) assertEquals(expected.get("body"), JSON.readTree(res.body()));
        var headers = res.headers().allValues("Set-Cookie");
        if (row.has("clear")) {
          assertEquals(
              row.get("clear"),
              JSON.valueToTree(headers.stream().map(h -> h.split("=")[0]).toList()));
          for (var h : headers) assertTrue(h.contains("Max-Age=0"));
          assertEquals(
              row.get("verify"),
              Optional.ofNullable(verify.getAndSet(null)).map(JSON::valueToTree).orElse(null));
        } else {
          assertEquals(row.get("cookies").size(), headers.size());
          var values = new HashMap<String, String>();
          for (var h : headers) {
            String key = h.substring(0, h.indexOf('='));
            var options = row.get("cookies").get(key).get("options");
            assertEquals(options.get("httpOnly").asBoolean(), h.contains("HttpOnly"));
            assertEquals(options.get("secure").asBoolean(), h.contains("Secure"));
            assertTrue(h.contains("Max-Age=" + options.get("maxAge").asInt() / 1000));
            assertTrue(
                h.toLowerCase(Locale.ROOT)
                    .contains("samesite=" + options.get("sameSite").asText()));
            assertTrue(h.contains("Path=" + options.get("path").asText()));
            values.put(
                key, URLDecoder.decode(h.substring(h.indexOf('=') + 1, h.indexOf(';')), UTF_8));
          }
          if (!headers.isEmpty())
            assertEquals(
                row.at("/cookies/oauth_redirect/value").asText(), values.get("oauth_redirect"));
          if (res.statusCode() == 302) {
            var p = auth.getAndSet(null);
            assertEquals(row.get("redirectUri").asText(), p.redirectUri());
            assertEquals(row.get("method").asText(), p.codeChallengeMethod().name());
            assertTrue(p.state().matches("[a-f0-9]{64}"));
            assertTrue(seen.add(p.state()));
            assertEquals(values.get("oauth_state"), p.state());
            String verifier = values.get("oauth_verifier");
            assertTrue(verifier.matches("[A-Za-z0-9_-]{43}"));
            assertTrue(seen.add(verifier));
            assertEquals(
                Base64.getUrlEncoder()
                    .withoutPadding()
                    .encodeToString(
                        MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(UTF_8))),
                p.codeChallenge());
            assertEquals(
                "https://login.example/?state=" + p.state() + "&challenge=" + p.codeChallenge(),
                res.headers().firstValue("location").orElseThrow());
          }
        }
      }
    }
  }

  @Test
  void storedSubject() throws Exception {
    try (var context =
            (ServletWebServerApplicationContext)
                SpringApplication.run(
                    BootTest.App.class,
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--molecule.oauth.enabled=true",
                    "--SQLITE_PATH=" + temp.resolve("users.db"));
        var http = HttpClient.newHttpClient()) {
      var oauth = new OAuth(context.getBean(BondRegistry.class));
      oauth.register(
          new OAuth.ProviderConfig(
              "test",
              (code, v, r) ->
                  Optional.of(
                      new OAuth.UserProps(
                          "login",
                          "Name",
                          null,
                          null,
                          "user@example.test",
                          !code.equals("unverified"),
                          "test",
                          code,
                          Map.of())),
              null));
      var base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort() + "/api/users/");
      String id = null;
      for (String code : List.of("first", "first", "unverified", "duplicate")) {
        var request =
            HttpRequest.newBuilder(base.resolve("log-in/oauth"))
                .header("Content-Type", "application/json")
                .header("Cookie", "oauth_state=real")
                .POST(
                    HttpRequest.BodyPublishers.ofString(
                        JSON.writeValueAsString(
                            Map.of("state", "real", "server", "test", "code", code))))
                .build();
        var res = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (code.equals("duplicate")) {
          assertEquals(409, res.statusCode());
          continue;
        }
        assertEquals(200, res.statusCode(), res.body());
        var body = JSON.readTree(res.body());
        assertEquals(1, body.size());
        String current = body.at("/props/id").asText();
        assertFalse(current.isEmpty());
        if (code.equals("unverified")) {
          assertNotEquals(id, current);
          assertFalse(body.at("/props/email").isTextual());
        } else {
          if (id != null) assertEquals(id, current);
          id = current;
        }
        var session =
            http.send(
                HttpRequest.newBuilder(base.resolve("me"))
                    .header(
                        "Authorization", res.headers().firstValue("authorization").orElseThrow())
                    .build(),
                HttpResponse.BodyHandlers.ofString());
        assertEquals(200, session.statusCode());
        assertTrue(session.body().contains(current));
      }
    }
  }
}
