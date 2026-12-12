package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.*;

class PipelineTest {
  private static final ObjectMapper JSON =
      new ObjectMapper()
          .setSerializationInclusion(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
  private static JsonNode examples;

  @BeforeAll
  static void load() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/pipelines.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    examples = JSON.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
  }

  @Test
  void emailDrafts() throws Exception {
    assertEquals(7, compare("compose"));
  }

  @Test
  void documentFields() throws Exception {
    assertEquals(2, compare("extract"));
  }

  @Test
  void quizAndGrades() throws Exception {
    assertEquals(2, compare("quiz"));
    assertEquals(2, compare("grade"));
  }

  private int compare(String kind) throws Exception {
    int count = 0;
    for (var row : examples) {
      if (!row.required("kind").asText().equals(kind)) continue;
      count++;
      var registry = new BondRegistry();
      var calls = new ArrayList<Ai.Chat>();
      new Ai(registry)
          .setProvider(
              "fixture",
              new Ai.Provider() {
                public String name() {
                  return "fixture";
                }

                public List<Ai.Event> chat(Ai.Chat params) {
                  calls.add(params);
                  var text = row.required("text").textValue();
                  return List.of(new Ai.Text(text.substring(0, 5)), new Ai.Text(text.substring(5)));
                }
              });
      var input = row.required("input");
      JsonNode actual =
          switch (kind) {
            case "compose" ->
                new EmailComposer(registry)
                    .composeEmail(JSON.treeToValue(input, EmailComposer.Options.class));
            case "extract" -> {
              var opts = JSON.treeToValue(input, DocumentExtraction.Options.class);
              var extracted = new DocumentExtraction(registry).extractFields(opts);
              assertEquals(
                  row.required("missing"),
                  JSON.valueToTree(
                      DocumentExtraction.missingRequiredFields(extracted, opts.fields())));
              yield extracted;
            }
            case "quiz" ->
                new QuizGeneration(registry)
                    .generateQuiz(JSON.treeToValue(input, QuizGeneration.Options.class));
            case "grade" ->
                JSON.valueToTree(
                    new QuizGeneration(registry)
                        .gradeResponses(
                            input.required("quiz"),
                            input.required("responses"),
                            input.path("model").textValue()));
            default -> throw new AssertionError(kind);
          };
      assertEquals(row.required("result"), actual);
      assertEquals(1, calls.size());
      var call = calls.getFirst();
      var expected = row.required("call");
      assertEquals(expected.required("messages"), JSON.valueToTree(call.messages()));
      assertEquals(expected.path("model").textValue(), call.model());
      assertEquals(expected.required("temperature").asDouble(), call.temperature());
    }
    return count;
  }
}
