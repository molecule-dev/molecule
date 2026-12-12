package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.*;
import java.net.http.*;
import java.nio.file.Path;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.annotation.Bean;

class TwoFactorRoutesTest {
  static class Fixture {
    @Bean
    TwoFactor.Provider provider() {
      return new Totp(Clock.fixed(Instant.ofEpochSecond(1720000011), ZoneOffset.UTC));
    }
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  @TempDir Path temp;
  private URI base;
  private HttpClient http;
  private String token;
  private String endpoint;

  private HttpRequest request(String path, Object body, String auth) throws Exception {
    var builder =
        HttpRequest.newBuilder(base.resolve(path))
            .header("Content-Type", "application/json")
            .timeout(Duration.ofSeconds(15));
    if (auth != null) builder.header("Authorization", "Bearer " + auth);
    if (body != null)
      builder.POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)));
    return builder.build();
  }

  private JsonNode send(String path, Object body, String auth, int status) throws Exception {
    var response = http.send(request(path, body, auth), HttpResponse.BodyHandlers.ofString());
    assertEquals(status, response.statusCode(), path);
    if (status >= 400 || status == 206) {
      assertTrue(response.headers().allValues("Set-Cookie").isEmpty());
      assertTrue(response.headers().allValues("Authorization").isEmpty());
    }
    return JSON.readTree(response.body());
  }

  private Map<String, String> signup(String username) throws Exception {
    var credentials = Map.of("username", username, "password", UUID.randomUUID().toString());
    var created = send("/api/users", credentials, null, 201);
    token = created.get("accessToken").asText();
    endpoint = "/api/users/" + created.at("/props/id").asText() + "/verify-two-factor";
    return credentials;
  }

  private JsonNode setup() throws Exception {
    var urls = send(endpoint, Map.of("action", "setup"), token, 200);
    assertTrue(urls.path("keyUrl").asText().startsWith("otpauth://totp/"));
    assertTrue(urls.path("QRImageUrl").asText().startsWith("data:image/png;base64,"));
    assertTrue(send("/api/users/me", null, token, 200).path("hasPendingTwoFactor").asBoolean());
    var process =
        new ProcessBuilder("node", "../reference/two-factor-routes.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    try (var input = process.outputWriter()) {
      input.write(urls.get("secret").asText());
    }
    var cases = JSON.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(8, cases.size());
    return cases;
  }

  private void compare(JsonNode row) throws Exception {
    assertEquals(
        row.at("/expected/body"),
        send(endpoint, row.get("body"), token, row.at("/expected/statusCode").asInt()));
  }

  @Test
  void lifecycle() throws Exception {
    var app = new SpringApplication(BootTest.App.class, Fixture.class);
    try (var context =
            (ServletWebServerApplicationContext)
                app.run(
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--molecule.two-factor=otplib",
                    "--SQLITE_PATH=" + temp.resolve("test.db"));
        var client = HttpClient.newHttpClient()) {
      http = client;
      base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort());
      var credentials = signup("alice");
      send(endpoint, Map.of("action", "setup"), null, 401);
      var rows = setup();
      compare(rows.get(0));
      var me = send("/api/users/me", null, token, 200);
      assertTrue(me.path("twoFactorEnabled").asBoolean());
      assertFalse(me.path("hasPendingTwoFactor").asBoolean(true));
      var challenge = send("/api/users/log-in", credentials, null, 206);
      assertEquals(JSON.createObjectNode().put("twoFactorRequired", true), challenge);
      var retry = new HashMap<>(credentials);
      retry.put("twoFactorToken", rows.at("/0/body/token").asText());
      assertEquals(
          "user.error.invalidTwoFactorToken",
          send("/api/users/log-in", retry, null, 403).path("errorKey").asText());
      compare(rows.get(1));
      compare(rows.get(2));
      compare(rows.get(3));
      send(endpoint, Map.of("action", "setup"), token, 429);
      send("/api/users/log-in", credentials, null, 200);
      String first = endpoint;
      signup("bob");
      send(first, Map.of("action", "setup"), token, 403);
      for (int i = 4; i < 8; i++) compare(rows.get(i));
      var race = new HashMap<>(signup("carol"));
      var cases = setup();
      compare(cases.get(0));
      race.put("twoFactorToken", cases.at("/2/body/token").asText());
      var req = request("/api/users/log-in", race, null);
      var left = http.sendAsync(req, HttpResponse.BodyHandlers.ofString());
      var right = http.sendAsync(req, HttpResponse.BodyHandlers.ofString());
      assertEquals(
          List.of(200, 403),
          java.util.stream.Stream.of(left.join(), right.join())
              .map(HttpResponse::statusCode)
              .sorted()
              .toList());
      send("/api/users/log-in", race, null, 403);
    }
  }
}
