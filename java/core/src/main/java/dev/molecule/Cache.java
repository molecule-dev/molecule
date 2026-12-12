package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.*;

public interface Cache extends AutoCloseable {
  Optional<JsonNode> get(String key);

  void set(String key, JsonNode value, int ttlSeconds);

  record Options(Integer ttl, List<String> tags) {
    public Options {
      tags = tags == null ? List.of() : List.copyOf(tags);
    }
  }

  default void set(String key, JsonNode value, Options options) {
    if (!options.tags().isEmpty())
      throw new UnsupportedOperationException("Cache tags unavailable");
    set(key, value, options.ttl() == null ? 0 : options.ttl());
  }

  default JsonNode getOrSet(
      String key, java.util.function.Supplier<JsonNode> factory, Options options) {
    return get(key)
        .orElseGet(
            () -> {
              var value = factory.get();
              set(key, value, options);
              return value;
            });
  }

  default void setMany(Map<String, JsonNode> entries, Options options) {
    entries.forEach((key, value) -> set(key, value, options));
  }

  default void invalidateTag(String tag) {
    throw new UnsupportedOperationException("Cache tags unavailable");
  }

  default void clear() {
    throw new UnsupportedOperationException("Cache clear unavailable");
  }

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

  default void ping() throws java.io.IOException {}

  @Override
  void close();
}
