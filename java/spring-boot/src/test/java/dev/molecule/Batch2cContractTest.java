package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class Batch2cContractTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  @TempDir Path tempDir;

  private static JsonNode runNode(String... args) throws Exception {
    var cmd = new ArrayList<String>();
    cmd.add("node");
    cmd.add("../reference/batch2c-contracts.mjs");
    cmd.addAll(Arrays.asList(args));
    var proc = new ProcessBuilder(cmd).redirectErrorStream(false).start();
    String stdout = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String stderr = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    int code = proc.waitFor();
    assertEquals(0, code, "Node helper failed: " + stderr);
    return JSON.readTree(stdout);
  }

  @Test
  @SuppressWarnings("unchecked")
  void publishedJwtInterop() throws Exception {
    var vec = runNode("jwt-vectors");
    var provider = new JsonWebToken();
    var registry = new BondRegistry();
    var jwt =
        new Jwt(
            registry,
            Map.of(
                "JWT_ALGORITHM",
                "RS256",
                "JWT_PRIVATE_KEY",
                vec.required("rsaPrivate").asText().replace("\n", "\\n")));
    jwt.setProvider(provider);
    assertTrue(jwt.hasProvider());
    assertEquals("RS256", jwt.algorithm());
    assertEquals("RS256", Jwt.resolveJwtAlgorithm("invalid-alg"));

    // Verify tokens minted by published @molecule/api-jwt-jsonwebtoken across HS256, RS256, PS256,
    // ES256
    var hsClaims =
        (Map<String, Object>)
            provider.verify(
                vec.required("hs256").asText(),
                new Jwt.VerifyOptions(
                    List.of("HS256"), null, "mol", "u-42", null, null, null, false),
                vec.required("secret").asText());
    assertEquals("admin", hsClaims.get("role"));

    var rsClaims =
        (Map<String, Object>)
            jwt.verify(
                vec.required("rs256").asText(),
                new Jwt.VerifyOptions(
                    List.of("RS256"), null, "mol", "u-42", null, null, null, false));
    assertEquals("admin", rsClaims.get("role"));

    var psClaims =
        (Map<String, Object>)
            provider.verify(
                vec.required("ps256").asText(),
                new Jwt.VerifyOptions(
                    List.of("PS256"), null, "mol", "u-42", null, null, null, false),
                vec.required("rsaPublic").asText());
    assertEquals("admin", psClaims.get("role"));

    var esClaims =
        (Map<String, Object>)
            provider.verify(
                vec.required("es256").asText(),
                new Jwt.VerifyOptions(
                    List.of("ES256"), null, "mol", "u-42", null, null, null, false),
                vec.required("ecPublic").asText());
    assertEquals("admin", esClaims.get("role"));

    // Mint in Java across HS256, RS256, PS256, ES256 and verify in published Node jsonwebtoken!
    for (var entry :
        List.of(
            Map.entry(
                "HS256", List.of(vec.required("secret").asText(), vec.required("secret").asText())),
            Map.entry(
                "RS256",
                List.of(vec.required("rsaPrivate").asText(), vec.required("rsaPublic").asText())),
            Map.entry(
                "PS256",
                List.of(vec.required("rsaPrivate").asText(), vec.required("rsaPublic").asText())),
            Map.entry(
                "ES256",
                List.of(vec.required("ecPrivate").asText(), vec.required("ecPublic").asText())))) {
      String alg = entry.getKey();
      String token =
          provider.sign(
              Map.of("userId", "java-user", "tier", "pro"),
              new Jwt.SignOptions(
                  alg, "15m", null, "app", "java-issuer", "j-1", "java-user", null, null),
              entry.getValue().get(0));
      var nodeInput =
          JSON.writeValueAsString(
              Map.of(
                  "token",
                  token,
                  "options",
                  Map.of(
                      "algorithms",
                      List.of(alg),
                      "issuer",
                      "java-issuer",
                      "audience",
                      "app",
                      "subject",
                      "java-user"),
                  "key",
                  entry.getValue().get(1)));
      var nodeRes = runNode("jwt-verify", nodeInput);
      assertEquals("java-user", nodeRes.path("verified").path("userId").asText());
      assertEquals(alg, nodeRes.path("decoded").path("header").path("alg").asText());
    }

    // Complete decode & error parity
    var decoded =
        (Jwt.Decoded) jwt.decode(vec.required("rs256").asText(), new Jwt.DecodeOptions(true, true));
    assertEquals("RS256", decoded.header().get("alg"));
    assertNull(jwt.decode("not.a.jwt.at.all"));
    assertThrows(
        IllegalArgumentException.class,
        () -> provider.sign(Map.of("a", 1), Jwt.SignOptions.defaults(), ""));
    assertThrows(
        IllegalArgumentException.class,
        () -> provider.sign(Map.of("a", 1), new Jwt.SignOptions("none", "1h"), "secret"));
    assertThrows(
        IllegalArgumentException.class,
        () ->
            provider.verify(
                vec.required("hs256").asText(),
                new Jwt.VerifyOptions(
                    List.of("HS256"), null, "wrong-issuer", null, null, null, null, false),
                vec.required("secret").asText()));

    // Key generation & writeKeys
    var written = Jwt.writeKeys(tempDir.resolve("keys"));
    assertTrue(Files.exists(tempDir.resolve("keys/jwt_private_key.pem")));
    assertTrue(Files.exists(tempDir.resolve("keys/jwt_public_key.pem")));
    assertEquals(written.publicKey(), Jwt.derivePublicKey(written.privateKey()).orElseThrow());
  }

  @Test
  @SuppressWarnings("unchecked")
  void publishedExpressBodyParser() throws Exception {
    var ref = runNode("body-parser");
    assertEquals(
        ref.path("urlEncodedTrue").asBoolean(),
        ExpressBodyParser.isUrlEncoded("application/x-www-form-urlencoded; charset=UTF-8"));
    assertEquals(
        ref.path("urlEncodedFalse").asBoolean(),
        ExpressBodyParser.isUrlEncoded("application/json"));
    assertEquals(
        ref.path("multipartTrue").asBoolean(),
        ExpressBodyParser.isMultipartBody("multipart/form-data; boundary=abc"));
    assertEquals(
        ref.path("multipartFalse").asBoolean(),
        ExpressBodyParser.isMultipartBody("application/json"));

    var factory = new ExpressBodyParser();
    var middleware = factory.provider();

    // JSON parsing + rawBody preservation
    var jsonAttrs = new HashMap<String, Object>();
    jsonAttrs.put("rawBody", "{\"hello\":\"world\",\"count\":3}");
    var jsonReq = simpleReq("application/json", jsonAttrs);
    var errRef = new Throwable[1];
    middleware.handle(jsonReq, simpleRes(), e -> errRef[0] = e);
    assertNull(errRef[0]);
    assertEquals("{\"hello\":\"world\",\"count\":3}", jsonAttrs.get("rawBody"));
    assertEquals("world", ((Map<String, Object>) jsonAttrs.get("body")).get("hello"));

    // Malformed JSON -> 400 middleware.error.badRequest
    var badAttrs = new HashMap<String, Object>();
    badAttrs.put("rawBody", "{invalid");
    middleware.handle(simpleReq("application/json", badAttrs), simpleRes(), e -> errRef[0] = e);
    assertInstanceOf(ExpressBodyParser.BodyParseException.class, errRef[0]);
    var badEx = (ExpressBodyParser.BodyParseException) errRef[0];
    assertEquals(400, badEx.statusCode());
    assertEquals("middleware.error.badRequest", badEx.errorKey());

    // Custom JSON limit -> 413 middleware.error.payloadTooLarge
    var smallParser = factory.create(new BodyParser.JsonOptions("10b", true, null));
    var bigAttrs = new HashMap<String, Object>();
    bigAttrs.put("rawBody", "{\"payload\":\"too-long-for-10-bytes\"}");
    smallParser.handle(simpleReq("application/json", bigAttrs), simpleRes(), e -> errRef[0] = e);
    assertInstanceOf(ExpressBodyParser.BodyParseException.class, errRef[0]);
    assertEquals(413, ((ExpressBodyParser.BodyParseException) errRef[0]).statusCode());
    assertEquals(
        "middleware.error.payloadTooLarge",
        ((ExpressBodyParser.BodyParseException) errRef[0]).errorKey());

    // URL-encoded parsing with JSON field coercion and >100 field 413 rejection
    var formAttrs = new HashMap<String, Object>();
    formAttrs.put("rawBody", "name=alice&age=30&tags=%5B%22a%22%2C%22b%22%5D");
    middleware.handle(
        simpleReq("application/x-www-form-urlencoded; charset=UTF-8", formAttrs),
        simpleRes(),
        e -> errRef[0] = e);
    assertNull(errRef[0]);
    var formBody = (Map<String, Object>) formAttrs.get("body");
    assertEquals("alice", formBody.get("name"));
    assertEquals(30, formBody.get("age"));
    assertEquals(List.of("a", "b"), formBody.get("tags"));

    var tooMany = new StringBuilder();
    for (int i = 0; i < 101; i++) {
      if (i > 0) tooMany.append("&");
      tooMany.append("f").append(i).append("=1");
    }
    var tooManyEx =
        assertThrows(
            ExpressBodyParser.BodyParseException.class,
            () -> ExpressBodyParser.parseUrlEncoded(tooMany.toString()));
    assertEquals(413, tooManyEx.statusCode());

    // Multipart leaves body initialized to {} without touching stream
    var multiAttrs = new HashMap<String, Object>();
    middleware.handle(
        simpleReq("multipart/form-data; boundary=xyz", multiAttrs),
        simpleRes(),
        e -> errRef[0] = e);
    assertNull(errRef[0]);
    assertEquals(Map.of(), multiAttrs.get("body"));
  }

  @Test
  void publishedDatabaseDialectsAndMigrator() throws Exception {
    var ref = runNode("sql-dialect");
    assertEquals(ref.path("sqliteLedger").asText(), SqlMigrator.MIGRATION_LEDGER);
    assertEquals(ref.path("pgLedger").asText(), SqlMigrator.MIGRATION_LEDGER);
    assertEquals(ref.path("mysqlLedger").asText(), SqlMigrator.MIGRATION_LEDGER);

    var sqlitePh =
        SqlDialect.convertPlaceholdersSqlite(
            "SELECT * FROM t WHERE b = $2 AND a = $1 AND c = $2", List.of("A", "B"));
    assertEquals(ref.path("sqlitePh").path("text").asText(), sqlitePh.text());
    assertEquals(List.of("B", "A", "B"), sqlitePh.values());

    var mysqlPh =
        SqlDialect.convertPlaceholdersMysql(
            "SELECT * FROM t WHERE b = $2 AND a = $1", List.of("A", "B"));
    assertEquals("SELECT * FROM t WHERE b = ? AND a = ?", mysqlPh.text());
    assertEquals(List.of("B", "A"), mysqlPh.values());
    assertEquals(
        ref.path("mysqlUniquePartialSupport").asText(),
        SqlDialect.mysqlCapabilities().get("unique-partial-index").support());
    assertEquals(
        ref.path("pgLocalTrue").asBoolean(),
        SqlDialect.isLocalUrl("postgres://localhost:5432/app"));
    assertEquals(
        ref.path("pgLocalFalse").asBoolean(),
        SqlDialect.isLocalUrl("postgres://db.prod.example.com:5432/app"));

    // Refuse mismatched parameter counts like PostgreSQL
    assertThrows(
        IllegalArgumentException.class,
        () -> SqlDialect.convertPlaceholdersSqlite("SELECT $1, $3", List.of("a", "b")));
    assertThrows(
        IllegalArgumentException.class,
        () -> SqlDialect.convertPlaceholdersSqlite("SELECT $1", List.of("a", "b")));
    assertThrows(
        IllegalArgumentException.class,
        () -> SqlDialect.convertPlaceholdersSqlite("SELECT $1, ?", List.of("a", "b")));

    String sampleDdl =
        """
            CREATE TABLE IF NOT EXISTS "items" (
              "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              "data" JSONB DEFAULT '{}'::jsonb,
              "created_at" TIMESTAMPTZ DEFAULT now(),
              "updated_at" TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS "idx_items_data" ON "items" USING gin ("data");
            ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "note" TEXT;
        """;
    String translatedSqlite = SqlDialect.translateDdlToSqlite(sampleDdl);
    assertEquals(ref.path("sqliteDdl").asText().trim(), translatedSqlite.trim());

    assertEquals("unsupported", ref.path("mysqlUniquePartialSupport").asText());
    var err =
        assertThrows(
            SqlDialect.UnsupportedSqlFeatureError.class,
            () ->
                SqlDialect.translateDdlToMysql(
                    "CREATE UNIQUE INDEX idx_default_pm ON payment_methods (user_id) WHERE is_default = true;",
                    "001.sql"));
    assertEquals("unique-partial-index", err.feature());
    assertEquals("001.sql", err.source());

    assertEquals(ref.path("coercedBool").asInt(), SqlDialect.coerceSqliteParam(true));
    assertEquals(ref.path("coercedObj").asText(), SqlDialect.coerceSqliteParam(Map.of("a", 1)));
    var rows = new ArrayList<Map<String, Object>>();
    var row = new LinkedHashMap<String, Object>();
    row.put("active", 1);
    row.put("meta", "{\"k\":2}");
    rows.add(row);
    SqlDialect.normalizeSqliteRows(
        rows,
        List.of(
            new SqlDialect.ColumnMeta("active", "BOOLEAN"),
            new SqlDialect.ColumnMeta("meta", "JSONB")));
    assertEquals(true, rows.getFirst().get("active"));
    assertEquals(Map.of("k", 2), rows.getFirst().get("meta"));

    // End-to-end SQLite migration runner + idempotency + ADD/DROP COLUMN IF [NOT] EXISTS
    Path migDir = tempDir.resolve("migrations");
    Files.createDirectories(migDir);
    Files.writeString(
        migDir.resolve("001_init.sql"),
        """
        CREATE TABLE IF NOT EXISTS "notes" (
          "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "title" TEXT NOT NULL,
          "created_at" TIMESTAMPTZ DEFAULT now()
        );
        ALTER TABLE "notes" ADD COLUMN IF NOT EXISTS "summary" TEXT;
        ALTER TABLE "notes" DROP COLUMN IF EXISTS "legacy_col";
        """);
    var ds = new DriverManagerDataSource("jdbc:sqlite:" + tempDir.resolve("mig.db"));
    var first = SqlMigrator.runMigrations(ds, SqlMigrator.Engine.SQLITE, migDir);
    assertEquals(List.of("001_init.sql"), first.applied());
    assertFalse(first.adopted());
    var second = SqlMigrator.runMigrations(ds, SqlMigrator.Engine.SQLITE, migDir);
    assertTrue(second.applied().isEmpty());
    assertEquals(List.of("001_init.sql"), second.skipped());

    // Verify JdbcDatabase stats() + ping()
    var jdbc = new JdbcDatabase(ds);
    jdbc.ping();
    assertEquals(1, jdbc.stats().total());
    jdbc.end();
    assertEquals(0, jdbc.stats().total());

    // Discrete env resolution + SSL derivation
    assertTrue(SqlDialect.isLocalUrl("postgres://localhost:5432/app"));
    assertFalse(SqlDialect.isLocalUrl("postgres://db.prod.example.com:5432/app"));
    assertNotNull(
        SqlDialect.derivePostgresSsl("postgres://db.prod.example.com:5432/app", Map.of()));
    assertNull(SqlDialect.derivePostgresSsl("postgres://localhost:5432/app", Map.of()));
    assertEquals(
        "postgresql://u:p@h:5433/d",
        SqlDialect.resolvePostgresUrl(
            Map.of(
                "PGHOST",
                "h",
                "PGPORT",
                "5433",
                "PGDATABASE",
                "d",
                "PGUSER",
                "u",
                "PGPASSWORD",
                "p")));
    assertEquals(
        "mysql://u:p@h:3307/d",
        SqlDialect.resolveMysqlUrl(
            Map.of(
                "MYSQL_HOST",
                "h",
                "MYSQL_PORT",
                "3307",
                "MYSQL_DATABASE",
                "d",
                "MYSQL_USER",
                "u",
                "MYSQL_PASSWORD",
                "p")));
  }

  @Test
  void publishedS3ContractAndDiscreteEnvHelpers() throws Exception {
    var ref = runNode("s3-contract");
    var jsCases = ref.path("cases");
    var javaCases =
        List.of(
            S3Uploads.bucketProtectionMeets(
                new S3Uploads.BucketProtection(
                    "Enabled",
                    new S3Uploads.ObjectLockInfo(true, "COMPLIANCE", 30, null),
                    "2026-01-01T00:00:00Z"),
                "GOVERNANCE",
                30),
            S3Uploads.bucketProtectionMeets(
                new S3Uploads.BucketProtection(
                    "Suspended",
                    new S3Uploads.ObjectLockInfo(false, null, null, null),
                    "2026-01-01T00:00:00Z"),
                "COMPLIANCE",
                90),
            S3Uploads.bucketProtectionMeets(
                new S3Uploads.BucketProtection(
                    "Enabled",
                    new S3Uploads.ObjectLockInfo(true, "GOVERNANCE", 10, null),
                    "2026-01-01T00:00:00Z"),
                "COMPLIANCE",
                30),
            S3Uploads.bucketProtectionMeets(
                new S3Uploads.BucketProtection(
                    "Enabled",
                    new S3Uploads.ObjectLockInfo(true, "COMPLIANCE", null, 1),
                    "2026-01-01T00:00:00Z"),
                "COMPLIANCE",
                365));
    for (int i = 0; i < javaCases.size(); i++) {
      assertEquals(jsCases.get(i).path("ok").asBoolean(), javaCases.get(i).ok());
      var expectedReasons = new ArrayList<String>();
      jsCases.get(i).path("reasons").forEach(r -> expectedReasons.add(r.asText()));
      assertEquals(expectedReasons, javaCases.get(i).reasons());
    }

    var envCfg =
        S3Uploads.configFromEnv(
            Map.of(
                    "BUCKET_NAME",
                    "tigris-bucket",
                    "AWS_ENDPOINT_URL_S3",
                    "https://fly.storage.tigris.dev",
                    "AWS_REGION",
                    "auto",
                    "AWS_S3_FORCE_PATH_STYLE",
                    "true")
                ::get);
    var jsEnv = ref.path("envCfg");
    assertEquals(jsEnv.path("bucket").asText(), envCfg.bucket());
    assertEquals(jsEnv.path("endpoint").asText(), envCfg.endpoint());
    assertEquals(jsEnv.path("region").asText(), envCfg.region());
    assertEquals(jsEnv.path("forcePathStyle").asBoolean(), envCfg.forcePathStyle());

    // Cache / Queue / RateLimit discrete env resolution
    assertEquals(
        URI.create("redis://:pw@rhost:6380/2"),
        Caches.resolveRedisUri(
            Map.of(
                    "REDIS_HOST",
                    "rhost",
                    "REDIS_PORT",
                    "6380",
                    "REDIS_PASSWORD",
                    "pw",
                    "REDIS_DB",
                    "2")
                ::get));
    assertEquals(
        "mhost:11212",
        Caches.resolveMemcachedServers(
            Map.of("MEMCACHED_HOST", "mhost", "MEMCACHED_PORT", "11212")::get));
    assertEquals(
        URI.create("amqp://u:p@qhost:5673/app"),
        Queues.resolveRabbitUri(
            Map.of(
                    "RABBITMQ_HOST",
                    "qhost",
                    "RABBITMQ_PORT",
                    "5673",
                    "RABBITMQ_USER",
                    "u",
                    "RABBITMQ_PASSWORD",
                    "p",
                    "RABBITMQ_VHOST",
                    "app")
                ::get));
  }

  @Test
  void publishedDopplerMixpanelPostHogContracts() throws Exception {
    var ref = runNode("analytics-doppler");
    assertEquals("from-env", ref.path("fallbackVal").asText());
    assertTrue(ref.path("strictThrew").asBoolean());
    assertFalse(ref.path("dopplerAvail").asBoolean());
    assertEquals(1, ref.path("mixpanelHits").asInt());

    // Doppler stub server: caching, set/delete invalidation, syncToEnv, isAvailable, 401
    // fail-closed latch
    var store = new LinkedHashMap<String, String>();
    store.put("API_KEY", "v1");
    store.put("DB_PASS", "s1");
    var statusOverride = new AtomicInteger(200);
    var downloadCalls = new AtomicInteger(0);
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/v3/configs/config/secrets/download",
        ex -> {
          downloadCalls.incrementAndGet();
          int st = statusOverride.get();
          byte[] body =
              st == 200
                  ? JSON.writeValueAsBytes(store)
                  : "{\"messages\":[\"denied\"]}".getBytes(StandardCharsets.UTF_8);
          ex.getResponseHeaders().add("Content-Type", "application/json");
          ex.sendResponseHeaders(st, body.length);
          ex.getResponseBody().write(body);
          ex.close();
        });
    server.createContext(
        "/v3/configs/config/secrets",
        ex -> {
          var reqBody = JSON.readTree(ex.getRequestBody().readAllBytes());
          reqBody
              .path("secrets")
              .properties()
              .forEach(e -> store.put(e.getKey(), e.getValue().asText()));
          byte[] body = "{\"success\":true}".getBytes(StandardCharsets.UTF_8);
          ex.getResponseHeaders().add("Content-Type", "application/json");
          ex.sendResponseHeaders(200, body.length);
          ex.getResponseBody().write(body);
          ex.close();
        });
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort() + "/v3";
      var doppler =
          new DopplerSecrets(
              new DopplerSecrets.Options("dp.st.test", "proj", "dev", 60_000L, true, base),
              Map.of("API_KEY", "stale-env")::get);
      assertEquals(Optional.of("v1"), doppler.get("API_KEY"));
      assertEquals(Optional.of("s1"), doppler.get("DB_PASS"));
      assertEquals(1, downloadCalls.get()); // second read served from TTL cache
      assertTrue(doppler.isAvailable()); // bypasses cache
      assertEquals(2, downloadCalls.get());

      doppler.set("API_KEY", "v2");
      assertEquals(Optional.of("v2"), doppler.get("API_KEY")); // invalidated cache
      doppler.syncToEnv(List.of("API_KEY", "DB_PASS"));
      assertEquals("v2", doppler.syncedEnv().get("API_KEY"));

      // 401/403 must fail closed even when fallbackToEnv=true
      statusOverride.set(401);
      doppler.delete("TEMP"); // invalidate cache so next get hits Doppler
      assertThrows(DopplerSecrets.AccessDeniedException.class, () -> doppler.get("API_KEY"));

      // Missing token fallbackToEnv=true vs false
      var fallbackOnly =
          new DopplerSecrets(
              new DopplerSecrets.Options("", null, null, null, true, base),
              Map.of("FALLBACK_KEY", "from-env")::get);
      assertEquals(Optional.of("from-env"), fallbackOnly.get("FALLBACK_KEY"));
      assertFalse(fallbackOnly.isAvailable());

      var strictMissing =
          new DopplerSecrets(
              new DopplerSecrets.Options("", null, null, null, false, base),
              Map.of("FALLBACK_KEY", "from-env")::get);
      assertThrows(IOException.class, () -> strictMissing.get("FALLBACK_KEY"));
    } finally {
      server.stop(0);
    }

    // Mixpanel & PostHog missing-token graceful no-op + batched delivery
    var calls = new CopyOnWriteArrayList<Map.Entry<URI, Object>>();
    RemoteBonds.Transport recorder =
        (uri, tok, payload) -> {
          calls.add(Map.entry(uri, payload));
          return JSON.getNodeFactory().numberNode(1);
        };
    var mpNoop =
        AnalyticsTransport.mixpanel(
            new AnalyticsTransport.MixpanelOptions("", null, null, false, null), recorder);
    mpNoop.track(new Analytics.Event("ev", Map.of(), null, "u1", null));
    mpNoop.identify(new Analytics.User("u1", "a@b.c", "A", Map.of()));
    mpNoop.page(new Analytics.Page("u1", null, "Home", null, "https://x", "/", null, Map.of()));
    mpNoop.group("g1", Map.of("plan", "pro"));
    mpNoop.flush();
    assertTrue(calls.isEmpty());

    var phNoop =
        AnalyticsTransport.posthog(
            new AnalyticsTransport.PostHogOptions("", null, 2, 1000, null), recorder);
    phNoop.track(new Analytics.Event("ev", Map.of(), null, "u1", null));
    phNoop.flush();
    assertTrue(calls.isEmpty());

    var phBatch =
        AnalyticsTransport.posthog(
            new AnalyticsTransport.PostHogOptions(
                "phc_test", "https://eu.i.posthog.com", 2, 1000, "workspace"),
            recorder);
    phBatch.track(
        new Analytics.Event(
            "first", Map.of("k", 1), Instant.parse("2026-01-01T00:00:00Z"), "u1", null));
    assertTrue(calls.isEmpty()); // queued until flushAt=2
    phBatch.group("ws-1", Map.of("tier", "team"));
    assertEquals(1, calls.size());
    assertEquals(URI.create("https://eu.i.posthog.com/batch/"), calls.getFirst().getKey());
    phBatch.track(new Analytics.Event("third", Map.of(), null, "u1", null));
    phBatch.shutdown();
    assertEquals(2, calls.size());

    var mpLive =
        AnalyticsTransport.mixpanel(
            new AnalyticsTransport.MixpanelOptions(
                "tok-1", "api-eu.mixpanel.com", "https", false, "team"),
            recorder);
    mpLive.track(
        new Analytics.Event(
            "signup",
            Map.of("plan", "pro"),
            Clock.fixed(Instant.parse("2026-01-01T00:00:00Z"), ZoneOffset.UTC).instant(),
            "u-1",
            null));
    assertEquals(URI.create("https://api-eu.mixpanel.com/track"), calls.getLast().getKey());
  }

  private static Middleware.Request simpleReq(String contentType, Map<String, Object> attrs) {
    return new Middleware.Request() {
      public String method() {
        return "POST";
      }

      public String path() {
        return "/test";
      }

      public String url() {
        return "http://localhost/test";
      }

      public String header(String name) {
        return "content-type".equalsIgnoreCase(name) ? contentType : null;
      }

      public Map<String, Object> attributes() {
        return attrs;
      }
    };
  }

  private static Middleware.Response simpleRes() {
    return new Middleware.Response() {
      public int statusCode() {
        return 200;
      }

      public void onFinish(Runnable callback) {}
    };
  }
}
