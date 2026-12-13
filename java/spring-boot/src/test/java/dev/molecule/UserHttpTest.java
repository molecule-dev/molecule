package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.URI;
import java.net.http.*;
import java.nio.file.Path;
import java.time.Duration;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.env.*;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class UserHttpTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static JsonNode reference;
  @TempDir Path temp;

  @BeforeAll
  static void published() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/user.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    reference = JSON.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
  }

  private static HttpRequest.Builder request(URI base, String path) {
    return HttpRequest.newBuilder(base.resolve(path))
        .header("Content-Type", "application/json")
        .timeout(Duration.ofSeconds(15));
  }

  @Test
  void publishedSignup() throws Exception {
    try (var context =
            (ServletWebServerApplicationContext)
                SpringApplication.run(
                    BootTest.App.class,
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--APP_ORIGIN=https://trusted.example/path",
                    "--SALT_ROUNDS=10",
                    "--SQLITE_PATH=" + temp.resolve("users.db"));
        var http = HttpClient.newHttpClient()) {
      var base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort());
      for (String origin : List.of("https://trusted.example", "https://trusted.example.other")) {
        var preflight =
            http.send(
                request(base, "/api/users")
                    .header("Origin", origin)
                    .header("Access-Control-Request-Headers", "authorization, content-type")
                    .header("Access-Control-Request-Method", "POST")
                    .method("OPTIONS", HttpRequest.BodyPublishers.noBody())
                    .build(),
                HttpResponse.BodyHandlers.ofString());
        assertEquals(204, preflight.statusCode());
        assertEquals("", preflight.body());
        assertEquals(
            origin.equals("https://trusted.example") ? List.of(origin) : List.of(),
            preflight.headers().allValues("Access-Control-Allow-Origin"));
        assertEquals(
            List.of("authorization, content-type"),
            preflight.headers().allValues("Access-Control-Allow-Headers"));
        assertEquals(
            List.of("true"), preflight.headers().allValues("Access-Control-Allow-Credentials"));
      }
      var rows = reference.required("rows");
      assertEquals(11, rows.size());
      for (var row : rows) {
        var response =
            http.send(
                request(base, "/api/users")
                    .POST(HttpRequest.BodyPublishers.ofString(row.required("body").toString()))
                    .build(),
                HttpResponse.BodyHandlers.ofString());
        var expected = row.required("expected");
        assertEquals(expected.required("statusCode").asInt(), response.statusCode());
        assertEquals(expected.required("body"), JSON.readTree(response.body()));
        assertTrue(response.headers().allValues("Set-Cookie").isEmpty());
      }
      var body =
          JSON.writeValueAsString(
              Map.of("email", "reader@example.invalid", "password", UUID.randomUUID().toString()));
      var signup =
          http.send(
              request(base, "/api/users").POST(HttpRequest.BodyPublishers.ofString(body)).build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(201, signup.statusCode());
      String token = JSON.readTree(signup.body()).required("accessToken").asText();
      assertTrue(
          signup.headers().firstValue("Authorization").orElseThrow().equals("Bearer " + token));
      for (String label : List.of("token", "Bearer", "bearer", "Token")) {
        var self =
            http.send(
                request(base, "/api/users/me")
                    .header("Authorization", label + "  " + token)
                    .GET()
                    .build(),
                HttpResponse.BodyHandlers.ofString());
        assertEquals(200, self.statusCode());
        assertTrue(token.equals(JSON.readTree(self.body()).required("accessToken").textValue()));
      }
      // Simulate overlapping browser requests that were dispatched with the same prior JWT.
      var tokens = context.getBean(SessionTokens.class);
      long now = java.time.Instant.now().getEpochSecond();
      var session = tokens.verify(token, now).orElseThrow();
      var prior =
          tokens.sign(
              new SessionTokens.Claims(
                  session.id(),
                  session.userId(),
                  session.deviceId(),
                  session.iat() - 7200,
                  session.exp() - 7200));
      var read = request(base, "/api/users/me").header("Cookie", "token=" + prior).GET().build();
      var first = http.sendAsync(read, HttpResponse.BodyHandlers.ofString());
      var second = http.sendAsync(read, HttpResponse.BodyHandlers.ofString());
      for (var response : List.of(first.get(), second.get())) {
        assertEquals(200, response.statusCode());
        assertTrue(response.headers().firstValue("Authorization").isEmpty());
        assertFalse(JSON.readTree(response.body()).has("accessToken"));
        var newCookie =
            response.headers().allValues("Set-Cookie").stream()
                .filter(c -> c.startsWith("token="))
                .findFirst()
                .orElseThrow();
        assertTrue(newCookie.contains("HttpOnly"));
        var rotated =
            tokens.verify(newCookie.substring(6, newCookie.indexOf(';')), now).orElseThrow();
        assertEquals(session.id(), rotated.id());
        assertEquals(session.deviceId(), rotated.deviceId());
        assertEquals(session.userId(), rotated.userId());
        assertTrue(rotated.iat() > session.iat() - 7200);
      }
      var logout =
          request(base, "/api/users/logout")
              .header("Cookie", "token=" + token)
              .POST(HttpRequest.BodyPublishers.noBody());
      assertEquals(
          401,
          http.send(
                  logout
                      .copy()
                      .header("Sec-Fetch-Site", "cross-site")
                      .header("Origin", "https://untrusted.invalid")
                      .build(),
                  HttpResponse.BodyHandlers.discarding())
              .statusCode());
      assertEquals(
          200, http.send(logout.build(), HttpResponse.BodyHandlers.discarding()).statusCode());
      assertEquals(401, http.send(read, HttpResponse.BodyHandlers.discarding()).statusCode());
      assertEquals(
          401,
          http.send(
                  request(base, "/api/users/me")
                      .header("Authorization", "Bearer " + token)
                      .GET()
                      .build(),
                  HttpResponse.BodyHandlers.discarding())
              .statusCode());
    }
  }

  @Test
  void publishedCookies() throws Exception {
    var cases = reference.required("cookies");
    assertEquals(4, cases.size());
    var registry = new BondRegistry();
    var env = new StandardEnvironment();
    env.getPropertySources().remove("systemEnvironment");
    registry.bond("jwt", RsaSessionTokens.load(env));
    registry.bond(
        "database",
        new JdbcResourceStore(
            new DriverManagerDataSource("jdbc:sqlite:" + temp.resolve("cookies.db"))));
    registry.bond("password", new PasswordBonds("bcrypt", "10"));
    for (var c : cases) {
      env.getPropertySources()
          .addFirst(
              new MapPropertySource(
                  "mode",
                  Map.of(
                      "NODE_ENV",
                      c.required("production").asBoolean() ? "production" : "development",
                      "MOL_CROSS_SITE_COOKIES",
                      c.required("preview").asBoolean() ? "1" : "0")));
      var response =
          new UserRoutes(registry, env)
              .createAccount(
                  Map.of(
                      "username",
                      UUID.randomUUID().toString(),
                      "password",
                      UUID.randomUUID().toString()));
      assertEquals(201, response.getStatusCode().value());
      var cookies = response.getHeaders().get("Set-Cookie");
      assertNotNull(cookies);
      assertEquals(3, cookies.size());
      var options = c.required("options");
      for (String name :
          List.of(c.required("token").asText(), c.required("session").asText(), "mol_auth")) {
        var cookie =
            cookies.stream().filter(s -> s.startsWith(name + "=")).findFirst().orElseThrow();
        assertEquals(!name.equals("mol_auth"), cookie.contains("; HttpOnly"));
        assertEquals(options.required("secure").asBoolean(), cookie.contains("; Secure"));
        assertEquals(
            options.path("partitioned").asBoolean(false), cookie.contains("; Partitioned"));
        assertTrue(
            cookie
                .toLowerCase(Locale.ROOT)
                .contains("samesite=" + options.required("sameSite").asText()));
        assertTrue(cookie.contains("; Path=" + options.required("path").asText()));
      }
    }
  }

  @Test
  void publishedAuthThrottle() throws Exception {
    try (var context =
            (ServletWebServerApplicationContext)
                SpringApplication.run(
                    BootTest.App.class,
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--SQLITE_PATH=" + temp.resolve("limits.db"));
        var http = HttpClient.newHttpClient()) {
      var base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort());
      var clock =
          java.time.Clock.fixed(
              java.time.Instant.ofEpochMilli(reference.required("now").asLong()),
              java.time.ZoneOffset.UTC);
      new RateLimit(context.getBean(BondRegistry.class)).setProvider(new MemoryRateLimit(clock));
      var attempts = reference.required("attempts");
      assertEquals(11, attempts.size());
      int i = 0;
      for (var row : attempts) {
        var response =
            http.send(
                request(base, i++ % 2 == 0 ? "/api/users" : "/api/users/log-in")
                    .POST(HttpRequest.BodyPublishers.ofString(row.required("body").toString()))
                    .build(),
                HttpResponse.BodyHandlers.ofString());
        row.required("headers")
            .properties()
            .forEach(
                entry ->
                    assertEquals(
                        entry.getValue().asText(),
                        response.headers().firstValue(entry.getKey()).orElseThrow()));
        if (row.required("next").asBoolean()) {
          assertEquals(i % 2 == 1 ? 400 : 403, response.statusCode());
          assertTrue(response.headers().allValues("Retry-After").isEmpty());
        } else {
          assertEquals(429, row.required("status").asInt());
          assertEquals(row.required("status").asInt(), response.statusCode());
          assertEquals(row.required("error"), JSON.readTree(response.body()));
        }
      }
    }
  }

  @Test
  void publishedResourceFrameworkAndUserRoutes() throws Exception {
    var refProc =
        new ProcessBuilder("node", "../reference/batch2d-contracts.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var ref = JSON.readTree(refProc.getInputStream());
    assertEquals(0, refProc.waitFor());

    // Compare @molecule/api-resource route helpers against published 1.7.0
    assertEquals(ref.path("queryStringTrim").asText(), ResourceFramework.queryString("  hello  "));
    assertNull(ResourceFramework.queryString("   "));
    assertEquals(ref.path("queryLimitClamped").asInt(), ResourceFramework.queryLimit("500"));
    assertEquals(ref.path("queryLimitMin").asInt(), ResourceFramework.queryLimit("0"));
    assertEquals(ref.path("queryOffsetClamped").asInt(), ResourceFramework.queryOffset("-5"));
    assertEquals(ref.path("queryOffsetValid").asInt(), ResourceFramework.queryOffset("25"));
    assertEquals(
        ref.path("userId").asText(),
        ResourceFramework.getUserId(Map.of("session", Map.of("userId", "u-99"))));

    // Compare adaptHandler / createRequestHandler (mapRequest, short-circuit, mapResponse)
    var adapted =
        ResourceFramework.createRequestHandler(
            req -> new ResourceFramework.Response(201, Map.of("props", req.body())),
            new ResourceFramework.HandlerOptions(
                req -> {
                  if (req.body() instanceof Map<?, ?> m && m.containsKey("account"))
                    return ResourceFramework.RequestAdaptation.body(m.get("account"));
                  return ResourceFramework.RequestAdaptation.respond(
                      ResourceFramework.respondError(422, "custom.missing", "Missing account"));
                },
                res ->
                    res.statusCode() == 201
                        ? new ResourceFramework.Response(
                            201, Map.of("X-Adapted", "1"), Map.of("wrapped", res.body()))
                        : res));
    var okRes =
        adapted.handle(
            new ResourceFramework.Request(
                "POST",
                "/items",
                Map.of(),
                Map.of(),
                Map.of(),
                Map.of("account", Map.of("name", "Ada")),
                new HashMap<>()));
    assertEquals(ref.path("adaptedStatus").asInt(), okRes.statusCode());
    assertEquals("1", okRes.headers().get("X-Adapted"));
    var shortRes =
        adapted.handle(
            new ResourceFramework.Request(
                "POST", "/items", Map.of(), Map.of(), Map.of(), Map.of(), new HashMap<>()));
    assertEquals(ref.path("shortCircuitStatus").asInt(), shortRes.statusCode());

    // Generic Resource CRUD factories on SQLite Database.Store
    var ds = new DriverManagerDataSource("jdbc:sqlite:" + temp.resolve("res-framework.db"));
    var db = new JdbcDatabase(ds);
    db.query(
        "CREATE TABLE IF NOT EXISTS widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, \"createdAt\" TEXT NOT NULL, \"updatedAt\" TEXT NOT NULL)",
        List.of());
    var desc = new ResourceFramework.Resource("Widget", "widgets", null);
    var created = ResourceFramework.create(desc, db).apply(Map.of("name", "Sprocket"));
    assertEquals(201, created.statusCode());
    @SuppressWarnings("unchecked")
    String wid =
        (String)
            ((Map<String, Object>) ((Map<String, Object>) created.body()).get("props")).get("id");
    assertEquals(200, ResourceFramework.read(desc, db).apply(wid).statusCode());
    assertEquals(
        200, ResourceFramework.update(desc, db).apply(wid, Map.of("name", "Gear")).statusCode());
    assertEquals(200, ResourceFramework.query(desc, db).apply(null).statusCode());
    assertEquals(200, ResourceFramework.del(desc, db).apply(wid).statusCode());
    assertEquals(404, ResourceFramework.read(desc, db).apply(wid).statusCode());

    // Full UserRoutes lifecycle: GET /:id, PATCH username/email, forgot/reset password, plan,
    // DELETE /:id
    try (var context =
            (ServletWebServerApplicationContext)
                SpringApplication.run(
                    BootTest.App.class,
                    "--server.address=127.0.0.1",
                    "--server.port=0",
                    "--SALT_ROUNDS=10",
                    "--SQLITE_PATH=" + temp.resolve("user-full.db"));
        var http = HttpClient.newHttpClient()) {
      var base = URI.create("http://127.0.0.1:" + context.getWebServer().getPort());
      var reg =
          http.send(
              request(base, "/api/users")
                  .POST(
                      HttpRequest.BodyPublishers.ofString(
                          JSON.writeValueAsString(
                              Map.of(
                                  "email",
                                  "full@example.invalid",
                                  "username",
                                  "fulluser",
                                  "password",
                                  "StrongPass123!"))))
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(201, reg.statusCode());
      var regJson = JSON.readTree(reg.body());
      String uid = regJson.path("user").path("id").asText();
      String tok = regJson.path("accessToken").asText();

      var readRes =
          http.send(
              request(base, "/api/users/" + uid)
                  .header("Authorization", "Bearer " + tok)
                  .GET()
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, readRes.statusCode());

      var emptyPatch =
          http.send(
              request(base, "/api/users/" + uid)
                  .header("Authorization", "Bearer " + tok)
                  .method("PATCH", HttpRequest.BodyPublishers.ofString("{}"))
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(400, emptyPatch.statusCode());

      var patchPlan =
          http.send(
              request(base, "/api/users/plan")
                  .header("Authorization", "Bearer " + tok)
                  .method("PATCH", HttpRequest.BodyPublishers.ofString("{\"planKey\":\"pro\"}"))
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, patchPlan.statusCode());

      var forgot =
          http.send(
              request(base, "/api/users/forgot-password")
                  .POST(HttpRequest.BodyPublishers.ofString("{\"email\":\"full@example.invalid\"}"))
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, forgot.statusCode());

      var delRes =
          http.send(
              request(base, "/api/users/" + uid)
                  .header("Authorization", "Bearer " + tok)
                  .DELETE()
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, delRes.statusCode());
    }
  }
}
