package dev.molecule;

import static dev.molecule.AiStructured.*;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.*;

public final class QuizGeneration {
  public record Options(
      String source, Integer questionCount, List<String> types, String difficulty, String model) {}

  public record Grade(JsonNode responses, int total, Number earned, int percentage) {}

  private final Ai ai;

  public QuizGeneration(BondRegistry registry) {
    ai = new Ai(registry);
  }

  public JsonNode generateQuiz(Options opts) throws IOException {
    String prompt =
        PROMPTS
            .required("GENERATE_PROMPT")
            .asText()
            .replace("{{COUNT}}", Objects.requireNonNullElse(opts.questionCount(), 5).toString())
            .replace(
                "{{TYPES}}",
                String.join(
                    ", ",
                    Objects.requireNonNullElse(
                        opts.types(), List.of("multiple_choice", "short_answer"))))
            .replace("{{DIFFICULTY}}", Objects.requireNonNullElse(opts.difficulty(), "medium"))
            .replace("{{SOURCE}}", opts.source());
    var parsed = parse(chat(ai.requireProvider(), prompt, opts.model(), 0.3, false));
    if (parsed != null && !parsed.isNull()) return parsed;
    var empty = JSON.createObjectNode();
    empty.putArray("questions");
    return empty;
  }

  public Grade gradeResponses(JsonNode quiz, JsonNode responses, String model) throws IOException {
    var answers = JSON.createArrayNode();
    for (var question : quiz.required("questions")) {
      var answer = answers.addObject();
      for (var field : List.of("id", "type", "prompt", "answer", "options"))
        if (question.has(field)) answer.set(field, question.get(field));
    }
    String prompt =
        PROMPTS
            .required("GRADE_PROMPT")
            .asText()
            .replace("{{ANSWER_KEY}}", JsonOutput.pretty(answers, ""))
            .replace("{{RESPONSES}}", JsonOutput.pretty(responses, ""));
    var parsed = parse(chat(ai.requireProvider(), prompt, model, 0.3, false));
    if (parsed == null || parsed.isNull()) parsed = JSON.createArrayNode();
    if (!parsed.isArray())
      throw new IllegalArgumentException("Expected a list of graded responses");
    double earned = 0;
    for (var row : parsed) earned += row.path("score").asDouble();
    int total = answers.size();
    double rounded = Math.round(earned * 100) / 100d;
    Number points = rounded;
    if (rounded == (int) rounded) points = (int) rounded;
    return new Grade(
        parsed, total, points, total == 0 ? 0 : (int) Math.round(earned / total * 100));
  }
}
