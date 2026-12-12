package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class LlmTasksTest {
  private static void same(JsonNode expected, JsonNode actual) {
    assertTrue(
        expected.equals(
            (a, b) ->
                a.isNumber() && b.isNumber()
                    ? Double.compare(a.asDouble(), b.asDouble())
                    : a.equals(b) ? 0 : 1,
            actual),
        () -> expected + " vs " + actual);
  }

  @Test
  void publishedTasks() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/llm.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var registry = new BondRegistry();
    registry.bond("ai-vector-store", new MemoryVectors());
    registry.bond(
        "ai-embeddings",
        new Embeddings() {
          public String name() {
            return "test";
          }

          public Result embed(Params params) {
            return new Result(
                params.input().stream()
                    .map(s -> s.startsWith("a") ? List.of(1d, 0d) : List.of(0d, 1d))
                    .toList(),
                params.model(),
                null);
          }
        });
    var tasks = new LlmTasks(registry);
    var classifier = tasks.classifier();
    var rag = tasks.rag();
    var summarizer = new LlmSummarizer(registry);
    assertEquals("llm", classifier.name());
    assertEquals("llm", rag.name());
    assertEquals("llm", summarizer.name());
    same(
        data.get("indexed"),
        json.valueToTree(
            rag.ingest(
                "llm",
                List.of(json.treeToValue(data.get("documents"), SemanticSearch.Document[].class)),
                "embedding")));
    var rows = data.get("rows");
    assertEquals(540, rows.size());
    var model = new Ai(registry);
    for (int i = 0; i < rows.size(); i++) {
      if (i == 360) rag.remove("llm", List.of("0", "1", "2"));
      var row = rows.get(i);
      var calls = json.createArrayNode();
      model.setProvider(
          "fixture",
          new Ai.Provider() {
            public String name() {
              return "fixture";
            }

            public List<Ai.Event> chat(Ai.Chat input) {
              int n = calls.size();
              var req = json.<com.fasterxml.jackson.databind.node.ObjectNode>valueToTree(input);
              req.put("stream", false);
              calls.add(req);
              var responses = row.get("responses");
              var text = responses.get(n % responses.size()).textValue();
              if (text == null) return List.of(new Ai.Error("fixture error"));
              int index = Math.min(text.length(), 4);
              return List.of(
                  new Ai.Text(text.substring(0, index)),
                  new Ai.Text(text.substring(index)),
                  new Ai.Done(new Ai.Usage(9 + n, 5 + n, null)));
            }
          });
      model.setProvider(model.getProviderByName("fixture").orElseThrow());
      var input = row.get("input");
      try {
        Object result =
            switch (row.get("op").asText()) {
              case "rag" -> rag.query(json.treeToValue(input, LlmTasks.Question.class));
              case "classify" ->
                  classifier.classify(json.treeToValue(input, LlmTasks.Classification.class));
              case "summarize" ->
                  summarizer.summarize(json.treeToValue(input, Summarization.Input.class));
              default -> throw new AssertionError();
            };
        same(row.required("result"), json.valueToTree(result));
      } catch (IOException
          | IllegalArgumentException
          | IllegalStateException
          | UncheckedIOException ex) {
        assertEquals(row.path("error").textValue(), ex.getMessage(), row::toString);
      }
      same(row.required("calls"), calls);
    }
  }
}
