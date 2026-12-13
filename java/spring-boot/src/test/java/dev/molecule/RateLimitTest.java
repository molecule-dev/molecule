package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.RateLimit.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

class RateLimitTest {
  private static final long NOW = 1800000000000L;

  private static final class TestClock extends Clock {
    long now = NOW;

    public Instant instant() {
      return Instant.ofEpochMilli(now);
    }

    public ZoneId getZone() {
      return ZoneOffset.UTC;
    }

    public Clock withZone(ZoneId zone) {
      return Clock.fixed(instant(), zone);
    }
  }

  @Test
  void publishedMemory() throws Exception {
    var clock = new TestClock();
    verify(new MemoryRateLimit(clock), clock, null);
  }

  @Test
  @EnabledIfEnvironmentVariable(named = "MOLECULE_JAVA_SERVICES", matches = "true")
  void publishedRedis() throws Exception {
    var clock = new TestClock();
    var prefix = "test:" + UUID.randomUUID() + ":";
    try (var redis = new RedisRateLimit(System.getenv("REDIS_URL"), false, prefix, clock)) {
      verify(redis, clock, prefix);
    }
  }

  private static String error(Runnable task) {
    return assertThrows(IllegalArgumentException.class, task::run).getMessage();
  }

  private static void verify(Limiter provider, TestClock clock, String redis) throws Exception {
    var cmd = new ArrayList<>(List.of("node", "../reference/rate-limit.mjs"));
    if (redis != null) cmd.add(redis);
    var p = new ProcessBuilder(cmd).redirectError(ProcessBuilder.Redirect.INHERIT).start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var api = new RateLimit(new BondRegistry());
    var rows = new ArrayList<Object>();
    rows.add(api.hasProvider());
    rows.add(assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    api.setProvider(provider);
    rows.add(api.hasProvider());
    rows.add(api.getProvider() == provider);
    rows.add(api.check("x"));
    rows.add(api.consume("x", 2));
    rows.add(api.getRemaining("x"));
    rows.add(api.consume("x", 99));
    var limits = new Limits(5001L, 3L);
    rows.add(api.consume("x", 2, limits));
    api.refund("x");
    rows.add(null);
    rows.add(api.consume("x", 2, limits));
    api.refund("x", -1);
    rows.add(null);
    rows.add(api.getRemaining("x"));
    api.refund("x", 9);
    rows.add(null);
    rows.add(api.check("x"));
    for (long cost : new long[] {0, -1, 1L << 53}) rows.add(error(() -> api.consume("x", cost)));
    rows.add(error(() -> api.refund("x", 1L << 53)));
    rows.add(error(() -> api.configure(new Options(2, -1))));
    api.configure(new Options(1234, 0));
    rows.add(null);
    rows.add(api.consume("x"));
    rows.add(error(() -> api.consume("x", 1, new Limits(0L, null))));
    rows.add(api.consume("x", 1, new Limits(null, 1L)));
    api.reset("x");
    rows.add(null);
    api.configure(new Options(3000, 1, "new", false, false));
    rows.add(null);
    rows.add(api.consume("x"));
    rows.add(api.check("x"));
    api.reset("x");
    rows.add(null);
    rows.add(api.check("x"));
    var handler = api.createRateLimitMiddleware(new Options(4001, 1, "service/", true, false));
    for (var status : List.of(403, 201, 200)) rows.add(handler.handle(null, () -> status));
    api.reset("service/unknown");
    if (redis != null) rows.add(error(() -> api.consume("x", 1001, new Limits(null, 1001L))));
    else {
      for (int i = 0; i < 10000; i++) assertTrue(api.consume("capacity" + i).allowed());
      rows.add(api.consume("overflow").allowed());
      clock.now += 3000;
      rows.add(api.consume("overflow").allowed());
    }
    assertEquals(expected, mapper.readTree(mapper.writeValueAsBytes(rows)));
  }

  @Test
  void workspaceBucketsAndUuids() throws Exception {
    var process =
        new ProcessBuilder("node", "../reference/workspace-limits.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var mapper = new ObjectMapper();
    var expected = mapper.readTree(process.getInputStream());
    assertEquals(0, process.waitFor());
    assertEquals(260, expected.get("identifiers").size());
    for (var item : expected.get("identifiers"))
      assertEquals(item.get(1).booleanValue(), Validation.isUuid9562(item.get(0).textValue()));
    var clock = new TestClock();
    var limiter = MemoryRateLimit.perBucket(clock);
    int i = 0;
    for (var row : expected.get("rows")) {
      clock.now = row.get("now").longValue();
      String key = row.get("key").textValue();
      var limits = row.has("limits") ? mapper.treeToValue(row.get("limits"), Limits.class) : null;
      var first = limiter.consume(key, row.get("cost").longValue(), limits);
      var second = limiter.check(key);
      if (i++ % 4 == 0) limiter.refund(key, 1);
      assertEquals(
          row.get("calls"),
          mapper.readTree(mapper.writeValueAsBytes(List.of(first, second, limiter.check(key)))));
    }
    assertEquals(320, i);
    limiter.configure(new Options(100000, 2, "cap", false, false));
    clock.now += 120067;
    for (i = 0; i < 10000; i++)
      assertTrue(
          limiter.consume("c" + i, 1, new Limits(i == 9989 ? 1234L : 90000L, null)).allowed());
    var results = new ArrayList<Result>();
    results.add(limiter.check("fresh"));
    results.add(limiter.consume("fresh", 1, null));
    clock.now += 1234;
    results.add(limiter.consume("fresh", 1, null));
    assertEquals(expected.get("capacity"), mapper.readTree(mapper.writeValueAsBytes(results)));
  }
}
