package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;

class OverlapTest {
  @Test
  void publishedAttribution() throws Exception {
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var process =
        new ProcessBuilder("node", "../reference/overlap.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var suite = json.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(OverlapAttribution.SHINGLE, suite.required("size").intValue());
    for (var item : suite.required("parsed")) {
      var words = OverlapAttribution.words(item.get("t").textValue());
      assertEquals(item.get("words"), json.valueToTree(words));
      for (int i = 0; i < 7; i++)
        assertEquals(
            item.get("shingles").get(i), json.valueToTree(OverlapAttribution.shingles(words, i)));
    }
    var service = new TextProvenance(new BondRegistry());
    service.setProvider(new OverlapAttribution());
    assertEquals(168, suite.required("inputs").size());
    for (var row : suite.get("inputs")) {
      var result =
          service.attributeText(
              json.treeToValue(row.required("input"), TextProvenance.Input.class));
      JsonNode actual = json.valueToTree(result);
      var expected = row.required("result");
      assertEquals(expected.get("aiShare").doubleValue(), actual.get("aiShare").doubleValue());
      for (String key : java.util.List.of("words", "aiWords", "paragraphs", "prompts"))
        assertEquals(expected.required(key), actual.required(key));
    }
  }
}
