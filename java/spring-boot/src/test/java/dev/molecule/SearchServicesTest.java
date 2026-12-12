package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.SearchService.*;
import java.net.URI;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

@EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
class SearchServicesTest {
  private static JsonNode bits(JsonNode items) {
    for (var item : items) {
      var score = item.required("score");
      assertTrue(score.isNumber());
      ((com.fasterxml.jackson.databind.node.ObjectNode) item)
          .put(
              "score", HexFormat.of().toHexDigits(Double.doubleToRawLongBits(score.doubleValue())));
    }
    return items;
  }

  private static String env(String key) {
    return Objects.requireNonNull(System.getenv(key));
  }

  @Test
  void sharedMeilisearch() throws Exception {
    compare(
        "meilisearch",
        SearchBonds.meili(URI.create(env("MEILISEARCH_URL")), env("MEILISEARCH_API_KEY")));
  }

  @Test
  void sharedTypesense() throws Exception {
    compare(
        "typesense",
        SearchBonds.typesense(
            URI.create(
                env("TYPESENSE_PROTOCOL")
                    + "://"
                    + env("TYPESENSE_HOST")
                    + ":"
                    + env("TYPESENSE_PORT")),
            env("TYPESENSE_API_KEY")));
  }

  private void compare(String kind, Search client) throws Exception {
    String name = "java-" + UUID.randomUUID();
    var api = new SearchService(new BondRegistry());
    api.setProvider(client);
    var json = new ObjectMapper();
    var schema =
        new IndexSchema(
            Map.of("title", "text", "category", "keyword"),
            List.of("title"),
            List.of("category"),
            List.of("category"));
    api.createIndex(name, schema);
    try {
      api.createIndex(name, schema);
      api.index(name, "java", Map.of("title", "Molecule <world> & test", "category", "book"));
      var node =
          new ProcessBuilder("node", "../reference/search.mjs", kind, name)
              .redirectError(ProcessBuilder.Redirect.INHERIT)
              .start();
      var ref = json.readTree(node.getInputStream());
      assertEquals(0, node.waitFor());
      assertEquals(ref.required("doc"), json.valueToTree(api.getDocument(name, "node")));
      assertNull(api.getDocument(name, "four"));
      List<IndexDocument> docs = json.convertValue(ref.required("docs"), new TypeReference<>() {});
      assertEquals(ref.required("bulk"), json.valueToTree(api.bulkIndex(name, docs)));
      int index = 0;
      for (var row : ref.required("queries")) {
        var query = json.treeToValue(row, SearchQuery.class);
        var result = api.search(name, query);
        assertTrue(result.processingTimeMs() >= 0);
        var actual =
            (com.fasterxml.jackson.databind.node.ObjectNode)
                json.readTree(json.writeValueAsBytes(result));
        actual.remove("processingTimeMs");
        bits(actual.required("hits"));
        var expected = ref.required("results").get(index++);
        assertEquals(expected, actual, row::toString);
      }
      assertEquals(5, index);
      var errors = new ArrayList<String>();
      for (var query :
          List.of(
              new SearchQuery("x", null, null, null, 0, null, null),
              new SearchQuery("x", null, null, null, null, -1, null),
              new SearchQuery("x", Map.of("bad field", "x"), null, null, null, null, null)))
        errors.add(
            assertThrows(IllegalArgumentException.class, () -> api.search(name, query))
                .getMessage());
      assertEquals(ref.required("errors"), json.valueToTree(errors));
      assertEquals(
          ref.required("suggestions"),
          bits(
              json.valueToTree(
                  api.suggest(name, "Mol", new SuggestOptions(3, List.of("title"), true)))));
      api.deleteDocument(name, "node");
      assertNull(api.getDocument(name, "node"));
    } finally {
      api.deleteIndex(name);
    }
  }
}
