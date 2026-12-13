package dev.molecule;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.util.Map;

/** An immutable translation package, keyed by BCP 47 locale. */
public record LocaleCatalog(Map<String, Dictionary> languages) {
  private static final ObjectMapper JSON = new ObjectMapper();

  public LocaleCatalog {
    languages = Map.copyOf(languages);
  }

  public record Dictionary(
      @JsonProperty("export") String exportName, Map<String, String> messages) {
    public Dictionary {
      messages = Map.copyOf(messages);
    }
  }

  public static LocaleCatalog load(String name) throws IOException {
    if (!name.matches("[a-z0-9-]+"))
      throw new IllegalArgumentException("Invalid locale package name");
    try (var input = LocaleCatalog.class.getResourceAsStream("locales/" + name + ".json")) {
      if (input == null) throw new IllegalArgumentException("Unknown locale package: " + name);
      return new LocaleCatalog(
          JSON.readValue(input, new TypeReference<Map<String, Dictionary>>() {}));
    }
  }
}
