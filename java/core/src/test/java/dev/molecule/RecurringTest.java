package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;

class RecurringTest {
  @Test
  void publishedSchedule() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/schedule.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var reference = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    var start = reference.required("window").required("start").asText();
    var end = reference.required("window").required("end").asText();
    assertEquals(36, reference.required("cases").size());
    for (var row : reference.required("cases")) {
      var rule = mapper.treeToValue(row.required("rule"), RecurringSchedule.Rule.class);
      int max = row.required("maxOccurrences").intValue();
      assertEquals(
          row.required("first").textValue(), RecurringSchedule.nextOccurrence(rule).orElse(null));
      assertEquals(
          row.required("next").textValue(),
          RecurringSchedule.nextOccurrence(rule, start, max).orElse(null));
      assertEquals(
          row.required("dates"),
          mapper.valueToTree(RecurringSchedule.expandOccurrences(rule, start, end, max)));
    }
    assertEquals(12, reference.required("errors").size());
    for (var row : reference.required("errors")) {
      var rule = mapper.treeToValue(row.required("rule"), RecurringSchedule.Rule.class);
      assertEquals(
          row.required("message").textValue(),
          assertThrows(IllegalArgumentException.class, () -> RecurringSchedule.validateRule(rule))
              .getMessage());
    }
  }
}
