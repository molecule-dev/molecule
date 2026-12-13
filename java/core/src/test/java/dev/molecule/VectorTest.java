package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.function.Executable;

class VectorTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static JsonNode data;

  @BeforeAll
  static void load() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/vectors.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    data = JSON.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
  }

  private static String failure(Executable fn) {
    return assertThrows(IllegalArgumentException.class, fn).getMessage();
  }

  @Test
  void publishedMemory() throws Exception {
    var store = new MemoryVectors();
    assertEquals(data.required("name").textValue(), store.name());
    var records = List.of(JSON.treeToValue(data.required("records"), VectorStore.Item[].class));
    assertEquals(3, data.required("groups").size());
    for (var group : data.required("groups")) {
      String name = group.required("metric").textValue();
      store.createCollection(name, 2, VectorStore.Metric.valueOf(name));
      store.upsert(name, records);
      assertEquals(12, group.required("tests").size());
      for (var test : group.required("tests")) {
        var query = JSON.treeToValue(test.required("query"), VectorStore.Query.class);
        assertEquals(
            List.of(JSON.treeToValue(test.required("hits"), VectorStore.Hit[].class)),
            store.query(query));
      }
      var errors =
          List.of(
              failure(() -> store.createCollection(name, 3, null)),
              failure(
                  () ->
                      store.upsert(
                          name,
                          List.of(
                              new VectorStore.Item("ok", List.of(1d, 2d), null, null),
                              new VectorStore.Item("x", List.of(1d), null, null)))),
              failure(
                  () ->
                      store.query(
                          new VectorStore.Query("missing", List.of(1d, 0d), null, null, null))));
      assertEquals(group.required("errors"), JSON.valueToTree(errors));
      store.delete(name, List.of("a"));
      assertEquals(
          List.of(JSON.treeToValue(group.required("fetched"), VectorStore.Item[].class)),
          store.fetch(name, List.of("ok", "b", "a", "c", "b")));
    }
    assertEquals(data.required("names"), JSON.valueToTree(store.listCollections()));
    store.listCollections().forEach(store::deleteCollection);
    assertEquals(List.of(), store.listCollections());
  }

  @Test
  void publishedRag() throws Exception {
    var registry = new BondRegistry();
    var store = new MemoryVectors();
    store.createCollection("docs", 2, null);
    registry.bond("ai-vector-store", store);
    registry.bond(
        "ai-embeddings",
        new Embeddings() {
          public String name() {
            return "fixture";
          }

          public Result embed(Params params) {
            throw new AssertionError();
          }

          public List<Double> embedQuery(String text) {
            assertEquals("q", text);
            return List.of(1d, 0d);
          }

          public List<List<Double>> embedDocuments(List<String> texts) {
            return java.util.stream.IntStream.range(0, texts.size())
                .mapToObj(i -> List.of(i + 1d, 1d))
                .toList();
          }
        });
    var calls = new ArrayList<Ai.Chat>();
    new Ai(registry)
        .setProvider(
            new Ai.Provider() {
              public String name() {
                return "fixture";
              }

              public List<Ai.Event> chat(Ai.Chat params) {
                calls.add(params);
                return List.of(new Ai.Text("[1]"), new Ai.Text(" answer"));
              }
            });
    var rag = new RagQa(registry);
    for (var c : data.required("chunks")) {
      var opts = JSON.treeToValue(c.required("opts"), RagQa.ChunkOptions.class);
      assertEquals(
          c.required("parts"),
          JSON.valueToTree(RagQa.chunkText(c.required("text").textValue(), opts)));
    }
    var doc = data.required("doc");
    var ids =
        rag.indexDocument(
            "docs",
            "D",
            doc.required("text").textValue(),
            Map.of("document_id", "overwrite", "source", "demo"),
            JSON.treeToValue(doc.required("chunking"), RagQa.ChunkOptions.class));
    assertEquals(data.required("ids"), JSON.valueToTree(ids));
    assertEquals(
        List.of(JSON.treeToValue(data.required("hits"), RagQa.Source[].class)),
        rag.retrieve("docs", "q", null, null));
    for (var test : data.required("answers"))
      assertEquals(
          JSON.treeToValue(test.required("answer"), RagQa.Answer.class),
          rag.answerQuestion(JSON.treeToValue(test.required("opts"), RagQa.Question.class)));
    assertEquals(2, calls.size());
    for (int i = 0; i < calls.size(); i++) {
      var expected = data.required("prompts").required(i);
      var call = calls.get(i);
      assertEquals(expected.required("messages"), JSON.valueToTree(call.messages()));
      assertEquals(expected.path("model").textValue(), call.model());
      assertEquals(expected.required("temperature").doubleValue(), call.temperature());
    }
    rag.deleteDocument("docs", "D", null);
    assertEquals(data.required("remaining"), JSON.valueToTree(store.fetch("docs", ids)));
  }
}
