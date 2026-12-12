package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ConfigTest {
  @Test
  void publishedEnvironment() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/config.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var r = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    var config = new Config(new BondRegistry());
    assertEquals(r.required("absent").booleanValue(), config.hasProvider());
    assertEquals(
        r.required("error").asText(),
        assertThrows(IllegalStateException.class, config::getProvider).getMessage());
    var provider = new EnvConfig(new HashMap<>());
    config.setProvider(provider);
    assertSame(provider, config.getProvider());
    assertEquals(19, r.required("rows").size());
    for (var row : r.required("rows")) {
      if (row.has("value")) provider.set("A", row.get("value").textValue());
      assertEquals(row.required("has").asBoolean(), config.has("A"));
      assertEquals(row.required("number").asDouble(), config.getNumber("A", -5d));
      assertEquals(row.required("string").asText(), config.getString("A", "absent"));
      assertEquals(row.required("boolean").asBoolean(), config.getBoolean("A", true));
      var expected = row.required("json");
      var actual = config.getJson("A", mapper.valueToTree("invalid"));
      if (expected.isNumber()) {
        assertTrue(actual.isNumber());
        assertEquals(0, expected.decimalValue().compareTo(actual.decimalValue()));
      } else assertEquals(expected, actual);
    }
    provider.set("B", 5);
    provider.set("C", false);
    assertEquals(r.required("all"), mapper.valueToTree(provider.getAll()));
    assertEquals(r.required("required").asText(), config.getRequired("B"));
    assertEquals(
        r.required("missing").asText(),
        assertThrows(IllegalArgumentException.class, () -> config.getRequired("D")).getMessage());
    var schema = List.of(mapper.treeToValue(r.required("schema"), Config.Schema[].class));
    assertEquals(r.required("invalid"), mapper.valueToTree(config.validate(schema)));
    assertEquals(r.required("valid"), mapper.valueToTree(config.validate(List.of(schema.get(6)))));
    config.setProvider(
        new Config.Provider() {
          public String get(String key, String fallback) {
            return "replaced";
          }

          public String getRequired(String key) {
            return get(key, null);
          }

          public boolean has(String key) {
            return true;
          }

          public Map<String, String> getAll() {
            return Map.of("A", "replaced");
          }
        });
    assertEquals(r.required("replaced").asText(), config.get("A"));
    assertEquals(
        r.required("unsupported").asText(),
        assertThrows(UnsupportedOperationException.class, () -> config.validate(List.of()))
            .getMessage());
  }
}
