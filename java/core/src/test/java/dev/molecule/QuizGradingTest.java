package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;

class QuizGradingTest {
  @Test
  void publishedGrading() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/grading.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var sut = new QuizGrading();
    assertEquals(768, data.get("rows").size());
    for (var row : data.get("rows")) {
      var question = QuizGrading.parseQuestion(row.get("q"));
      var answer = json.treeToValue(row.get("answer"), Object.class);
      var options = json.treeToValue(row.get("options"), QuizGrading.Options.class);
      assertTrue(QuizGrading.validOptions(row.get("options")));
      assertTrue(QuizGrading.validResult(row.get("result")));
      var grade = sut.grade(question.payload(), answer);
      assertEquals(row.at("/grade/isCorrect").asBoolean(), grade.isCorrect());
      assertEquals(row.at("/grade/fraction").asDouble(), grade.fraction());
      assertEquals(row.at("/grade/explanation").asText(), grade.explanation());
      var result = sut.gradeAnswer(question, answer, options);
      assertEquals(row.at("/result/is_correct").asBoolean(), result.correct());
      assertEquals(row.at("/result/points_earned").asDouble(), result.pointsEarned());
      assertEquals(row.at("/result/explanation").asText(), result.explanation());
    }
    assertEquals(128, data.get("texts").size());
    for (var row : data.get("texts")) {
      String x = row.get("x").asText(), y = row.get("y").asText();
      assertEquals(
          row.get("normalized").asText(),
          QuizGrading.normalizeText(
              x, json.treeToValue(row.get("match"), QuizGrading.Match.class)));
      assertEquals(row.get("distance").asInt(), QuizGrading.editDistance(x, y));
    }
    assertTrue(data.get("checks").size() > 1000);
    for (var row : data.get("checks"))
      assertEquals(
          row.get("valid").asBoolean(), QuizGrading.validQuestion(row.get("test")), row::toString);
  }
}
