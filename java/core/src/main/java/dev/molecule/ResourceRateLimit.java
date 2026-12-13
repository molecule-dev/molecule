package dev.molecule;

import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.*;

public final class ResourceRateLimit {
  public record Options(Long windowMs, Long max, Long cost) {}

  public record Decision(Map<String, String> headers, Integer status, Map<String, String> body) {
    public boolean proceed() {
      return status == null;
    }
  }

  private static final Decision PASS = new Decision(Map.of(), null, null);
  private final String scope;
  private final Options options;
  private final BondRegistry registry;
  private final AtomicBoolean warned = new AtomicBoolean();
  private final BiConsumer<String, RuntimeException> log;
  private final BiFunction<String, String, String> translate;

  public ResourceRateLimit(BondRegistry registry, String scope, Options options) {
    this(
        registry,
        scope,
        options,
        (key, message) -> message,
        (message, ex) ->
            System.getLogger(ResourceRateLimit.class.getName())
                .log(
                    ex == null ? System.Logger.Level.WARNING : System.Logger.Level.ERROR,
                    message + " [" + scope + "]"));
  }

  public ResourceRateLimit(
      BondRegistry registry,
      String scope,
      Options options,
      BiFunction<String, String, String> translate,
      BiConsumer<String, RuntimeException> log) {
    this.scope = Objects.requireNonNull(scope);
    this.options = options;
    this.registry = Objects.requireNonNull(registry);
    this.translate = Objects.requireNonNull(translate);
    this.log = Objects.requireNonNull(log);
  }

  /** The actor must come from the authenticated session. Pass null for a public route. */
  public Decision check(String ip, String actor) {
    var rate = registry.get("rate-limit", RateLimit.Limiter.class);
    if (rate.isEmpty()) {
      if (warned.compareAndSet(false, true))
        log.accept("Rate-limit provider is unavailable for resource route", null);
      return PASS;
    }
    var client =
        actor == null || actor.isEmpty()
            ? "ip:" + (ip == null || ip.isEmpty() ? "unknown" : ip)
            : "actor:" + actor;
    long cost = options != null && options.cost() != null ? options.cost() : 1;
    var limits =
        options == null || options.windowMs() == null && options.max() == null
            ? null
            : new RateLimit.Limits(options.windowMs(), options.max());
    RateLimit.Result result;
    try {
      result = rate.orElseThrow().consume("resource:" + scope + ":" + client, cost, limits);
    } catch (RuntimeException failure) {
      log.accept("Rate limit could not be checked for resource route", failure);
      return PASS;
    }
    if (result.allowed()) return new Decision(result.headers(), null, null);
    var key = "rateLimit.error.tooManyRequests";
    return new Decision(
        result.headers(),
        429,
        Map.of(
            "errorKey",
            key,
            "error",
            translate.apply(key, "Too many requests. Please try again later.")));
  }
}
