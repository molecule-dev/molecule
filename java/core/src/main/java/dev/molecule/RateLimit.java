package dev.molecule;

import java.util.*;
import java.util.function.IntSupplier;

public final class RateLimit extends RequiredBond<RateLimit.Limiter> {
  public static final long MAX_SAFE_INTEGER = 9007199254740991L;

  public record Limits(Long windowMs, Long max) {}

  public record Options(
      long windowMs,
      long max,
      String keyPrefix,
      boolean skipFailedRequests,
      boolean skipSuccessfulRequests) {
    public Options(long windowMs, long max) {
      this(windowMs, max, null, false, false);
    }

    public Options validate() {
      if (windowMs <= 0 || windowMs > MAX_SAFE_INTEGER || max < 0 || max > MAX_SAFE_INTEGER)
        throw new IllegalArgumentException(
            "Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer");
      return this;
    }

    public Options resolve(Limits limits) {
      return limits == null
          ? this
          : new Options(
                  limits.windowMs() == null ? windowMs : limits.windowMs(),
                  limits.max() == null ? max : limits.max(),
                  keyPrefix,
                  skipFailedRequests,
                  skipSuccessfulRequests)
              .validate();
    }

    public String key(String raw) {
      return keyPrefix == null || keyPrefix.isEmpty() ? raw : keyPrefix + ":" + raw;
    }
  }

  public record Result(boolean allowed, long remaining, long total, long resetAt, Long retryAfter) {
    public Map<String, String> headers() {
      var values = new LinkedHashMap<String, String>();
      values.put("RateLimit-Limit", Long.toString(total));
      values.put("RateLimit-Remaining", Long.toString(remaining));
      values.put("RateLimit-Reset", Long.toString(Math.ceilDiv(resetAt, 1000L)));
      if (!allowed) values.put("Retry-After", Long.toString(retryAfter == null ? 1 : retryAfter));
      return values;
    }
  }

  public interface Limiter {
    Result check(String key);

    Result consume(String key, long cost, Limits limits);

    void reset(String key);

    long getRemaining(String key);

    void refund(String key, long cost);

    void configure(Options options);
  }

  public static void validateCost(long cost) {
    if (cost <= 0 || cost > MAX_SAFE_INTEGER)
      throw new IllegalArgumentException("Rate limit cost must be a positive safe integer");
  }

  public RateLimit(BondRegistry registry) {
    super(
        registry,
        "rate-limit",
        Limiter.class,
        "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider).",
        true);
  }

  public Result check(String key) {
    return getProvider().check(key);
  }

  public Result consume(String key) {
    return consume(key, 1, null);
  }

  public Result consume(String key, long cost) {
    return consume(key, cost, null);
  }

  public Result consume(String key, long cost, Limits limits) {
    return getProvider().consume(key, cost, limits);
  }

  public void reset(String key) {
    getProvider().reset(key);
  }

  public long getRemaining(String key) {
    return getProvider().getRemaining(key);
  }

  public void refund(String key) {
    refund(key, 1);
  }

  public void refund(String key, long cost) {
    getProvider().refund(key, cost);
  }

  public void configure(Options options) {
    getProvider().configure(options);
  }

  public record Response(int status, Map<String, String> headers, Map<String, String> body) {}

  public interface Middleware {
    Response handle(String ip, IntSupplier next);
  }

  public Middleware createRateLimitMiddleware(Options options) {
    return (ip, next) -> {
      var provider = getProvider();
      var key =
          (options == null || options.keyPrefix() == null ? "" : options.keyPrefix())
              + (ip == null ? "unknown" : ip);
      var result =
          provider.consume(
              key, 1, options == null ? null : new Limits(options.windowMs(), options.max()));
      if (!result.allowed())
        return new Response(
            429, result.headers(), Map.of("error", "Too many requests. Please try again later."));
      var status = next.getAsInt();
      if (options != null
          && (status >= 400 ? options.skipFailedRequests() : options.skipSuccessfulRequests())) {
        try {
          provider.refund(key, 1);
        } catch (RuntimeException error) {
          System.getLogger(RateLimit.class.getName())
              .log(
                  System.Logger.Level.WARNING,
                  "[api-rate-limit] failed to refund a skipped request; its token stays counted",
                  error);
        }
      }
      return new Response(status, result.headers(), Map.of());
    };
  }
}
