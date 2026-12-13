package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;

class QuizTest {
  @Test
  void publishedGrading() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/quiz.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var reference = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    var rows = reference.required("rows");
    assertEquals(190, rows.size());
    for (var row : rows) {
      var result =
          QuizGrading.gradeAnswer(
              row.required("question"), row.required("answer"), row.required("options"));
      assertEquals(
          mapper.treeToValue(row.required("expected"), QuizGrading.GradeResult.class),
          result,
          row::toString);
    }
    var texts = reference.required("texts");
    assertEquals(15, texts.size());
    for (var text : texts) {
      var input = text.required("value").textValue();
      assertEquals(
          text.required("normalized").textValue(),
          QuizGrading.normalizeText(input, text.required("options")));
      assertEquals(text.required("distance").intValue(), QuizGrading.editDistance(input, "café"));
    }
  }
}
