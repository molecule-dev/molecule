package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.net.URI;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

class CacheTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void publishedMemoryCache() throws Exception {
    var node =
        new ProcessBuilder("node", "../reference/cache.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var expected = JSON.readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
    var clock =
        new Clock() {
          long now = 100000;

          public ZoneId getZone() {
            return ZoneOffset.UTC;
          }

          public Clock withZone(ZoneId zone) {
            return Clock.fixed(instant(), zone);
          }

          public Instant instant() {
            return Instant.ofEpochMilli(now);
          }
        };
    var api = new CacheService(new BondRegistry());
    var rows = new ArrayList<Object>();
    rows.add(api.hasProvider());
    rows.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    try (var client = new MemoryCache(2, 2, 0, clock)) {
      api.setProvider(client);
      rows.add(api.hasProvider());
      rows.add(api.getProvider() == client);
      api.set("a", JSON.valueToTree(1));
      api.set("b", JSON.valueToTree(2));
      rows.add(api.has("b"));
      rows.add(api.get("a").orElseThrow());
      api.set("c", JSON.valueToTree(3), new Cache.Options(null, List.of("topic")));
      rows.add(client.getMany(List.of("a", "b", "c")));
      api.set("c", JSON.valueToTree(4), new Cache.Options(0, List.of("other")));
      client.invalidateTag("topic");
      clock.now += 2000;
      rows.add(api.has("a"));
      rows.add(api.get("c").orElseThrow());
      client.invalidateTag("other");
      rows.add(api.has("c"));
      var calls = new java.util.concurrent.atomic.AtomicInteger();
      java.util.function.Supplier<JsonNode> factory =
          () -> JSON.valueToTree(calls.incrementAndGet());
      rows.add(api.getOrSet("key", factory));
      rows.add(api.getOrSet("key", factory));
      rows.add(calls.get());
      rows.add(api.del("key"));
      rows.add(api.del("key"));
      client.setMany(
          Map.of("a", JSON.valueToTree(1), "b", JSON.valueToTree(2)),
          new Cache.Options(null, List.of("both")));
      rows.add(client.deleteMany(List.of("b", "b", "missing")));
      client.clear();
      rows.add(client.has("a"));
    }
    assertEquals(expected, JSON.readTree(JSON.writeValueAsBytes(rows)));
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void exchangeWithPublishedCaches() throws Exception {
    for (var name : List.of("redis", "memcached")) {
      var prefix = "molecule-java-" + UUID.randomUUID() + ":";
      try (var cache =
          name.equals("redis")
              ? Caches.redis(URI.create(System.getenv("REDIS_URL")), prefix)
              : Caches.memcached(System.getenv("MEMCACHED_SERVERS"), prefix)) {
        var value = JSON.createObjectNode().put("source", "java");
        value.putArray("items").add(true).add(42).add("café");
        cache.set("exchange", value, new Cache.Options(31536000, List.of("java")));
        var node =
            new ProcessBuilder("node", "../reference/cache.mjs", name, prefix).inheritIO().start();
        try {
          assertTrue(node.waitFor(20, java.util.concurrent.TimeUnit.SECONDS));
          assertEquals(0, node.exitValue(), name);
        } finally {
          node.destroyForcibly();
        }
        assertEquals(value.put("source", "node"), cache.get("exchange").orElseThrow(), name);
        cache.invalidateTag("node");
        assertFalse(cache.has("exchange"), name);
        assertEquals("fresh", cache.get("rewritten").orElseThrow().asText());
        cache.invalidateTag("alternate");
        cache.clear();
        assertFalse(cache.has("rewritten"));
      }
    }
  }
}
