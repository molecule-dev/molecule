package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class LocaleCatalogTest {
  @TempDir Path temp;

  @Test
  void allPublishedDictionaries() throws Exception {
    var output = temp.resolve("exports.json").toFile();
    var process =
        new ProcessBuilder("node", "../reference/locales.mjs")
            .redirectOutput(output)
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    assertTrue(process.waitFor(90, TimeUnit.SECONDS));
    assertEquals(0, process.exitValue());
    var json = new ObjectMapper();
    var expected =
        json.readValue(
            output, new TypeReference<Map<String, Map<String, Map<String, String>>>>() {});
    var inventory = json.readTree(Path.of("../parity.json").toFile()).get("packages");
    var names = new java.util.TreeSet<String>();
    inventory
        .properties()
        .forEach(
            entry -> {
              if (entry.getValue().get("group").asText().equals("locales"))
                names.add(entry.getKey().substring("@molecule/api-locales-".length()));
            });
    assertFalse(names.isEmpty());
    assertEquals(names, expected.keySet());
    for (var name : names) {
      var catalog = LocaleCatalog.load(name);
      var exports = new TreeMap<String, Map<String, String>>();
      catalog
          .languages()
          .forEach(
              (locale, dict) -> {
                assertEquals(locale.replace("-", ""), dict.exportName(), name);
                assertNull(exports.put(dict.exportName(), dict.messages()), name);
              });
      assertEquals(expected.get(name).keySet(), exports.keySet(), name);
      for (var key : exports.keySet())
        assertEquals(expected.get(name).get(key), exports.get(key), name + "/" + key);
    }
  }
}
