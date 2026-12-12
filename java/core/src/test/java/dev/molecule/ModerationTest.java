package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ModerationTest {
  @Test
  void decisionsAndAudit() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/moderation.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var reference = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    assertEquals(
        reference.required("policy"), mapper.valueToTree(ModerationPipeline.DEFAULT_POLICY));
    assertEquals(8, reference.required("examples").size());
    for (var example : reference.required("examples")) {
      var registry = new BondRegistry();
      var logs = new ArrayList<List<Object>>();
      var rows = new ArrayList<List<Object>>();
      var calls = new ArrayList<Ai.Chat>();
      registry.bond("logger", (Logging.Logger) (level, args) -> logs.add(List.of(level, args[0])));
      registry.bond(
          "moderation-audit",
          (ModerationPipeline.AuditStore)
              (table, data) -> {
                if (example.required("failAudit").asBoolean())
                  throw new IllegalStateException("private");
                rows.add(List.of(table, data));
              });
      new Ai(registry)
          .setProvider(
              "fixture",
              new Ai.Provider() {
                public String name() {
                  return "fixture";
                }

                public List<Ai.Event> chat(Ai.Chat params) {
                  calls.add(params);
                  var text = example.required("text");
                  return text.isNull()
                      ? List.of(new Ai.Error("unavailable"))
                      : List.of(new Ai.Text(text.asText()));
                }
              });
      var opts = mapper.treeToValue(example.required("opts"), ModerationPipeline.Options.class);
      var decision = new ModerationPipeline(registry).moderate(opts);
      assertEquals(example.required("decision"), mapper.valueToTree(decision));
      assertEquals(example.required("rows"), mapper.valueToTree(rows));
      assertEquals(example.required("logs"), mapper.valueToTree(logs));
      assertEquals(1, calls.size());
      assertEquals(
          example.at("/calls/0/messages"), mapper.valueToTree(calls.getFirst().messages()));
      assertEquals(
          example.at("/calls/0/temperature").doubleValue(), calls.getFirst().temperature());
    }
  }
}
