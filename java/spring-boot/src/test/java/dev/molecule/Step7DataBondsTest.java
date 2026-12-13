package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class Step7DataBondsTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  @TempDir Path tempDir;

  private static JsonNode runRef() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/step7-data-bonds.mjs")
            .redirectErrorStream(false)
            .start();
    String out = new String(proc.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
    String err = new String(proc.getErrorStream().readAllBytes(), StandardCharsets.UTF_8);
    assertEquals(0, proc.waitFor(), "step7-data-bonds.mjs failed: " + err);
    String[] lines = out.strip().split("\n");
    return JSON.readTree(lines[lines.length - 1]);
  }

  @Test
  void publishedDataAndArchiveBonds() throws Exception {
    var ref = runRef().required("dataArchive");
    assertTrue(ref.path("hasD1").asBoolean());
    assertTrue(ref.path("hasArchObj").asBoolean());
    assertEquals(ref.path("duckPath").asText(), DataAndArchiveBonds.DEFAULT_DUCKDB_PATH);
    assertEquals(ref.path("duckMem").asText(), DataAndArchiveBonds.DUCKDB_MEMORY_PATH);
    assertEquals(ref.path("duckLimit").asText(), DataAndArchiveBonds.DUCKDB_MEMORY_LIMIT);
    assertEquals(ref.path("mdEnv").asText(), DataAndArchiveBonds.MOTHERDUCK_TOKEN_ENV);
    assertEquals(ref.path("pglDir").asText(), DataAndArchiveBonds.PGLITE_DEFAULT_DATA_DIR);
    assertEquals(ref.path("pglMem").asText(), DataAndArchiveBonds.PGLITE_MEMORY_DATA_DIR);
    assertEquals(ref.path("pglDumpFmt").asText(), DataAndArchiveBonds.PGLITE_DUMP_FORMAT);
    assertTrue(DataAndArchiveBonds.chooseMotherDuckConnection("app", "tok").startsWith("md:app"));

    // All 7 external state kinds dump/restore + ObjectStorageArchive round-trip
    var ds = new DriverManagerDataSource("jdbc:sqlite:" + tempDir.resolve("state.db"));
    var db = new JdbcDatabase(ds);
    db.query("CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT)", List.of());
    db.create("items", Map.of("id", "i1", "name", "hello"));

    var snapshots = new ArrayList<DataAndArchiveBonds.StateSnapshot>();
    var expectedKinds = new ArrayList<String>();
    ref.path("kinds").forEach(k -> expectedKinds.add(k.asText()));
    assertEquals(7, expectedKinds.size());
    for (String kind : expectedKinds) {
      var prov =
          "sqlite".equals(kind)
              ? DataAndArchiveBonds.createSqliteExternalState(tempDir.resolve("state.db"))
              : DataAndArchiveBonds.createLogicalExternalState(kind, db, null);
      assertEquals(kind, prov.kind());
      var snap = prov.dump();
      prov.restore(snap);
      snapshots.add(snap);
    }

    var archive = new DataAndArchiveBonds.ObjectStorageArchive();
    String id =
        archive.archiveProject(
            "proj-1", Map.of("README.md", "hi".getBytes(StandardCharsets.UTF_8)), snapshots);
    assertTrue(archive.getArchive(id).isPresent());
    assertTrue(archive.deleteArchive(id));

    // Cloudflare D1 HTTP stub
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        ex -> {
          byte[] bytes =
              "{\"success\":true,\"result\":[{\"results\":[{\"n\":1}]}]}"
                  .getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    server.start();
    try {
      var d1 =
          new DataAndArchiveBonds.CloudflareD1(
              "http://127.0.0.1:" + server.getAddress().getPort(), "tok", "acc-1", "db-1");
      assertTrue(d1.query("SELECT $1 AS n", List.of(1)).path("success").asBoolean());
    } finally {
      server.stop(0);
    }
  }

  @Test
  void publishedAsyncRealtimeAndSchedulingBonds() throws Exception {
    var ref = runRef().required("asyncRealtime");
    assertTrue(ref.path("hasQueueRedis").asBoolean());
    assertTrue(ref.path("hasSse").asBoolean());
    assertTrue(ref.path("hasSio").asBoolean());
    assertTrue(ref.path("hasCronBull").asBoolean());
    assertTrue(ref.path("hasCronNode").asBoolean());
    assertTrue(ref.path("hasSchCf").asBoolean());
    assertTrue(ref.path("hasSchDef").asBoolean());
    assertTrue(ref.path("schPgHasLock").asBoolean());

    // RedisQueue
    var rq = new AsyncRealtimeSchedulingBonds.RedisQueue("bull:");
    rq.enqueue("emails", new QueueService.Message(JSON.readTree("{\"to\":\"a@b.c\"}")));
    assertEquals(1, rq.size("emails"));
    assertEquals("a@b.c", rq.dequeue("emails").orElseThrow().body().path("to").asText());

    // SSE, Socket.IO, Yjs
    String sse = AsyncRealtimeSchedulingBonds.RealtimeAdapters.formatSseEvent("ping", "ok", "1");
    assertTrue(sse.contains("event: ping\ndata: ok\n\n"));
    assertEquals(
        "42[\"chat\",{\"text\":\"hi\"}]",
        AsyncRealtimeSchedulingBonds.RealtimeAdapters.encodeSocketIoPacket(
            "/", "chat", "{\"text\":\"hi\"}"));
    assertEquals(ref.path("yjsUpd").asText(), AsyncRealtimeSchedulingBonds.YJS_UPDATE_EVENT);
    assertEquals(ref.path("yjsAw").asText(), AsyncRealtimeSchedulingBonds.YJS_AWARENESS_EVENT);
    var room = new AsyncRealtimeSchedulingBonds.RealtimeAdapters.YjsRoom();
    room.applyUpdate(new byte[] {1, 2, 3});
    room.setAwareness(
        AsyncRealtimeSchedulingBonds.RealtimeAdapters.clientIdToAwarenessId("c1"),
        "{\"cursor\":1}");
    assertEquals(1, room.updates().size());

    // Cron + schedulers
    assertEquals(
        ref.path("cronMatch").asBoolean(),
        AsyncRealtimeSchedulingBonds.CronAndSchedulers.cronMatches(
            "0 12 * * *", Instant.parse("2026-01-01T12:00:00Z")));
    assertNotEquals(
        AsyncRealtimeSchedulingBonds.CronAndSchedulers.advisoryKeyForTask("a"),
        AsyncRealtimeSchedulingBonds.CronAndSchedulers.advisoryKeyForTask("b"));
    var ran = new AtomicInteger(0);
    for (String driver : List.of("node-cron", "bullmq", "default", "cloudflare", "postgresql")) {
      var sched = new AsyncRealtimeSchedulingBonds.CronAndSchedulers.TaskScheduler(driver);
      sched.register("noon", "0 12 * * *", ran::incrementAndGet);
      assertEquals(List.of("noon"), sched.runDue(Instant.parse("2026-01-01T12:00:00Z")));
    }
    assertEquals(5, ran.get());
  }

  @Test
  void publishedPlatformDataBonds() throws Exception {
    var ref = runRef().required("platformData");
    assertTrue(ref.path("hasMultiTenancy").asBoolean());
    assertTrue(ref.path("hasEs").asBoolean());
    assertTrue(ref.path("hasGdpr").asBoolean());
    assertTrue(ref.path("hasCasbin").asBoolean());
    assertTrue(ref.path("hasParacrine").asBoolean());

    // uploads-encrypted & uploads-mirror
    assertEquals(ref.path("encPrefix").asText(), PlatformDataBonds.ENCRYPTED_ID_PREFIX);
    String enc = PlatformDataBonds.EncryptedUploads.encodeEncryptedId("ctx-1", "file-9");
    assertEquals(ref.path("encId").asText(), enc);
    var parsedEnc = PlatformDataBonds.EncryptedUploads.parseEncryptedId(enc);
    assertEquals("ctx-1", parsedEnc.context());
    assertEquals("file-9", parsedEnc.innerId());

    assertEquals(ref.path("mirPrefix").asText(), PlatformDataBonds.MIRROR_ID_PREFIX);
    assertEquals(
        ref.path("mirPat").asText(), PlatformDataBonds.MIRROR_TARGET_NAME_PATTERN.pattern());
    String mir =
        PlatformDataBonds.MirrorUploads.encodeMirrorId(
            List.of(
                new PlatformDataBonds.MirrorUploads.CopyRef("primary", "f-1"),
                new PlatformDataBonds.MirrorUploads.CopyRef("backup", "f-2")));
    assertEquals(2, PlatformDataBonds.MirrorUploads.decodeMirrorId(mir).size());

    // workflow-database
    assertEquals(
        ref.path("wfErrName").asText(),
        PlatformDataBonds.WorkflowDatabase.WorkflowGuardRejectedError.class.getSimpleName());
    PlatformDataBonds.WorkflowDatabase.registerGuard(
        "approved", ctx -> Boolean.TRUE.equals(ctx.get("ok")));
    assertEquals(
        "published",
        PlatformDataBonds.WorkflowDatabase.transition(
            "draft", "published", "approved", null, Map.of("ok", true)));
    assertThrows(
        PlatformDataBonds.WorkflowDatabase.WorkflowGuardRejectedError.class,
        () ->
            PlatformDataBonds.WorkflowDatabase.transition(
                "draft", "published", "approved", null, Map.of("ok", false)));
    PlatformDataBonds.WorkflowDatabase.clearHandlers();

    // reporting-database & compliance-gdpr
    var db =
        new JdbcDatabase(new DriverManagerDataSource("jdbc:sqlite:" + tempDir.resolve("plat.db")));
    PlatformDataBonds.GdprCompliance.ensureSchema(db);
    PlatformDataBonds.GdprCompliance.recordConsent(db, "u1", "analytics", true);
    assertEquals(
        1,
        PlatformDataBonds.ReportingDatabase.runReport(db, "SELECT * FROM gdpr_consents", List.of())
            .size());
    assertEquals("u1", PlatformDataBonds.GdprCompliance.exportUserData(db, "u1").get("userId"));

    // multi-tenancy-schema, permissions-casbin, paracrine-file
    assertEquals("tenant_acme", PlatformDataBonds.MultiTenancySchema.schemaName("acme"));
    assertEquals(
        "acme",
        PlatformDataBonds.MultiTenancySchema.runWithTenant(
            "acme", () -> PlatformDataBonds.MultiTenancySchema.currentTenant().orElseThrow()));
    var casbin = new PlatformDataBonds.CasbinPermissions();
    casbin.addPolicy("editor", "docs", "write");
    casbin.addRoleForUser("alice", "editor");
    assertTrue(casbin.enforce("alice", "docs", "write"));
    assertFalse(casbin.enforce("bob", "docs", "write"));

    var para = new PlatformDataBonds.ParacrineFile(tempDir.resolve("para"));
    para.emit("events", "{\"kind\":\"ping\"}");
    assertEquals(List.of("{\"kind\":\"ping\"}"), para.read("events"));

    // search-elasticsearch stub server
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        ex -> {
          byte[] bytes = "{\"hits\":{\"total\":{\"value\":1}}}".getBytes(StandardCharsets.UTF_8);
          ex.sendResponseHeaders(200, bytes.length);
          ex.getResponseBody().write(bytes);
          ex.close();
        });
    server.start();
    try {
      var es =
          new PlatformDataBonds.ElasticsearchSearch(
              "http://127.0.0.1:" + server.getAddress().getPort(), "key");
      assertEquals(
          1, es.search("posts", "molecule", 10).path("hits").path("total").path("value").asInt());
    } finally {
      server.stop(0);
    }
  }
}
