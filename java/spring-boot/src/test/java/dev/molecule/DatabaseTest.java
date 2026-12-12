package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.Database.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.*;

class DatabaseTest {
  @TempDir java.nio.file.Path dir;
  final ObjectMapper mapper = new ObjectMapper();

  @Test
  void sqliteStore() throws Exception {
    verify("sqlite");
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void postgresStore() throws Exception {
    verify("postgresql");
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void mysqlStore() throws Exception {
    verify("mysql");
  }

  private void verify(String type) throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/database.mjs", type)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = mapper.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
    var env = new StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new MapPropertySource(
                "test",
                Map.of("molecule.database", type, "SQLITE_PATH", dir.resolve("db").toString())));
    var source = new ResourceConfiguration().database(env);
    if (type.equals("mysql")) {
      var props = new Properties();
      props.setProperty("allowPublicKeyRetrieval", "true");
      ((MySqlSource) source).setConnectionProperties(props);
    }
    var jdbc = new JdbcResourceStore(source);
    jdbc.installComments();
    verifyResources(jdbc);
    var registry = new BondRegistry();
    var api = new Database(registry);
    api.setPool(jdbc);
    api.setStore(jdbc);
    registry.validateBonds();
    String table = "contract_" + UUID.randomUUID().toString().replace("-", "");
    try {
      api.query("CREATE TABLE " + table + " " + data.get("ddl").asText(), null);
      assertEquals(96, data.get("cases").size());
      for (var row : data.get("cases")) {
        var args = row.get("args");
        var method = row.get("method").asText();
        try {
          Object result =
              switch (method) {
                case "create" -> api.create(table, fields(args.get(0)));
                case "findMany" ->
                    api.findMany(table, mapper.treeToValue(args.get(0), Options.class));
                case "findOne" -> api.findOne(table, where(args.get(0))).orElse(null);
                case "count" -> api.count(table, where(args.get(0)));
                case "findById" -> api.findById(table, args.get(0).asText()).orElse(null);
                case "updateById" ->
                    api.updateById(table, args.get(0).asText(), fields(args.get(1)));
                case "updateMany" -> api.updateMany(table, where(args.get(0)), fields(args.get(1)));
                case "deleteMany" -> api.deleteMany(table, where(args.get(0)));
                case "deleteById" -> api.deleteById(table, args.get(0).asText());
                default -> throw new AssertionError(method);
              };
          assertEquals(
              row.get("result"), mapper.readTree(mapper.writeValueAsBytes(result)), row.toString());
        } catch (IllegalArgumentException ex) {
          assertEquals(row.path("error").asText(), ex.getMessage(), row.toString());
        }
      }
      long before = api.count(table, null);
      assertThrows(
          IllegalStateException.class,
          () ->
              api.withTransaction(
                  () -> {
                    var tx = api.getActiveTransaction().orElseThrow();
                    new Database(registry)
                        .withTransaction(
                            () -> {
                              assertSame(tx, api.getActiveTransaction().orElseThrow());
                              return api.create(table, Map.of("label", "rollback"));
                            });
                    assertEquals(before + 1, api.count(table, null));
                    throw new IllegalStateException("rollback");
                  }));
      assertTrue(api.getActiveTransaction().isEmpty());
      assertEquals(before, api.count(table, null));
      var saved = api.withTransaction(() -> api.create(table, Map.of("label", "commit")));
      assertNotNull(UUID.fromString((String) saved.data().get("id")));
      assertEquals(before + 1, api.count(table, null));
      try (var connection = api.connect()) {
        assertEquals(
            "commit",
            connection
                .query(
                    "SELECT label FROM " + table + " WHERE id=?", List.of(saved.data().get("id")))
                .rows()
                .getFirst()
                .get("label"));
      }
    } finally {
      api.query("DROP TABLE IF EXISTS " + table, null);
      api.end();
    }
  }

  private static void verifyResources(JdbcResourceStore jdbc) throws Exception {
    String id = UUID.randomUUID().toString();
    String email = id + "@example.invalid";
    var profile = new ResourceStore.Profile(id, email, null, "Åda");
    var account = new ResourceStore.Account(profile, "test-hash");
    try (var tx = jdbc.transaction()) {
      assertEquals(profile, jdbc.oauth("fixture", id, account));
      assertEquals(profile, jdbc.oauth("fixture", id, account));
      assertEquals(account, jdbc.login(email).orElseThrow());
      jdbc.pending(id, "first");
      var stale = jdbc.factor(id);
      jdbc.pending(id, "second");
      assertFalse(jdbc.consume(id, stale, 1L, ResourceStore.Operation.ENABLE));
      assertTrue(jdbc.consume(id, jdbc.factor(id), 2L, ResourceStore.Operation.ENABLE));
      assertFalse(jdbc.consume(id, jdbc.factor(id), 2L, ResourceStore.Operation.LOGIN));
      assertTrue(jdbc.consume(id, jdbc.factor(id), 3L, ResourceStore.Operation.LOGIN));
      jdbc.issue(id, id, id, 100L);
      assertEquals(account, jdbc.session(id, 99L).orElseThrow());
      assertTrue(jdbc.session(id, 100L).isEmpty());
      assertTrue(jdbc.renew(id, 200L));
      assertTrue(jdbc.changePassword(id, "test-hash", "second-hash", id));
      assertEquals("second-hash", jdbc.session(id, 150L).orElseThrow().hash());
      jdbc.revoke(id);
      assertTrue(jdbc.session(id, 150L).isEmpty());
      jdbc.insert(new ResourceStore.Comment(id, id, "article", id, "one"));
      assertEquals(1, jdbc.count("article", id));
      assertTrue(jdbc.edit(id, id, "two"));
      assertEquals("two", jdbc.comment(id).orElseThrow().body());
      assertTrue(jdbc.delete(id, id));
      tx.rollback();
    }
    assertTrue(jdbc.login(email).isEmpty());
  }

  private Map<String, Object> fields(JsonNode fields) {
    return mapper.convertValue(fields, new TypeReference<>() {});
  }

  private List<Where> where(JsonNode conditions) {
    return mapper.convertValue(conditions, new TypeReference<>() {});
  }
}
