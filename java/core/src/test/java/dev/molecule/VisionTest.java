package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class VisionTest {
  private static void same(JsonNode expected, JsonNode actual) {
    assertTrue(
        expected.equals(
            (a, b) ->
                a.isNumber() && b.isNumber()
                    ? Double.compare(a.asDouble(), b.asDouble()) == 0 ? 0 : 1
                    : a.equals(b) ? 0 : 1,
            actual),
        () -> expected + " vs " + actual);
  }

  @Test
  void publishedVision() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/vision.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var rows = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(448, rows.size());
    for (var row : rows) {
      var registry = new BondRegistry();
      var model = new Ai(registry);
      boolean decision = row.get("op").asText().equals("decision");
      var calls = json.createArrayNode();
      model.setProvider(
          "fixture",
          new Ai.Provider() {
            public String name() {
              return "fixture";
            }

            public List<Ai.Event> chat(Ai.Chat input) {
              var req = json.<com.fasterxml.jackson.databind.node.ObjectNode>valueToTree(input);
              if (decision) req.put("stream", false);
              calls.add(req);
              var text = row.get("text").textValue();
              if (text == null) return List.of(new Ai.Error("fixture error"));
              int index = Math.min(text.length(), 5);
              return List.of(
                  new Ai.Text(text.substring(0, index)),
                  new Ai.Text(text.substring(index)),
                  new Ai.Done(new Ai.Usage(11, 4, null)));
            }
          });
      try {
        Object result;
        var cfg = row.get("config");
        if (decision) {
          var settings =
              new LlmDecisions.Config(
                  null,
                  cfg.path("aiProvider").textValue(),
                  cfg.path("model").textValue(),
                  cfg.has("temperature") ? cfg.path("temperature").doubleValue() : null);
          var api = new LlmDecisions(registry, settings);
          assertEquals("llm", api.name());
          result = api.decide(json.treeToValue(row.get("input"), Decisions.Input.class));
        } else {
          var ocr = new LlmOcr(registry, json.treeToValue(cfg, LlmOcr.Config.class));
          assertEquals("llm", ocr.name());
          result =
              ocr.recognize(
                  new Ocr.Input(Base64.getDecoder().decode(row.get("data").asText()), "image/png"),
                  json.treeToValue(row.get("options"), Ocr.Options.class));
        }
        same(row.required("value"), json.valueToTree(result));
      } catch (IOException
          | IllegalArgumentException
          | IllegalStateException
          | UncheckedIOException ex) {
        assertEquals(row.path("error").textValue(), ex.getMessage());
      }
      assertEquals(row.has("request") ? 1 : 0, calls.size());
      if (row.has("request")) same(row.get("request"), calls.get(0));
    }
  }
}
