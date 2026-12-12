package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.Optional;
import java.util.function.Supplier;

public final class CacheService extends RequiredBond<Cache> {
  public CacheService(BondRegistry registry) {
    super(
        registry,
        "cache",
        Cache.class,
        "Cache provider not configured. Call setProvider() first.",
        true);
  }

  public Optional<JsonNode> get(String key) {
    return getProvider().get(key);
  }

  public void set(String key, JsonNode value, Cache.Options options) {
    getProvider().set(key, value, options);
  }

  public void set(String key, JsonNode value) {
    set(key, value, new Cache.Options(null, null));
  }

  public boolean del(String key) {
    return getProvider().delete(key);
  }

  public boolean has(String key) {
    return getProvider().has(key);
  }

  public JsonNode getOrSet(String key, Supplier<JsonNode> factory, Cache.Options options) {
    return getProvider().getOrSet(key, factory, options);
  }

  public JsonNode getOrSet(String key, Supplier<JsonNode> factory) {
    return getOrSet(key, factory, new Cache.Options(null, null));
  }
}
