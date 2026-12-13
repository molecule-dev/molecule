package dev.molecule;

import java.math.BigDecimal;
import java.time.*;
import java.util.*;
import java.util.function.*;

public final class Billing {
  public static List<Secrets.Definition> billingRoutesSecretDefinitions() {
    return Secrets.definitions("@molecule/api-billing-routes");
  }

  public record Tier(
      String id,
      String name,
      Long priceMonthly,
      Long priceYearly,
      List<String> features,
      Map<String, Object> limits,
      String stripePriceId) {
    public Tier {
      features = List.copyOf(features);
      limits = limits == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(limits));
    }

    boolean free() {
      return (priceMonthly == null || priceMonthly <= 0)
          && (priceYearly == null || priceYearly <= 0);
    }

    boolean priced() {
      return stripePriceId != null && !stripePriceId.isEmpty();
    }
  }

  public static final class Tiers {
    private final List<Tier> tiers;
    private final Map<String, Integer> ranks = new LinkedHashMap<>();

    private Tiers(List<Tier> items) {
      tiers = List.copyOf(items);
      if (tiers.isEmpty())
        throw new IllegalArgumentException("defineTiers: at least one tier is required.");
      for (var tier : tiers)
        if (ranks.putIfAbsent(tier.id, ranks.size()) != null)
          throw new IllegalArgumentException("defineTiers: duplicate tier id \"" + tier.id + "\".");
    }

    public List<Tier> getPricingTiers() {
      return tiers;
    }

    public Optional<Tier> getTierById(String key) {
      return Optional.ofNullable(ranks.get(key)).map(tiers::get);
    }

    public Tier requireTier(String key) {
      return getTierById(key)
          .orElseThrow(
              () -> new IllegalArgumentException("defineTiers: unknown tier id \"" + key + "\"."));
    }

    public boolean tierAtLeast(String id, String minimum) {
      return ranks.containsKey(id)
          && ranks.containsKey(minimum)
          && ranks.get(id) >= ranks.get(minimum);
    }
  }

  public static Tiers defineTiers(List<Tier> items) {
    return new Tiers(items);
  }

  public record Price(
      String period,
      String price,
      String stripePriceId,
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          String savings) {
    public Price(String period, String price, String stripePriceId) {
      this(period, price, stripePriceId, null);
    }
  }

  public record Entry(
      String key,
      String name,
      List<Price> prices,
      Map<String, Object> limits,
      @com.fasterxml.jackson.annotation.JsonInclude(
              com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
          Boolean perSeat) {
    public Entry(String key, String name, List<Price> prices, Map<String, Object> limits) {
      this(key, name, prices, limits, null);
    }
  }

  public record PortalSession(String id, String url) {}

  public record Status(
      String planKey, String category, String name, Map<String, Object> limits, boolean isFree) {}

  public record Membership(String planKey, Instant expiresAt) {}

  public record Plan(String title, boolean premium) {}

  public record Update(String checkoutUrl, boolean updated, Object subscription) {}

  public record Result(int status, Object body) {}

  public interface Checkout {
    Update updateSubscription(String userId, String newProductId) throws Exception;
  }

  public interface Cancel {
    boolean cancelSubscription(String userId) throws Exception;
  }

  public interface Portal {
    String createPortalSession(String userId, String returnUrl) throws Exception;
  }

  public record Provider(
      Checkout checkout, Cancel cancel, Portal portal, Payments.Receipts receipts) {
    public Provider(Checkout checkout, Cancel cancel, Portal portal) {
      this(checkout, cancel, portal, null);
    }
  }

  public interface Users {
    Membership findById(String table, String id) throws Exception;
  }

  public interface Plans {
    Plan findPlan(String key);

    void registerPlans(Map<String, Map<String, Object>> plans);
  }

  public record Settings(
      Tiers tiers,
      Provider provider,
      String providerName,
      Supplier<List<Entry>> getPricingTiers,
      BiFunction<Long, String, String> formatPrice,
      Function<String, Status> resolveStatus) {
    public Settings(Tiers tiers) {
      this(tiers, null, null, null, null, null);
    }
  }

  public static final class NotConfigured extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public final int statusCode;

    public NotConfigured(int code, String message) {
      super(message);
      statusCode = code;
    }
  }

  private final Settings options;
  private final BondRegistry registry;
  private final Clock clock;
  private final String origin;
  private final Logging.Logger logger;

  public Billing(Settings options, BondRegistry registry, Map<String, String> env, Clock clock) {
    this.options = options;
    this.registry = registry;
    this.clock = clock;
    this.origin = new Payments(env).resolveAppOrigin().appOrigin();
    logger = registry.getLogger();
    registry.get("plans", Plans.class).ifPresent(this::register);
    var paid = options.tiers.tiers.stream().filter(t -> !t.free()).toList();
    if (options.getPricingTiers == null && !paid.isEmpty() && paid.stream().noneMatch(Tier::priced))
      logger.warn(
          "billing-routes: no paid tier has a stripePriceId", paid.stream().map(Tier::id).toList());
  }

  private record Selected(String name, Provider provider) {}

  private static Selected preferred(List<Selected> candidates) {
    if (candidates.size() == 1) return candidates.getFirst();
    return candidates.stream().filter(p -> p.name.equals("stripe")).findFirst().orElse(null);
  }

  private Selected resolve() {
    if (options.provider != null)
      return new Selected(
          Objects.requireNonNullElse(options.providerName, "stripe"), options.provider);
    if (options.providerName != null)
      return registry
          .get("payments", options.providerName, Provider.class)
          .map(p -> new Selected(options.providerName, p))
          .orElse(null);
    var all =
        registry.getAll("payments", Object.class).entrySet().stream()
            .filter(e -> e.getValue() instanceof Provider)
            .map(e -> new Selected(e.getKey(), (Provider) e.getValue()))
            .toList();
    var checkout = preferred(all.stream().filter(e -> e.provider.checkout != null).toList());
    return checkout == null ? preferred(all) : checkout;
  }

  private void register(Plans plans) {
    var selected = resolve();
    var mapped = new LinkedHashMap<String, Map<String, Object>>();
    for (var t : options.tiers.tiers)
      if (t.priced()) {
        long cents =
            t.priceMonthly != null ? t.priceMonthly : Objects.requireNonNullElse(t.priceYearly, 0L);
        var plan = new LinkedHashMap<String, Object>();
        plan.put("planKey", t.id);
        plan.put("platformKey", selected == null ? "stripe" : selected.name);
        plan.put("platformProductId", t.stripePriceId);
        plan.put("platformPriceIds", List.of(t.stripePriceId));
        plan.put("alias", t.id);
        plan.put(
            "period",
            t.priceYearly != null
                    && t.priceYearly != 0
                    && (t.priceMonthly == null || t.priceMonthly == 0)
                ? "year"
                : "month");
        plan.put("price", "$" + BigDecimal.valueOf(cents, 2).stripTrailingZeros().toPlainString());
        plan.put("autoRenews", cents > 0);
        plan.put("title", t.name);
        plan.put("description", String.join(", ", t.features));
        plan.put("capabilities", Map.of("premium", cents > 0));
        mapped.put(t.id, plan);
      }
    try {
      plans.registerPlans(mapped);
    } catch (RuntimeException error) {
      logger.warn("billing-routes: failed to register tiers into the plans bond", error);
    }
  }

  public List<Entry> tiers() {
    var selected = resolve();
    boolean available = selected != null && selected.provider.checkout != null;
    if (options.getPricingTiers != null)
      return options.getPricingTiers.get().stream()
          .map(
              t ->
                  available
                      ? t
                      : new Entry(
                          t.key,
                          t.name,
                          t.prices.stream().map(p -> new Price(p.period, p.price, null)).toList(),
                          t.limits))
          .toList();
    return options.tiers.tiers.stream()
        .map(
            t -> {
              boolean yearly = t.priceMonthly == null && t.priceYearly != null;
              String period = yearly ? "year" : "month";
              long amount = Objects.requireNonNullElse(yearly ? t.priceYearly : t.priceMonthly, 0L);
              String display =
                  options.formatPrice == null
                      ? "$"
                          + BigDecimal.valueOf(amount, 2)
                              .setScale(amount % 100 == 0 ? 0 : 2)
                              .toPlainString()
                          + (amount == 0 ? "" : yearly ? "/yr" : "/mo")
                      : options.formatPrice.apply(amount, period);
              return new Entry(
                  t.id,
                  t.name,
                  List.of(new Price(period, display, available ? t.stripePriceId : null)),
                  t.limits);
            })
        .toList();
  }

  private static Result error(int status, String code, String message) {
    return new Result(status, Map.of("code", code, "message", message));
  }

  private static Result unauthorized() {
    return error(401, "auth.unauthorized", "Authentication required.");
  }

  private static Result unavailable() {
    return error(
        503, "billing.providerUnavailable", "Billing provider unavailable. Try again later.");
  }

  private Result failure(Exception e, String operation, String message) {
    if (e instanceof Secrets.NotConfigured config) {
      logger.warn(config.getMessage(), Map.of("errorKey", config.errorKey()));
      return error(config.statusCode(), config.errorKey(), config.getMessage());
    }
    if (e instanceof NotConfigured config) {
      logger.warn(e.getMessage(), Map.of("errorKey", "config.notConfigured"));
      return error(config.statusCode, "config.notConfigured", config.getMessage());
    }
    logger.warn("billing." + operation + ": provider failed", e);
    return error(502, "billing." + operation + "Failed", message);
  }

  public Result checkout(String id, Object price) {
    if (id == null || id.isEmpty()) return unauthorized();
    if (!(price instanceof String key) || key.isEmpty())
      return error(400, "billing.invalidPriceId", "Body must include a non-empty priceId.");
    if (options.tiers.tiers.stream().noneMatch(t -> key.equals(t.stripePriceId)))
      return error(400, "billing.unknownPriceId", "Unknown priceId \"" + key + "\".");
    var selected = resolve();
    if (selected == null || selected.provider.checkout == null) return unavailable();
    String message = "Could not start checkout. Try again later.";
    try {
      var result = selected.provider.checkout.updateSubscription(id, key);
      if (result != null && result.checkoutUrl != null && !result.checkoutUrl.isEmpty())
        return new Result(200, Map.of("checkoutUrl", result.checkoutUrl));
      if (result != null && result.updated) {
        var body = new LinkedHashMap<String, Object>();
        body.put("updated", true);
        if (result.subscription != null) body.put("subscription", result.subscription);
        return new Result(200, body);
      }
      return error(502, "billing.checkoutFailed", message);
    } catch (Exception e) {
      return failure(e, "checkout", message);
    }
  }

  public Result cancel(String id) {
    if (id == null || id.isEmpty()) return unauthorized();
    var selected = resolve();
    if (selected == null || selected.provider.cancel == null) return unavailable();
    String message = "No active subscription to cancel.";
    try {
      return selected.provider.cancel.cancelSubscription(id)
          ? new Result(200, Map.of("canceled", true))
          : error(400, "billing.cancelFailed", message);
    } catch (Exception e) {
      return failure(e, "cancel", message);
    }
  }

  public Result portal(String id, Object path, Object url) {
    if (id == null || id.isEmpty()) return unauthorized();
    var selected = resolve();
    if (selected == null) return unavailable();
    if (selected.provider.portal == null)
      return error(
          501,
          "billing.portalNotSupported",
          "The configured billing provider does not support customer-portal sessions.");
    String suffix =
        path instanceof String p
            ? p
            : url instanceof String u && u.startsWith(origin + "/")
                ? u.substring(origin.length())
                : "";
    if (!suffix.startsWith("/") || suffix.startsWith("//") || suffix.contains("\\")) suffix = "";
    String message = "Could not create customer-portal session. Try again later.";
    try {
      var session = selected.provider.portal.createPortalSession(id, origin + suffix);
      return session == null || session.isEmpty()
          ? error(502, "billing.portalFailed", message)
          : new Result(200, Map.of("url", session));
    } catch (Exception e) {
      return failure(e, "portal", message);
    }
  }

  private Result snapshot(Tier t) {
    return new Result(200, new Status(t.id, t.free() ? "free" : t.id, t.name, t.limits, t.free()));
  }

  public Result status(String id) {
    if (id == null || id.isEmpty()) return unauthorized();
    try {
      if (options.resolveStatus != null) {
        var status = options.resolveStatus.apply(id);
        if (status != null) return new Result(200, status);
      }
      var users = registry.get("datastore", Object.class).orElse(null);
      Membership membership = null;
      if (users instanceof Users lookup) membership = lookup.findById("users", id);
      else if (users instanceof Database.Store datastore) {
        var row = datastore.findById("users", id).orElse(Map.of());
        if (row.get("planKey") instanceof String key) {
          var raw = row.get("planExpiresAt");
          Instant expiry = null;
          if (raw instanceof java.util.Date date) expiry = date.toInstant();
          else if (raw != null)
            try {
              expiry = Instant.parse(raw.toString());
            } catch (java.time.format.DateTimeParseException invalid) {
              // An unparseable expiry compares as NaN in the published route.
              expiry = null;
            }
          membership = new Membership(key, expiry);
        }
      }
      if (membership != null
          && membership.planKey != null
          && !membership.planKey.isEmpty()
          && (membership.expiresAt == null || !membership.expiresAt.isBefore(clock.instant()))) {
        String key = membership.planKey;
        var tier = options.tiers.getTierById(key);
        if (tier.isPresent()) return snapshot(tier.get());
        var found = registry.get("plans", Plans.class).map(plans -> plans.findPlan(key));
        if (found.isPresent()) {
          var plan = found.get();
          return new Result(
              200,
              new Status(
                  key,
                  plan.premium ? key : "free",
                  Objects.requireNonNullElse(plan.title, key),
                  Map.of(),
                  !plan.premium));
        }
      }
      return snapshot(options.tiers.tiers.getFirst());
    } catch (Exception e) {
      logger.warn("billing.status: reading the user plan failed", e);
      return error(502, "billing.statusFailed", "Could not load billing status. Try again later.");
    }
  }
}
