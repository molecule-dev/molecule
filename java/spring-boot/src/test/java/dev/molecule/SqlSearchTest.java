package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.SearchService.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.*;

class SqlSearchTest {
  @TempDir java.nio.file.Path dir;
  private final ObjectMapper json = new ObjectMapper();

  private JsonNode npm(String engine, String path, String name, String mode) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/sql-search.mjs", engine, path, name, mode)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    return data;
  }

  @Test
  void sqliteInterchange() throws Exception {
    String path = dir.resolve("db").toString();
    var registry = registry("sqlite", path);
    var provider = new SqliteSearch(registry);
    rollback(registry, provider);
    compare(provider, "sqlite", path, "資料 \"' #1");
  }

  private BondRegistry registry(String type, String path) {
    var env = new StandardEnvironment();
    env.getPropertySources()
        .addFirst(
            new MapPropertySource("test", Map.of("molecule.database", type, "SQLITE_PATH", path)));
    var registry = new BondRegistry();
    new Database(registry).setPool(new JdbcDatabase(new ResourceConfiguration().database(env)));
    return registry;
  }

  private void compare(SearchService.Provider api, String engine, String path, String name)
      throws Exception {
    var ref = npm(engine, path, name, "write");
    String local = name + "j";
    try {
      var schema = json.treeToValue(ref.get("schema"), IndexSchema.class);
      api.createIndex(local, schema);
      api.createIndex(local, schema);
      List<IndexDocument> docs = json.convertValue(ref.required("docs"), new TypeReference<>() {});
      assertEquals(ref.required("bulk"), json.valueToTree(api.bulkIndex(local, docs)));
      api.index(
          local,
          "doc-1",
          json.convertValue(ref.required("update"), new TypeReference<Map<String, Object>>() {}));
      api.delete(local, "doc-10");
      assertEquals(96, ref.get("rows").size());
      for (String key : List.of(name, local)) {
        assertEquals(ref.required("updated"), json.valueToTree(api.getDocument(key, "doc-1")));
        assertNull(api.getDocument(key, "doc-10"));
        for (var row : ref.get("rows")) {
          var q = json.treeToValue(row.get("query"), SearchQuery.class);
          var result = api.search(key, q);
          assertTrue(result.processingTimeMs() >= 0);
          var actual =
              (com.fasterxml.jackson.databind.node.ObjectNode)
                  json.readTree(json.writeValueAsBytes(result));
          actual.remove("processingTimeMs");
          var expected = row.get("result").deepCopy();
          SearchServicesTest.bits(actual.required("hits"));
          SearchServicesTest.bits(expected.required("hits"));
          assertEquals(expected, actual, q::toString);
          var options = json.treeToValue(row.get("options"), SuggestOptions.class);
          assertEquals(
              SearchServicesTest.bits(row.get("suggestions").deepCopy()),
              SearchServicesTest.bits(json.valueToTree(api.suggest(key, q.text(), options))),
              q::toString);
        }
      }
      var errors = new ArrayList<String>();
      for (var query :
          List.of(
              new SearchQuery("a", null, null, null, 0, null, null),
              new SearchQuery("a", null, null, null, null, -1, null),
              new SearchQuery("a", null, null, null, -2, null, null)))
        errors.add(
            assertThrows(IllegalArgumentException.class, () -> api.search(name, query))
                .getMessage());
      assertEquals(ref.get("errors"), json.valueToTree(errors));
      if (api instanceof SqliteSearch sqlite) sqlite.bulkDelete(local, List.of("doc-0", "doc-2"));
      else api.delete(local, "doc-0");
      var doc = Map.<String, Object>of("title", "Replacement text", "price", 5);
      api.index(local, "java", doc);
      var read = npm(engine, path, local, "read");
      assertEquals(json.valueToTree(doc), read.required("first"));
      assertTrue(read.required("gone").isNull());
      assertEquals(json.valueToTree(List.of("java")), read.required("ids"));
    } finally {
      api.deleteIndex(name);
      api.deleteIndex(local);
    }
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_POSTGRES", matches = "true")
  void postgresInterchange() throws Exception {
    var prefix = "fts_" + UUID.randomUUID().toString().replace("-", "") + "_";
    var registry = registry("postgresql", "");
    var api = new PostgresSearch(registry, null, prefix, true);
    try {
      rollback(registry, api);
      compare(api, "postgres", prefix, "books");
    } finally {
      new Database(registry).query("DROP TABLE IF EXISTS " + prefix + "schema_meta", List.of());
    }
  }

  private void rollback(BondRegistry registry, SearchService.Provider provider) throws Exception {
    var db = new Database(registry);
    provider.createIndex("rollback", null);
    try {
      var failure =
          assertThrows(
              IllegalStateException.class,
              () ->
                  db.withTransaction(
                      () -> {
                        provider.index("rollback", "one", Map.of("title", "Index transaction"));
                        assertEquals(
                            1, provider.search("rollback", new SearchQuery("Index")).total());
                        throw new IllegalStateException("rollback");
                      }));
      assertEquals("rollback", failure.getMessage());
      assertNull(provider.getDocument("rollback", "one"));
      assertEquals(0, provider.search("rollback", new SearchQuery("Index")).total());
    } finally {
      provider.deleteIndex("rollback");
    }
  }
}
