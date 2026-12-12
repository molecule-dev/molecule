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
    var jdbc = new JdbcResourceStore(source);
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

  private Map<String, Object> fields(JsonNode fields) {
    return mapper.convertValue(fields, new TypeReference<>() {});
  }

  private List<Where> where(JsonNode conditions) {
    return mapper.convertValue(conditions, new TypeReference<>() {});
  }
}
