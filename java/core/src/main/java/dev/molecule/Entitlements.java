package dev.molecule;

import java.sql.SQLException;
import java.time.*;
import java.util.*;
import java.util.function.*;

public final class Entitlements {
  public record Tier(String planKey, String category, String name, Map<String, Object> limits) {}

  public interface TierRegistry {
    Tier findTier(String key);

    Tier getDefaultTier();

    List<Tier> getAllTiers();

    Integer getCategoryRank(String category);

    String getNextCategory(String category);
  }

  public record PlanState(String planKey, String planExpiresAt) {}

  private record Entry(PlanState state, long expires) {}

  public interface Resolver {
    String resolve(String key, String expiry, String user);
  }

  public interface Gate {
    Decision check(String user, Middleware.Request req) throws SQLException;
  }

  public record Decision(boolean next, Integer status, Map<String, Object> body) {}

  private static final class Cache {
    final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>();
    long ttl = 300000;
    int max = 50000;
    Resolver resolver = (key, expiry, user) -> key;
  }

  private final BondRegistry registry;
  private final I18n i18n;
  private final Cache cache;
  private final LongSupplier now;

  public Entitlements(BondRegistry registry) {
    this(registry, System::currentTimeMillis);
  }

  public Entitlements(BondRegistry registry, LongSupplier now) {
    this.registry = registry;
    this.now = now;
    i18n = new I18n(registry);
    cache = registry.state(Cache.class, Cache::new);
    registry.expectBond("entitlements");
  }

  private String message(String key, Map<String, ?> values, String fallback) {
    return i18n.t("entitlements.error." + key, values, new I18n.Options(fallback, null, null));
  }

  public TierRegistry defineTiers(
      Map<String, Tier> tiers, String defaultPlanKey, List<String> categoryOrder) {
    var fallback = tiers.get(defaultPlanKey);
    if (fallback == null)
      throw new IllegalArgumentException(
          message(
              "missingDefaultTier",
              Map.of("planKey", defaultPlanKey),
              "defineTiers: defaultPlanKey \"{{planKey}}\" not found in tiers record."));
    var ranks = new HashMap<String, Integer>();
    for (int i = 0; i < categoryOrder.size(); i++) ranks.put(categoryOrder.get(i), i);
    tiers.forEach(
        (key, tier) -> {
          if (!ranks.containsKey(tier.category))
            throw new IllegalArgumentException(
                message(
                    "missingCategory",
                    Map.of("planKey", key, "category", tier.category),
                    "defineTiers: tier \"{{planKey}}\" has category \"{{category}}\" which is not in categoryOrder."));
        });
    var all = List.copyOf(tiers.values());
    var saved = Map.copyOf(tiers);
    var order = List.copyOf(categoryOrder);
    return new TierRegistry() {
      public Tier getDefaultTier() {
        return fallback;
      }

      public Tier findTier(String key) {
        return key == null ? fallback : saved.getOrDefault(key, fallback);
      }

      public List<Tier> getAllTiers() {
        return all;
      }

      public Integer getCategoryRank(String category) {
        return ranks.get(category);
      }

      public String getNextCategory(String category) {
        var rank = ranks.get(category);
        return rank == null || rank + 1 >= order.size() ? null : order.get(rank + 1);
      }
    };
  }

  public void setProvider(TierRegistry tiers) {
    registry.bond("entitlements", tiers);
  }

