package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.*;

public final class MemoryCache implements Cache {
  private record Entry(JsonNode value, Long expires, List<String> tags) {
    boolean expired(long now) {
      return expires != null && expires <= now;
    }
  }

  private final LinkedHashMap<String, Entry> data = new LinkedHashMap<>();
  private final Clock clock;
  private final int capacity, ttl;
  private final ScheduledExecutorService executor;

  public MemoryCache() {
    this(1000, 0, 60000, Clock.systemUTC());
  }

  public MemoryCache(int maxSize, int defaultTtl, long cleanupInterval, Clock clock) {
    this.capacity = maxSize;
    this.ttl = defaultTtl;
    this.clock = clock;
    executor =
        Executors.newSingleThreadScheduledExecutor(
            Thread.ofVirtual().name("molecule-cache-cleanup").factory());
    if (cleanupInterval > 0)
      executor.scheduleWithFixedDelay(
          this::cleanup, cleanupInterval, cleanupInterval, TimeUnit.MILLISECONDS);
  }

  private synchronized void cleanup() {
    long now = clock.millis();
    data.values().removeIf(entry -> entry.expired(now));
  }

  public synchronized boolean has(String key) {
    var entry = data.get(key);
    if (entry == null) return false;
    if (entry.expired(clock.millis())) {
      data.remove(key);
      return false;
    }
    return true;
  }

  public synchronized Optional<JsonNode> get(String key) {
    if (!has(key)) return Optional.empty();
    var entry = data.remove(key);
    data.put(key, entry);
    return Optional.of(entry.value());
  }

  public void set(String key, JsonNode value, int seconds) {
    set(key, value, new Options(seconds, null));
  }

  public synchronized void set(String key, JsonNode value, Options options) {
    data.remove(key);
    if (data.size() >= capacity) data.pollFirstEntry();
    int seconds = options.ttl() == null ? ttl : options.ttl();
    data.put(
        key,
        new Entry(value, seconds == 0 ? null : clock.millis() + seconds * 1000L, options.tags()));
  }

  public synchronized boolean delete(String key) {
    return data.remove(key) != null;
  }

  public synchronized void invalidateTag(String tag) {
    data.values().removeIf(entry -> entry.tags().contains(tag));
  }

  public synchronized void clear() {
    data.clear();
  }

  public void close() {
    executor.shutdownNow();
    clear();
  }
}
