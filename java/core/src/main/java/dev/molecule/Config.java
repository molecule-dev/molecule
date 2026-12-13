package dev.molecule;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.*;
import java.math.BigInteger;
import java.util.*;

public final class Config {
  public record Schema(
      String key,
      String type,
      boolean required,
      Double min,
      Double max,
      String pattern,
      @JsonProperty("enum") List<?> choices,
      String description,
      boolean secret,
      @JsonProperty("default") Object defaultValue) {}

  public record Problem(String key, String message) {}

  public record Result(boolean valid, List<Problem> errors, List<Problem> warnings) {}

  public interface Provider {
    String get(String key, String fallback);

    String getRequired(String key);

    Map<String, String> getAll();

    boolean has(String key);

    default Result validate(List<Schema> schema) {
      throw new UnsupportedOperationException(
          "Current configuration provider does not support validation.");
    }
  }

  private final BondRegistry registry;
  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

  public Config(BondRegistry registry) {
    this.registry = registry;
  }

  public void setProvider(Provider value) {
    registry.bond("config", value);
  }

  public boolean hasProvider() {
    return registry.get("config", Provider.class).isPresent();
  }

  public Provider getProvider() {
    try {
      return registry.require("config", Provider.class);
    } catch (IllegalStateException error) {
      throw new IllegalStateException(
          "No configuration provider set. Call setProvider() first.", error);
    }
  }

  public String get(String key) {
    return get(key, null);
  }

  public String get(String key, String fallback) {
    return getProvider().get(key, fallback);
  }

  public String getRequired(String key) {
    return getProvider().getRequired(key);
  }

  public String getString(String key, String fallback) {
    return get(key, fallback);
  }

  public boolean has(String key) {
    return getProvider().has(key);
  }

  static Double number(String value, Double fallback) {
    if (value == null) return fallback;
    String raw = value.replaceAll("^[\\s\\p{Z}\\ufeff]+|[\\s\\p{Z}\\ufeff]+$", "");
    if (raw.isEmpty()) return 0d;
    try {
      if (raw.matches("0[xXbBoO].+"))
        return new BigInteger(
                raw.substring(2),
                switch (Character.toLowerCase(raw.charAt(1))) {
                  case 'b' -> 2;
                  case 'o' -> 8;
                  default -> 16;
                })
            .doubleValue();
      if (!raw.matches("[+-]?(?:Infinity|(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?)"))
        return fallback;
      return Double.valueOf(raw);
    } catch (NumberFormatException malformed) {
      return fallback;
    }
  }

  public Double getNumber(String key, Double fallback) {
    return number(get(key), fallback);
  }

  public Boolean getBoolean(String key, Boolean fallback) {
    String raw = get(key);
    if (raw == null) return fallback;
    return Set.of("true", "yes", "1").contains(raw.toLowerCase(Locale.ROOT));
  }

  static JsonNode parse(String input, JsonNode fallback) {
    if (input == null) return fallback;
    try {
      var node = JSON.readTree(input);
      return node.isMissingNode() ? fallback : node;
    } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
      return fallback;
    }
  }

  public JsonNode getJson(String key, JsonNode fallback) {
    return parse(get(key), fallback);
  }

  public Result validate(List<Schema> schema) {
    return getProvider().validate(schema);
  }
}
