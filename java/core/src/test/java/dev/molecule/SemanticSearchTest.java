package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class SemanticSearchTest {
  @Test
  void publishedSearch() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/semantic.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var registry = new BondRegistry();
    var client = new SemanticSearch(registry);
    assertEquals(
        data.get("empty"), json.valueToTree(client.indexDocuments("test", List.of(), null)));
    var calls = new ArrayList<List<String>>();
    registry.bond("ai-vector-store", new MemoryVectors());
    registry.bond(
        "ai-embeddings",
        new Embeddings() {
          public String name() {
            return "test";
          }

          private List<List<Double>> vector(String method, List<String> values) {
            var call = new ArrayList<String>();
            call.add(method);
            call.addAll(values);
            calls.add(call);
            return values.stream()
                .map(s -> List.of(s.startsWith("a") ? 1d : 0d, s.endsWith("t") ? 1d : 0d))
                .toList();
          }

          public Result embed(Params params) {
            return new Result(vector(params.model(), params.input()), params.model(), null);
          }

          public List<Double> embedQuery(String text) {
            return vector("query", List.of(text)).getFirst();
          }

          public List<List<Double>> embedDocuments(List<String> texts) {
            return vector("documents", texts);
          }
        });
    int count = 0;
    for (var step : data.get("steps")) {
      var documents =
          Arrays.asList(json.treeToValue(step.get("documents"), SemanticSearch.Document[].class));
      assertEquals(
          step.get("indexed"),
          json.valueToTree(
              client.indexDocuments("test", documents, step.path("model").asText(null))));
      boolean removed = false;
      for (var test : step.get("tests")) {
        if (!removed && test.get("deleted").asBoolean()) {
          client.removeDocuments("test", List.of("1", "2", "nonexistent"));
          removed = true;
        }
        var hits = client.search(json.treeToValue(test.get("params"), SemanticSearch.Search.class));
        var expected = test.get("hits");
        assertEquals(expected.size(), hits.size());
        for (int i = 0; i < hits.size(); i++) {
          var h = hits.get(i);
          var r = expected.get(i);
          assertEquals(r.get("score").asDouble(), h.score());
          assertEquals(r.get("id").asText(), h.id());
          assertEquals(r.get("content").asText(), h.content());
          assertEquals(r.get("metadata"), json.valueToTree(h.metadata()));
        }
        count++;
      }
    }
    assertEquals(240, count);
    assertEquals(data.get("calls"), json.valueToTree(calls));
  }
}
