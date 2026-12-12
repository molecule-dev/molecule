package dev.molecule;

import dev.molecule.RateLimit.*;
import java.time.Clock;
import java.util.LinkedHashMap;

public final class MemoryRateLimit implements Limiter {
  private record Bucket(long consumed, long start, Options limits) {}

  private final boolean perBucket;

  private final LinkedHashMap<String, Bucket> buckets = new LinkedHashMap<>();
  private final Clock clock;
  private Options config = new Options(60000, 100);

  public MemoryRateLimit() {
    this(Clock.systemUTC());
  }

  public MemoryRateLimit(Clock clock) {
    this(clock, true);
  }

  /** Per-key windows introduced in the workspace version after npm 1.1.1. */
  public static MemoryRateLimit perBucket(Clock clock) {
    return new MemoryRateLimit(clock, true);
  }

  private MemoryRateLimit(Clock clock, boolean perBucket) {
    this.perBucket = perBucket;
    this.clock = clock;
  }

  private Bucket bucket(String key, Options limits, long now) {
    var current = buckets.get(key);
    if (current != null
        && now - current.start() < (perBucket ? current.limits() : limits).windowMs())
      return current;
    buckets.remove(key);
    if (buckets.size() >= 10000) {
      if (perBucket) {
        Bucket earliest = null;
        var entries = buckets.values().iterator();
        while (entries.hasNext()) {
          var b = entries.next();
          if (now - b.start() >= b.limits().windowMs()) {
            entries.remove();
            return new Bucket(0, now, limits);
          }
          if (earliest == null
              || b.start() + b.limits().windowMs()
                  < earliest.start() + earliest.limits().windowMs()) earliest = b;
        }
        var first = java.util.Objects.requireNonNull(earliest);
        return new Bucket(
            limits.max(), first.start(), new Options(first.limits().windowMs(), limits.max()));
      }
      var oldest = buckets.firstEntry().getValue();
      if (now - oldest.start() < limits.windowMs())
        return new Bucket(limits.max(), oldest.start(), limits);
      buckets.pollFirstEntry();
    }
    return new Bucket(0, now, limits);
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
    var limits = perBucket ? bucket.limits() : config;
    return result(bucket, bucket.consumed() < limits.max(), limits, now);
  }

  public synchronized Result consume(String key, long cost, Limits overrides) {
    RateLimit.validateCost(cost);
    var limits = config.resolve(overrides);
    var full = config.key(key);
    long now = clock.millis();
    var bucket = bucket(full, limits, now);
    if (perBucket) limits = bucket.limits().resolve(overrides);
    if (cost > limits.max() - bucket.consumed()) return result(bucket, false, limits, now);
    var next = new Bucket(bucket.consumed() + cost, bucket.start(), limits);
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
    if (b == null || clock.millis() - b.start() >= (perBucket ? b.limits() : config).windowMs())
      return;
    if (cost >= b.consumed()) buckets.remove(full);
    else buckets.put(full, new Bucket(b.consumed() - cost, b.start(), b.limits()));
  }

  public synchronized void configure(Options options) {
    config = options.validate();
  }

  public synchronized void configure(Limits partial) {
    if (partial == null) return;
    config = config.resolve(partial);
  }
}
