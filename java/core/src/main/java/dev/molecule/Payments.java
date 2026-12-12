package dev.molecule;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.*;

public final class Payments {
  public static final String DEFAULT_PLAN_UPDATED_PATH = "/plan-updated";

  public record Origin(String appOrigin, boolean usingFallbackOrigin) {}

  public record Redirect(
      String successUrl, String cancelUrl, String appOrigin, boolean usingFallbackOrigin) {}

  @com.fasterxml.jackson.annotation.JsonInclude(
      com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
  public record VerifiedReceipt(
      String productId,
      String priceId,
      String transactionId,
      String expiresAt,
      boolean autoRenews,
      Map<String, Object> data) {}

  @com.fasterxml.jackson.annotation.JsonInclude(
      com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
  public record ParsedNotification(
      String transactionId,
      String productId,
      String type,
      String expiresAt,
      Boolean autoRenews,
      String customerId) {
    public ParsedNotification(
        String transactionId, String productId, String type, String expiresAt, Boolean autoRenews) {
      this(transactionId, productId, type, expiresAt, autoRenews, null);
    }
  }

  public interface Notifications {
    ParsedNotification parseNotification(com.fasterxml.jackson.databind.JsonNode body);
  }

  public interface Records {
    String subscriptionId(String userId, String provider);

    default String customerId(String userId, String provider) {
      return null;
    }
  }

  public interface Receipts {
    VerifiedReceipt verifyReceipt(String receipt, String productId);
  }

  public interface Webhooks {
    PaymentEvents.Event handleWebhookEvent(byte[] raw, Map<String, ?> headers);
  }

  @com.fasterxml.jackson.annotation.JsonInclude(
      com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
  public record Subscription(
      String provider,
      String subscriptionId,
      String productId,
      String status,
      boolean isActive,
      Long currentPeriodStart,
      Long currentPeriodEnd,
      Boolean willRenew,
      Long canceledAt,
      Object rawData) {}

  public record Purchase(
      String provider,
      String purchaseId,
      String productId,
      boolean isValid,
      Long purchaseDate,
      Object rawData) {}

  public interface SubscriptionVerifier {
    Optional<Subscription> verifySubscription(String productId, String token);
  }

  public interface PurchaseVerifier {
    Optional<Purchase> verifyPurchase(String productId, String token);
  }

  private final Map<String, String> env;

  public Payments() {
    this(System.getenv());
  }

  public Payments(Map<String, String> env) {
    this.env = env;
  }

  public static boolean isConfigNotConfiguredError(Object error) {
    return error instanceof Map<?, ?> tagged
        && "config.notConfigured".equals(tagged.get("errorKey"))
        && tagged.get("statusCode") instanceof Number;
  }

  public static boolean isActiveStatus(String status) {
    return "active".equals(status) || "trialing".equals(status);
  }

  private String configured(String name, String fallback) {
    String raw = env.get(name);
    return raw == null || raw.isEmpty() ? fallback : raw;
  }

  public Origin resolveAppOrigin() {
    String configured = configured("APP_ORIGIN", configured("ORIGIN", ""));
    if (!configured.isEmpty()) return new Origin(configured.replaceFirst("/+$", ""), false);
    double port;
    try {
      port = Double.parseDouble(configured("PORT", "4000").strip());
    } catch (NumberFormatException error) {
      port = 4000;
    }
    if (port == 0 || Double.isNaN(port)) port = 4000;
    double value = port - 1000;
    return new Origin(
        "http://localhost:"
            + (value == (long) value ? Long.toString((long) value) : Double.toString(value)),
        true);
  }

  private static String path(String value) {
    return value.isEmpty() || value.startsWith("/") ? value : "/" + value;
  }

  static String component(String raw) {
    return URLEncoder.encode(raw, StandardCharsets.UTF_8)
        .replace("+", "%20")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")")
        .replace("%7E", "~");
  }

  public Redirect resolveCheckoutRedirectUrls(String provider, String sessionIdToken) {
    var origin = resolveAppOrigin();
    var root = origin.appOrigin();
    var query =
        "?provider="
            + component(provider)
            + (sessionIdToken == null || sessionIdToken.isEmpty()
                ? ""
                : "&sessionId=" + sessionIdToken);
    return new Redirect(
        root + path(configured("PAYMENTS_PLAN_UPDATED_PATH", DEFAULT_PLAN_UPDATED_PATH)) + query,
        root + path(configured("PAYMENTS_CHECKOUT_CANCEL_PATH", "")),
        root,
        origin.usingFallbackOrigin());
  }

  public String resolveBillingPortalReturnUrl(String requested) {
    boolean safe =
        requested != null
            && requested.startsWith("/")
            && !requested.startsWith("//")
            && !requested.contains("\\");
    return resolveAppOrigin().appOrigin()
        + (safe ? requested : path(configured("PAYMENTS_BILLING_RETURN_PATH", "")));
  }
}
