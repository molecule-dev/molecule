package dev.molecule;

import dev.molecule.RateLimit.*;
import java.time.Clock;
import java.util.LinkedHashMap;

public final class MemoryRateLimit implements Limiter {
  private record Bucket(long consumed, long start) {}

  private final LinkedHashMap<String, Bucket> buckets = new LinkedHashMap<>();
  private final Clock clock;
  private Options config = new Options(60000, 100);

  public MemoryRateLimit() {
    this(Clock.systemUTC());
  }

  public MemoryRateLimit(Clock clock) {
    this.clock = clock;
  }

  private Bucket bucket(String key, Options limits, long now) {
    var current = buckets.get(key);
    if (current != null && now - current.start() < limits.windowMs()) return current;
    buckets.remove(key);
    if (buckets.size() >= 10000) {
      var oldest = buckets.firstEntry().getValue();
      if (now - oldest.start() < limits.windowMs()) return new Bucket(limits.max(), oldest.start());
      buckets.pollFirstEntry();
    }
    return new Bucket(0, now);
  }

  private Result result(Bucket bucket, boolean allowed, Options limits, long now) {
    long reset = bucket.start() + limits.windowMs();
    return new Result(
        allowed,
        Math.max(0, limits.max() - bucket.consumed()),
        limits.max(),
        reset,
        allowed ? null : Math.max(1L, Math.ceilDiv(reset - now, 1000L)));
  }

  public synchronized Result check(String key) {
    long now = clock.millis();
    var bucket = bucket(config.key(key), config, now);
    return result(bucket, bucket.consumed() < config.max(), config, now);
  }

  public synchronized Result consume(String key, long cost, Limits overrides) {
    RateLimit.validateCost(cost);
    var limits = config.resolve(overrides);
    var full = config.key(key);
    long now = clock.millis();
    var bucket = bucket(full, limits, now);
    if (cost > limits.max() - bucket.consumed()) return result(bucket, false, limits, now);
    var next = new Bucket(bucket.consumed() + cost, bucket.start());
    buckets.put(full, next);
    return result(next, true, limits, now);
  }

  public synchronized void reset(String key) {
    buckets.remove(config.key(key));
  }

  public long getRemaining(String key) {
    return check(key).remaining();
  }

  public synchronized void refund(String key, long cost) {
    if (cost <= 0) return;
    if (cost > RateLimit.MAX_SAFE_INTEGER)
      throw new IllegalArgumentException("Refund cost must be a safe integer");
    var full = config.key(key);
    var b = buckets.get(full);
    if (b == null || clock.millis() - b.start() >= config.windowMs()) return;
    if (cost >= b.consumed()) buckets.remove(full);
    else buckets.put(full, new Bucket(b.consumed() - cost, b.start()));
  }

  public synchronized void configure(Options options) {
    config = options.validate();
  }
}
