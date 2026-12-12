package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.*;

public interface Cache extends AutoCloseable {
  Optional<JsonNode> get(String key);

  void set(String key, JsonNode value, int ttlSeconds);

  boolean delete(String key);

  default boolean has(String key) {
    return get(key).isPresent();
  }

  default Map<String, JsonNode> getMany(Collection<String> keys) {
    Map<String, JsonNode> result = new LinkedHashMap<>();
    for (String key : keys) get(key).ifPresent(value -> result.put(key, value));
    return result;
  }

  default void setMany(Map<String, JsonNode> entries, int ttlSeconds) {
    entries.forEach((key, value) -> set(key, value, ttlSeconds));
  }

  default long deleteMany(Collection<String> keys) {
    return keys.stream().filter(this::delete).count();
  }

  @Override
  void close();
}
