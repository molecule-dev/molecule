package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.WorkflowEngine.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class WorkflowEngineTest {
  @Test
  void publishedRuns() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/workflow.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var ref = mapper.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    Map<String, Object> ctx = mapper.convertValue(ref.get("ctx"), new TypeReference<>() {});
    int i = 0;
    for (var e : ref.get("expressions")) {
      assertEquals(
          ref.get("results").get(i++).booleanValue(),
          WorkflowCondition.evaluate(e.asText(), ctx),
          e.asText());
    }
    assertEquals(738, i);
    var registry = new BondRegistry();
    var engine = new WorkflowEngine(registry);
    var runs = new ArrayList<Run>();
    class Harness {
      void run(String trigger, Step... steps) {
        runs.add(
            engine.execute(
                new Definition(trigger, Map.of("id", 5), List.of(steps)),
                Map.of(
                    "start",
                    input -> Map.of("name", "Ann"),
                    "fail",
                    input -> {
                      throw new IllegalStateException("trigger failed");
                    }),
                Map.of("save", p -> p)));
      }
    }
    var h = new Harness();
    var prompt = new Prompt("Hi ${$.name}", "data.text");
    h.run("unknown");
    h.run("fail");
    h.run("start", prompt);
    h.run("start", new Condition("$.id < 2"), prompt);
    h.run("start", new ActionStep("missing", null, null));
    new Ai(registry)
        .setProvider(
            new Ai.Provider() {
              public String name() {
                return "fixture";
              }

              public List<Ai.Event> chat(Ai.Chat chat) {
                return List.of(
                    new Ai.Text(chat.messages().getFirst().content()),
                    new Ai.Done(null),
                    new Ai.Text("!"));
              }
            });
    registry.bond(
        "http-client",
        (Http.Client)
            (url, options) ->
                new Http.Response(
                    200,
                    "OK",
                    Map.of(),
                    Map.of("url", url, "options", options),
                    new Http.Request(url)));
    h.run(
        "start",
        new Delay(1),
        new Condition("$.id == 5"),
        prompt,
        new ActionStep(
            "save", Map.of("names", List.of("${$.data.text}", "${$.missing}")), "data.saved"),
        new HttpStep(
            "https://example.test/${$.id}",
            null,
            Map.of("name", "${$.name}"),
            Map.of("x", 1),
            Map.of("a", "${$.data.text}"),
            "response"));
    assertEquals(ref.get("runs"), mapper.valueToTree(runs));
  }
}
