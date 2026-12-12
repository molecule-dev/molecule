package dev.molecule;

import dev.molecule.RateLimit.*;
import java.time.Clock;
import java.util.*;
import redis.clients.jedis.JedisPooled;

public final class RedisRateLimit implements Limiter, AutoCloseable {
  private static final String CONSUME =
      """
 redis.call('ZREMRANGEBYSCORE',KEYS[1],0,ARGV[1])
 local count = redis.call('ZCARD',KEYS[1])
 local cost = tonumber(ARGV[4])
 if count + cost > tonumber(ARGV[3]) then return {0,count} end
 for i = 1,cost do
   redis.call('ZADD',KEYS[1],ARGV[2],ARGV[6] .. ':' .. i)
 end
 if cost > 0 then redis.call('PEXPIRE',KEYS[1],ARGV[5]) end
 return {1,count+cost}
 """;
  private final JedisPooled client;
  private final Clock clock;
  private final String prefix;
  private final boolean failOpen;
  private volatile Options config = new Options(60000, 100);

  public static RedisRateLimit fromEnv(
      java.util.function.Function<String, String> env, boolean failOpen) {
    return new RedisRateLimit(Caches.resolveRedisUri(env).toString(), failOpen);
  }

  public RedisRateLimit(String url, boolean failOpen) {
    this(url, failOpen, "rl:", Clock.systemUTC());
  }

  public RedisRateLimit(String url, boolean failOpen, String prefix, Clock clock) {
    client = new JedisPooled(url);
    this.failOpen = failOpen;
    this.clock = clock;
    this.prefix = prefix;
  }

  public Result check(String key) {
    return execute(key, 0, config);
  }

  public Result consume(String key, long cost, Limits overrides) {
    var limits = config.resolve(overrides);
    RateLimit.validateCost(cost);
    if (cost > 1000 && cost <= limits.max())
      throw new IllegalArgumentException(
          "A Redis rate limit operation can consume at most 1000 tokens");
    return execute(key, cost, limits);
  }

  private Result execute(String key, long cost, Options limits) {
    long now = clock.millis();
    long count;
    boolean allowed;
    try {
      var raw =
          client.eval(
              CONSUME,
              List.of(prefix + limits.key(key)),
              List.of(
                  Long.toString(now - limits.windowMs()),
                  Long.toString(now),
                  Long.toString(limits.max()),
                  Long.toString(cost),
                  Long.toString(limits.windowMs()),
                  UUID.randomUUID().toString()));
      if (!(raw instanceof List<?> values)
          || values.size() < 2
          || !(values.get(0) instanceof Number n0)
          || !(values.get(1) instanceof Number n1)) {
        throw new redis.clients.jedis.exceptions.JedisException(
            "Malformed Redis rate limit script reply");
      }
      count = n1.longValue();
      allowed = cost == 0 ? count < limits.max() : n0.longValue() == 1L;
    } catch (redis.clients.jedis.exceptions.JedisException error) {
      System.getLogger(RedisRateLimit.class.getName())
          .log(System.Logger.Level.ERROR, "Redis rate limit operation failed", error);
      count = failOpen ? 0 : limits.max();
      allowed = Math.max(cost, 1) <= limits.max() - count;
    }
    return new Result(
        allowed,
        Math.max(0, limits.max() - count),
        limits.max(),
        now + limits.windowMs(),
        allowed ? null : Math.max(1L, Math.ceilDiv(limits.windowMs(), 1000L)));
  }

  public void reset(String key) {
    client.del(prefix + config.key(key));
  }

  public long getRemaining(String key) {
    return check(key).remaining();
  }

  public void refund(String key, long cost) {
    if (cost <= 0) return;
    if (cost > RateLimit.MAX_SAFE_INTEGER)
      throw new IllegalArgumentException("Refund cost must be a safe integer");
    try {
      client.zremrangeByRank(prefix + config.key(key), -cost, -1);
    } catch (redis.clients.jedis.exceptions.JedisException error) {
      System.getLogger(RedisRateLimit.class.getName())
          .log(System.Logger.Level.WARNING, "Redis refund failed", error);
    }
  }

  public void configure(Options options) {
    config = options.validate();
  }

  public void configure(Limits partial) {
    if (partial == null) return;
    config = config.resolve(partial);
  }

  public void close() {
    client.close();
  }
}
