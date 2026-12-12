package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class Step3ContractTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  @TempDir Path tempDir;

  private JsonNode runRef() throws Exception {
    var pb =
        new ProcessBuilder("node", "../reference/step3-contracts.mjs").redirectErrorStream(false);
    pb.environment().put("JWT_KEYS_DIR", tempDir.resolve("jwt-keys").toString());
    var proc = pb.start();
    String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    assertEquals(0, proc.waitFor(), "step3-contracts.mjs failed: " + err);
    String[] lines = out.strip().split("\n");
    return JSON.readTree(lines[lines.length - 1]);
  }

  @Test
  @SuppressWarnings("unchecked")
  void publishedAiTools() throws Exception {
    var ref = runRef().required("aiTools");
    assertEquals(List.of("src/a.ts", "src/b.ts"), AiTools.expandBraceGlob("src/{a,b}.ts"));
    assertEquals(ref.path("quotedPlain").asText(), AiTools.shellQuote("hello"));
    assertEquals(ref.path("quotedSpace").asText(), AiTools.shellQuote("a'b c"));
    assertEquals(ref.path("envTrue").asBoolean(), AiTools.isEnvFilePath(".env.local"));
    assertEquals(ref.path("envFalse").asBoolean(), AiTools.isEnvFilePath("src/app.ts"));
    assertEquals(ref.path("validGlob").asBoolean(), AiTools.isValidGlob("**/*.ts"));
    assertEquals(ref.path("invalidGlob").asBoolean(), AiTools.isValidGlob("src/{a,b}.ts"));
    assertFalse(
        AiTools.redactSecrets("OPENAI_API_KEY=sk-1234567890abcdef1234")
            .contains("1234567890abcdef"));
    assertEquals(ref.path("redactedHasSecret").asBoolean(), false);

    Path root = tempDir.resolve("proj");
    Files.createDirectories(root);
    var backend = AiTools.createLocalBackend(root);
    var tools = AiTools.buildTools(backend, AiTools.ToolOptions.defaults());
    var byName = new LinkedHashMap<String, Ai.Tool>();
    for (var t : tools) byName.put(t.name(), t);

    // write_file + read_file (single & batched) + edit_file + search_files + find_files + path
    // guard
    byName
        .get("write_file")
        .execute()
        .execute(Map.of("path", "src/hello.txt", "content", "alpha\nbeta\n"));
    var read =
        (Map<String, Object>)
            byName.get("read_file").execute().execute(Map.of("file", "src/hello.txt"));
    assertEquals("alpha\nbeta\n", read.get("content"));

    // Path traversal blocked by guard
    var escaped =
        (Map<String, Object>)
            byName.get("read_file").execute().execute(Map.of("path", "../../etc/passwd"));
    assertNotNull(escaped.get("error"));

    // Edit & search & find & exec
    byName
        .get("edit_file")
        .execute()
        .execute(Map.of("path", "src/hello.txt", "old_string", "beta", "new_string", "gamma"));
    var searched =
        (Map<String, Object>)
            byName.get("search_files").execute().execute(Map.of("pattern", "gamma"));
    assertEquals(1, ((List<?>) searched.get("matches")).size());
    var found =
        (Map<String, Object>)
            byName.get("find_files").execute().execute(Map.of("pattern", "**/*.txt"));
    assertEquals(List.of("src/hello.txt"), found.get("files"));
    var execRes =
        (Map<String, Object>)
            byName.get("exec_command").execute().execute(Map.of("cmd", "echo ok"));
    assertEquals(0, execRes.get("exitCode"));
    assertTrue(String.valueOf(execRes.get("stdout")).contains("ok"));

    // Deferred catalog + agent prompt
    var catalog = AiTools.createDeferredToolCatalog(tools, List.of("read_file"));
    assertEquals(2, catalog.select().size());
    catalog.loader().execute().execute(Map.of("names", List.of("write_file")));
    assertEquals(3, catalog.select().size());
    assertTrue(
        AiTools.buildAgentPrompt("Coder", tools, "Docs", List.of("skill-a")).contains("read_file"));
  }

  @Test
  void publishedDockerComposeStaging() throws Exception {
    var ref = runRef().required("staging");
    assertEquals(ref.path("nodeImage").asText(), DockerComposeStaging.NODE_DEPLOYMENT_IMAGE);
    var parsed = DockerComposeStaging.parseComposeVersion("Docker Compose version v2.29.1");
    assertEquals(ref.path("vOk").path("major").asInt(), parsed.major());
    assertEquals(ref.path("vOk").path("minor").asInt(), parsed.minor());
    assertEquals(
        ref.path("vSuffTrue").asBoolean(),
        DockerComposeStaging.isComposeVersionSufficient(
            new DockerComposeStaging.ComposeVersion(2, 24)));
    assertEquals(
        ref.path("vSuffFalse").asBoolean(),
        DockerComposeStaging.isComposeVersionSufficient(
            new DockerComposeStaging.ComposeVersion(2, 20)));
    assertEquals(
        ref.path("port1").asInt(), DockerComposeStaging.fallbackPort(4000, "feat-auth", 100));
    assertEquals(
        ref.path("port2").asInt(), DockerComposeStaging.fallbackPort(4000, "fix-billing", 100));
    assertEquals(
        ref.path("healthyTrue").asBoolean(),
        DockerComposeStaging.isContainerHealthy(
            new DockerComposeStaging.ContainerStatus("api", "running", "healthy")));
    assertEquals(
        ref.path("healthyFalse").asBoolean(),
        DockerComposeStaging.isContainerHealthy(
            new DockerComposeStaging.ContainerStatus("api", "running", "unhealthy")));
    assertEquals(
        ref.path("statusText").asText(),
        DockerComposeStaging.containerStatus(
            new DockerComposeStaging.ContainerStatus("api", "running", "")));
    assertEquals(ref.path("statusMissing").asText(), DockerComposeStaging.containerStatus(null));

    assertThrows(
        IllegalArgumentException.class, () -> DockerComposeStaging.assertSafeSlug("bad; rm -rf /"));
    String yaml =
        DockerComposeStaging.generateComposeFile(
            new DockerComposeStaging.ComposeSpec(
                "feat-auth", 4100, 3100, 5500, "postgresql", Map.of()));
    assertTrue(yaml.contains("name: molecule-feat-auth"));
    assertTrue(yaml.contains("healthcheck:"));
    assertTrue(
        DockerComposeStaging.generateApiDockerfile()
            .contains(DockerComposeStaging.NODE_DEPLOYMENT_IMAGE));
    assertTrue(DockerComposeStaging.generateNginxConf(null).contains("proxy_pass http://api:4000"));
  }

  @Test
  void publishedMockServerAndTestingUtils() throws Exception {
    var ref = runRef();
    var mockRef = ref.required("mockServer");
    assertEquals(mockRef.path("maxDelay").asInt(), MockApiServer.MAX_MOCK_DELAY_MS);
    var rng = MockApiServer.createSeededRandom(42);
    assertEquals(mockRef.path("r1").asDouble(), rng.getAsDouble(), 1e-12);
    assertEquals(mockRef.path("r2").asDouble(), rng.getAsDouble(), 1e-12);
    assertEquals(
        mockRef.path("uuid1").asText(),
        MockApiServer.seededUUID(MockApiServer.createSeededRandom(1234)));
    assertEquals(mockRef.path("apiPath1").asText(), MockApiServer.toApiPath("/items"));
    assertEquals(mockRef.path("apiPath2").asText(), MockApiServer.toApiPath("/api/items"));

    Path fixDir = tempDir.resolve("fixtures");
    Files.createDirectories(fixDir);
    Files.writeString(fixDir.resolve("items.json"), "[{\"id\":\"i-1\",\"name\":\"One\"}]");
    var routes = MockApiServer.loadFixturesFromDirectory(fixDir);
    try (var server = MockApiServer.createMockServer("127.0.0.1", 0, routes);
        var http = HttpClient.newHttpClient()) {
      var ok =
          http.send(
              HttpRequest.newBuilder(server.baseUri().resolve("/api/items")).GET().build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, ok.statusCode());
      assertEquals("i-1", JSON.readTree(ok.body()).get(0).path("id").asText());

      // State override beats ?_state until clearState
      server.setState("GET /items", new MockApiServer.EndpointState("error", 503, null, null));
      var err =
          http.send(
              HttpRequest.newBuilder(server.baseUri().resolve("/api/items?_state=empty"))
                  .GET()
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(503, err.statusCode());
      server.clearState("GET /items");
      var empty =
          http.send(
              HttpRequest.newBuilder(server.baseUri().resolve("/api/items?_state=empty"))
                  .GET()
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals(200, empty.statusCode());
      assertEquals("[]", empty.body());

      // Unmatched & invalid-state headers
      var unmatched =
          http.send(
              HttpRequest.newBuilder(server.baseUri().resolve("/api/does-not-exist?_state=bogus"))
                  .GET()
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertEquals("true", unmatched.headers().firstValue("X-Mock-Unmatched").orElse(""));
      assertEquals("bogus", unmatched.headers().firstValue("X-Mock-Invalid-State").orElse(""));
    }

    // TestingUtils parity
    var testRef = ref.required("testing");
    var spy = TestingUtils.createSpy((Integer x) -> x * 2);
    assertEquals(testRef.path("spyOut").asInt(), spy.invoke(21));
    assertEquals(testRef.path("spyCount").asInt(), spy.callCount());
    var cache = TestingUtils.createMockCache();
    cache.set("k", JSON.readTree("{\"ok\":true}"), 60);
    assertEquals(testRef.path("cacheVal"), cache.get("k").orElseThrow());
    assertEquals(testRef.path("manyLen").asInt(), TestingUtils.createMany(3, i -> i).size());
    assertTrue(TestingUtils.createUserFixture(null, null, null).id().length() > 10);
    assertTrue(TestingUtils.createSessionFixture("u1").exp() > 0);
    assertEquals("u1", TestingUtils.createDeviceFixture("u1", null).userId());
    assertEquals(12, TestingUtils.randomString(12).length());
    assertTrue(TestingUtils.randomEmail().contains("@"));
    var def = TestingUtils.<String>createDeferred();
    def.complete("done");
    assertEquals("done", def.join());
    assertNotNull(
        TestingUtils.expectThrows(
            () -> {
              throw new IllegalStateException("boom");
            }));
  }

  @Test
  void publishedHttpFrameworkAdapters() throws Exception {
    var ref = runRef().required("frameworks");
    assertTrue(ref.path("honoBody").asBoolean());
    assertTrue(ref.path("honoCors").asBoolean());
    assertTrue(ref.path("honoCookieVerified").asBoolean());
    assertTrue(ref.path("honoBondsFn").asBoolean());
    assertTrue(ref.path("honoServerFn").asBoolean());
    assertTrue(ref.path("expressBondsFn").asBoolean());

    // Signed cookie interop parity across Hono / Fastify / NestJS
    String header =
        HttpFrameworkAdapters.CookieParserAdapters.serializeCookie(
            "sid", "val-1", Map.of("httpOnly", true, "path", "/"), "super-secret");
    String raw = header.split(";")[0].split("=", 2)[1];
    int dot = raw.lastIndexOf('.');
    assertTrue(
        HttpFrameworkAdapters.CookieParserAdapters.verifyCookie(
            raw.substring(2, dot), raw.substring(dot + 1), "super-secret"));
    assertFalse(
        HttpFrameworkAdapters.CookieParserAdapters.verifyCookie(
            raw.substring(2, dot), raw.substring(dot + 1), "wrong-secret"));

    // Setup default bonds and create server across all 4 frameworks
    for (String fw : List.of("express", "hono", "fastify", "nestjs")) {
      var registry = new BondRegistry();
      HttpFrameworkAdapters.DefaultBonds.setupDefaultBonds(
          fw, registry, Map.of("NODE_ENV", "production"));
      assertTrue(new Cors(registry).hasCors());
      assertTrue(new CookieParser(registry).hasCookieParser());
      assertTrue(new BodyParser(registry).hasBodyParser());
      assertTrue(new Jwt(registry).hasProvider());
      assertTrue(new RateLimit(registry).hasProvider());
      var srv = HttpFrameworkAdapters.ServerDefaults.createServer(fw, 4000, true);
      assertEquals("nosniff", srv.securityHeaders().get("X-Content-Type-Options"));
      assertTrue(srv.securityHeaders().containsKey("Strict-Transport-Security"));
    }

    assertEquals(
        ref.path("classified400").asInt(),
        HttpFrameworkAdapters.ServerDefaults.classifyTaggedError(
                new ExpressBodyParser.BodyParseException(
                    400, "bad.req", "entity.parse.failed", "bad"))
            .statusCode());
    assertEquals(
        401,
        HttpFrameworkAdapters.DefaultBonds.requireAuth(
                new ResourceFramework.Request(
                    "GET", "/x", Map.of(), Map.of(), Map.of(), null, Map.of()))
            .statusCode());
    assertEquals(
        403,
        HttpFrameworkAdapters.DefaultBonds.requireOwnership(
                new ResourceFramework.Request(
                    "GET",
                    "/x",
                    Map.of(),
                    Map.of(),
                    Map.of(),
                    null,
                    Map.of("session", Map.of("userId", "u1"))),
                "u2")
            .statusCode());
  }
}