  public TierRegistry getProvider() {
    return registry
        .get("entitlements", TierRegistry.class)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    message(
                        "noProvider",
                        null,
                        "Entitlements provider not configured. Call setProvider(tierRegistry) at startup.")));
  }

  public boolean hasProvider() {
    return registry.isBonded("entitlements");
  }

  public void configurePlanCache(Long ttlMs, Integer maxEntries) {
    synchronized (cache) {
      if (ttlMs != null) cache.ttl = ttlMs;
      if (maxEntries != null) cache.max = maxEntries;
    }
  }

  public void configurePlanCache(Long ttlMs, Integer maxEntries, Resolver resolver) {
    synchronized (cache) {
      configurePlanCache(ttlMs, maxEntries);
      cache.resolver = resolver == null ? (key, expiry, user) -> key : resolver;
    }
  }

  public void clearPlanCache() {
    synchronized (cache) {
      cache.entries.clear();
    }
  }

  public int planCacheSize() {
    synchronized (cache) {
      return cache.entries.size();
    }
  }

  public void invalidateCachedPlanKey(String id) {
    synchronized (cache) {
      cache.entries.remove(id);
    }
  }

  public void sweepExpiredPlanCacheEntries() {
    synchronized (cache) {
      long ts = now.getAsLong();
      cache.entries.values().removeIf(e -> e.expires <= ts);
    }
  }

  public String getCachedPlanKey(String id) throws SQLException {
    return getCachedPlanState(id).planKey;
  }

  private static OptionalLong expiry(String value) {
    if (value == null || value.isEmpty()) return OptionalLong.empty();
    try {
      return OptionalLong.of(
          value.length() == 10
              ? LocalDate.parse(value).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
              : Instant.parse(value).toEpochMilli());
    } catch (DateTimeException e) {
      return OptionalLong.empty();
    }
  }

  public PlanState getCachedPlanState(String user) throws SQLException {
    synchronized (cache) {
      long ts = now.getAsLong();
      var entry = cache.entries.get(user);
      if (entry != null && entry.expires > ts) return entry.state;
      var fields = new Database(registry).findById("users", user).orElse(Map.of());
      String expiry = Objects.toString(fields.get("planExpiresAt"), null);
      var deadline = expiry(expiry);
      String key = (String) fields.get("planKey");
      if (Boolean.TRUE.equals(fields.get("isAnonymous"))) key = "anonymous";
      else {
        if (key != null && !key.isEmpty() && deadline.isPresent() && deadline.getAsLong() < ts)
          key = null;
        key = cache.resolver.resolve(key, expiry, user);
      }
      if (cache.entries.size() >= cache.max) cache.entries.pollFirstEntry();
      long expires = ts + cache.ttl;
      if (key != null
          && !key.isEmpty()
          && !key.equals("anonymous")
          && deadline.isPresent()
          && deadline.getAsLong() > ts) expires = Math.min(expires, deadline.getAsLong());
      var result = new PlanState(key, expiry);
      cache.entries.put(user, new Entry(result, expires));
      return result;
    }
  }

  public Tier getEffectiveTier(String user) throws SQLException {
    var tiers = getProvider();
    return user == null || user.isEmpty()
        ? tiers.getDefaultTier()
        : tiers.findTier(getCachedPlanKey(user));
  }

  public Map<String, Object> buildLimitError(
      String type,
      String category,
      Number limit,
      Function<Map<String, Object>, Number> upgraded,
      Number retryAfter,
      String text) {
    var tiers = getProvider();
    var next = tiers.getNextCategory(category);
    boolean signup = "anonymous".equals(category);
    Number nextLimit = null;
    if (next != null && !next.isEmpty() && upgraded != null)
      for (var tier : tiers.getAllTiers())
        if (next.equals(tier.category)) {
          nextLimit = upgraded.apply(tier.limits);
          break;
        }
    var payload = new LinkedHashMap<String, Object>();
    payload.put("limitType", type);
    payload.put("currentLimit", limit);
    payload.put("currentTier", category);
    if (text == null)
      text =
          message(
              signup ? "limitExceededSignup" : "limitExceeded",
              payload,
              signup
                  ? "Limit reached ({{currentLimit}}). Create a free account for more."
                  : "Limit reached ({{currentLimit}}). Upgrade your plan for more.");
    payload.put("error", text);
    payload.put("requiresSignup", signup);
    payload.put("upgradeTier", next);
    payload.put("upgradedLimit", nextLimit);
    if (retryAfter != null) payload.put("retryAfter", retryAfter);
    return Collections.unmodifiableMap(payload);
  }

  private Gate authenticated(Gate gate) {
    return (user, req) ->
        user == null || user.isEmpty()
            ? new Decision(
                false,
                401,
                Map.of("error", message("unauthenticated", null, "Authentication required.")))
            : gate.check(user, req);
  }

  private static final Decision PASS = new Decision(true, null, null);

  public Gate requireCategory(String... allowed) {
    var categories = List.of(allowed);
    return authenticated(
        (user, req) -> {
          String category = getEffectiveTier(user).category;
          return categories.contains(category)
              ? PASS
              : new Decision(
                  false, 403, buildLimitError("category", category, 0, null, null, null));
        });
  }

  public Gate requireCategoryAtLeast(String min) {
    return authenticated(
        (user, req) -> {
          var tiers = getProvider();
          var minimum = tiers.getCategoryRank(min);
          String category = getEffectiveTier(user).category;
          var rank = tiers.getCategoryRank(category);
          return minimum != null && rank != null && rank >= minimum
              ? PASS
              : new Decision(
                  false,
                  403,
                  buildLimitError(
                      "categoryAtLeast",
                      category,
                      Objects.requireNonNullElse(rank, 0),
                      null,
                      null,
                      null));
        });
  }

  public Gate enforceLimit(
      String type,
      Function<Map<String, Object>, Number> limit,
      BiFunction<String, Middleware.Request, Number> current,
      Integer status) {
    return authenticated(
        (user, req) -> {
          var tier = getEffectiveTier(user);
          Number max = limit.apply(tier.limits);
          return current.apply(user, req).doubleValue() >= max.doubleValue()
              ? new Decision(
                  false,
                  Objects.requireNonNullElse(status, 403),
                  buildLimitError(type, tier.category, max, limit, null, null))
              : PASS;
        });
  }
}
