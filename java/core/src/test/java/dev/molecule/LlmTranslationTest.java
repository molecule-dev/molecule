package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class LlmTranslationTest {
  @Test
  void publishedTranslation() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/llm-translation.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var registry = new BondRegistry();
    var model = new Ai(registry);
    var languages = new LlmTranslation(registry).getSupportedLanguages("target");
    assertEquals(80, languages.size());
    assertEquals(80, data.get("languages").size());
    for (int i = 0; i < 80; i++)
      assertEquals(data.get("languages").get(i), json.valueToTree(languages.get(i)));
    var protect = List.of(json.treeToValue(data.get("protect"), String[].class));
    assertEquals(7, data.get("masks").size());
    for (var item : data.get("masks")) {
      var mask = LlmTranslation.maskText(item.get("text").textValue(), protect);
      assertEquals(item.get("mask"), json.valueToTree(mask));
      for (var c : item.get("cases")) {
        assertEquals(
            c.get(1).booleanValue(),
            LlmTranslation.tokensIntact(c.get(0).textValue(), mask.originals()));
        assertEquals(
            c.get(2).textValue(),
            LlmTranslation.unmaskText(c.get(0).textValue(), mask.originals()));
      }
    }
    assertEquals(160, data.get("rows").size());
    for (var row : data.get("rows")) {
      var calls = row.get("calls").iterator();
      model.setProvider(
          new Ai.Provider() {
            public String name() {
              return "fixture";
            }

            public List<Ai.Event> chat(Ai.Chat input) {
              var call = calls.next();
              assertEquals(call.get("params"), json.valueToTree(input));
              return row.get("i").intValue() % 23 == 1
                  ? List.of(new Ai.Error("fixture"))
                  : List.of(new Ai.Text(call.get("answer").textValue()));
            }
          });
      var translator =
          new LlmTranslation(
              registry, json.treeToValue(row.get("config"), LlmTranslation.Config.class));
      var input = json.treeToValue(row.get("input"), Translation.Params.class);
      if (row.has("error"))
        assertEquals(
            row.get("error").asText(),
            assertThrows(IOException.class, () -> translator.translate(input)).getMessage());
      else assertEquals(row.get("value"), json.valueToTree(translator.translate(input)));
      assertFalse(calls.hasNext());
      assertEquals(row.get("usage").longValue(), translator.getUsage().characterCount());
      assertEquals(Double.POSITIVE_INFINITY, translator.getUsage().characterLimit());
    }
  }
}
