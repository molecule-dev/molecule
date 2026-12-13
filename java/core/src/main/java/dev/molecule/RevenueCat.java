package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.security.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public final class RevenueCat implements Payments.Receipts, Payments.Webhooks {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Clock clock;
  private final Http http;
  private final Secrets secrets;
  private final String key, base, auth, signing;
  private final boolean sandbox;
  private final double tolerance;

  public RevenueCat(BondRegistry registry, Map<String, String> env, Clock clock) {
    this.clock = clock;
    http = new Http(registry);
    secrets = new Secrets(registry, env);
    key = env.get("REVENUECAT_SECRET_API_KEY");
    base =
        env.getOrDefault("REVENUECAT_BASE_URL", "https://api.revenuecat.com/v1")
            .replaceFirst("/+$", "");
    auth = env.get("REVENUECAT_WEBHOOK_AUTHORIZATION");
    signing = env.get("REVENUECAT_WEBHOOK_SIGNING_SECRET");
    sandbox = "true".equals(env.get("REVENUECAT_ALLOW_SANDBOX"));
    double seconds;
    try {
      seconds = Double.parseDouble(env.getOrDefault("REVENUECAT_WEBHOOK_TOLERANCE_SECONDS", "300"));
    } catch (NumberFormatException e) {
      seconds = 300;
    }
    tolerance = seconds > 0 && Double.isFinite(seconds) ? seconds : 300;
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Match(String productId, String entitlementId, JsonNode subscription) {}

  public static final class ApiError extends IOException {
    private static final long serialVersionUID = 1L;
    public final int status;
    public final String code;

    ApiError(int status, String message, String code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }

  public JsonNode getSubscriber(String user) throws IOException, InterruptedException {
    if (!present(key))
      throw secrets.configNotConfiguredError("REVENUECAT_SECRET_API_KEY", "payments");
    Http.Response response;
    try {
      response =
          http.get(
              base + "/subscribers/" + Payments.component(user),
              Map.of(
                  "headers",
                  Map.of("Authorization", "Bearer " + key, "Accept", "application/json"),
                  "redirect",
                  "manual",
                  "maxResponseBytes",
                  8388608,
                  "timeout",
                  15000));
    } catch (Http.Failure failure) {
      if (failure.response == null) throw failure;
      response = failure.response;
    }
    JsonNode body = JSON.valueToTree(response.data());
    int status = response.status();
    if (status < 200 || status >= 300)
      throw new ApiError(
          status,
          body.path("message").asText("RevenueCat responded with " + status + "."),
          body.path("code").asText(null));
    if (!body.hasNonNull("subscriber"))
      throw new ApiError(status, "RevenueCat response contained no subscriber object.", null);
    return body;
  }

  private static boolean present(String s) {
    return s != null && !s.isEmpty();
  }

  private static boolean flag(JsonNode n, String key) {
    return present(n.path(key).asText(null));
  }

  private static Long ms(JsonNode n, String key) {
    String iso = Syndication.toIso(n.path(key).textValue());
    return iso == null ? null : Instant.parse(iso).toEpochMilli();
  }

  public static Long getEffectiveExpiry(JsonNode n) {
    var end = ms(n, "expires_date");
    var grace = ms(n, "grace_period_expires_date");
    if (end == null) return grace;
    if (grace == null) return end;
    return Math.max(end, grace);
  }

  public static String getStoreTransactionId(JsonNode n) {
    return flag(n, "store_transaction_id") ? n.get("store_transaction_id").asText() : null;
  }

  public static Match findSubscription(JsonNode subscriber, String identifier) {
    var entitlements = subscriber.path("entitlements");
    var subscriptions = subscriber.path("subscriptions");
    if (entitlements.hasNonNull(identifier)) {
      var product = entitlements.get(identifier).path("product_identifier").asText();
      return subscriptions.hasNonNull(product)
          ? new Match(product, identifier, subscriptions.get(product))
          : null;
    }
    if (!subscriptions.hasNonNull(identifier)) return null;
    var entitlement =
        entitlements.properties().stream()
            .filter(e -> identifier.equals(e.getValue().path("product_identifier").asText()))
            .map(Map.Entry::getKey)
            .findFirst()
            .orElse(null);
    return new Match(identifier, entitlement, subscriptions.get(identifier));
  }

  public static Match getLatestSubscription(JsonNode subscriber) {
    Match best = null;
    for (var entry : subscriber.path("subscriptions").properties()) {
      var expiry = getEffectiveExpiry(entry.getValue());
      if (expiry == null
          || best != null
              && expiry <= Objects.requireNonNullElse(getEffectiveExpiry(best.subscription()), 0L))
        continue;
      best =
          Objects.requireNonNullElseGet(
              findSubscription(subscriber, entry.getKey()),
              () -> new Match(entry.getKey(), null, entry.getValue()));
    }
    return best;
  }

  public boolean isSubscriptionActive(JsonNode s) {
    if (s == null || flag(s, "refunded_at")) return false;
    var expiry = getEffectiveExpiry(s);
    return expiry != null && expiry > clock.millis();
  }

  public static boolean willSubscriptionRenew(JsonNode s) {
    return !flag(s, "unsubscribe_detected_at") && !flag(s, "refunded_at");
  }

  public String normalizeSubscriptionStatus(JsonNode s) {
    if (flag(s, "refunded_at")) return "canceled";
    if (!isSubscriptionActive(s)) return "expired";
    if (flag(s, "auto_resume_date")) return "paused";
    if (flag(s, "billing_issues_detected_at")) return "past_due";
    return "trial".equalsIgnoreCase(s.path("period_type").asText()) ? "trialing" : "active";
  }

  public Payments.Subscription normalizeSubscription(String product, JsonNode s) {
    var status = normalizeSubscriptionStatus(s);
    var canceled = ms(s, "refunded_at");
    return new Payments.Subscription(
        "revenuecat",
        Objects.requireNonNullElse(getStoreTransactionId(s), product),
        product,
        status,
        Payments.isActiveStatus(status),
        ms(s, "purchase_date"),
        getEffectiveExpiry(s),
        willSubscriptionRenew(s),
        canceled == null ? ms(s, "unsubscribe_detected_at") : canceled,
        s);
  }

  @Override
  public Payments.VerifiedReceipt verifyReceipt(String receipt, String productId) {
    try {
      var subscriber = getSubscriber(receipt).get("subscriber");
      var match = findSubscription(subscriber, productId);
      if (match == null) return null;
      var s = match.subscription();
      if (!sandbox && s.path("is_sandbox").asBoolean() || !isSubscriptionActive(s)) return null;
      var data = new LinkedHashMap<String, Object>();
      data.put("customerId", subscriber.path("original_app_user_id").asText(receipt));
      data.put("appUserId", receipt);
      if (match.entitlementId() != null) data.put("entitlementId", match.entitlementId());
      data.put("subscription", s);
      return new Payments.VerifiedReceipt(
          match.productId(),
          match.entitlementId(),
          getStoreTransactionId(s),
          ISO.format(Instant.ofEpochMilli(getEffectiveExpiry(s))),
          willSubscriptionRenew(s),
          data);
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      return null;
    } catch (IOException failure) {
      return null;
    }
  }

  private static String header(Map<String, ?> headers, String key) {
    for (var entry : headers.entrySet())
      if (key.equalsIgnoreCase(entry.getKey())) {
        var value = entry.getValue();
        if (value instanceof List<?> list)
          return list.isEmpty() ? null : Objects.toString(list.getFirst(), null);
        return Objects.toString(value, null);
      }
    return null;
  }

  private static boolean equal(String a, String b) {
    if (a == null || b == null) return false;
    try {
      var digest = MessageDigest.getInstance("SHA-256");
      return MessageDigest.isEqual(
          digest.digest(a.getBytes(UTF_8)), digest.digest(b.getBytes(UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  public boolean verifyWebhookSignature(byte[] raw, String header, String secret) {
    if (header == null || !present(secret)) return false;
    var parts = new HashMap<String, String>();
    for (var segment : header.split(",")) {
      int i = segment.indexOf('=');
      if (i > 0) parts.put(segment.substring(0, i).strip(), segment.substring(i + 1).strip());
    }
    var t = parts.get("t");
    var signature = parts.get("v1");
    if (!present(t) || !present(signature)) return false;
    try {
      double seconds = Double.parseDouble(t);
      if (!Double.isFinite(seconds) || Math.abs(clock.millis() / 1000d - seconds) > tolerance)
        return false;
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(secret.getBytes(UTF_8), "HmacSHA256"));
      mac.update((t + ".").getBytes(UTF_8));
      return equal(HexFormat.of().formatHex(mac.doFinal(raw)), signature);
    } catch (NumberFormatException invalid) {
      return false;
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  public boolean authenticateWebhook(byte[] body, Map<String, ?> headers) {
    if (!present(auth) && !present(signing))
      throw secrets.configNotConfiguredError(
          "REVENUECAT_WEBHOOK_SIGNING_SECRET", "RevenueCat webhook authentication");
    return (!present(auth) || equal(auth, header(headers, "authorization")))
        && (!present(signing)
            || verifyWebhookSignature(
                body, header(headers, "x-revenuecat-webhook-signature"), signing));
  }

  public static String mapEventType(JsonNode e) {
    String type = e.path("type").asText("");
    return switch (type) {
      case "CANCELLATION" ->
          "CUSTOMER_SUPPORT".equals(e.path("cancel_reason").asText()) ? "refund" : "unsubscribed";
      case "INITIAL_PURCHASE", "NON_RENEWING_PURCHASE" -> "created";
      case "RENEWAL",
          "UNCANCELLATION",
          "PRODUCT_CHANGE",
          "SUBSCRIPTION_EXTENDED",
          "REFUND_REVERSED",
          "TEMPORARY_ENTITLEMENT_GRANT" ->
          "renewed";
      case "EXPIRATION" -> "expired";
      case "SUBSCRIPTION_PAUSED" -> "paused";
      default -> type.toLowerCase(Locale.ROOT);
    };
  }

  public String mapEventStatus(JsonNode e) {
    return switch (e.path("type").asText()) {
      case "EXPIRATION" -> "expired";
      case "SUBSCRIPTION_PAUSED" -> "paused";
      case "BILLING_ISSUE" -> "past_due";
      default -> {
        if ("CANCELLATION".equals(e.path("type").asText())
            && "CUSTOMER_SUPPORT".equals(e.path("cancel_reason").asText())) yield "canceled";
        if (e.hasNonNull("expiration_at_ms")
            && e.get("expiration_at_ms").asDouble() <= clock.millis()) yield "expired";
        yield "TRIAL".equalsIgnoreCase(e.path("period_type").asText()) ? "trialing" : "active";
      }
    };
  }

  public PaymentEvents.Event parseWebhookEvent(JsonNode body) {
    var e = body.path("event");
    var t = e.path("type").asText(null);
    if (!present(t)) return null;
    if (t.equals("TEST")) return new PaymentEvents.Event("test", null);
    if (!sandbox && "SANDBOX".equalsIgnoreCase(e.path("environment").asText())) return null;
    var type = mapEventType(e);
    if (Set.of(
            "TRANSFER",
            "INVOICE_ISSUANCE",
            "SUBSCRIBER_ALIAS",
            "EXPERIMENT_ENROLLMENT",
            "VIRTUAL_CURRENCY_TRANSACTION")
        .contains(t)) return new PaymentEvents.Event(type, null);
    var status = mapEventStatus(e);
    var exp = e.path("expiration_at_ms");
    var expires =
        exp.isNumber() && Math.abs(exp.doubleValue()) <= 8.64e15
            ? ISO.format(Instant.ofEpochMilli(exp.longValue()))
            : null;
    boolean renew =
        !Set.of(
                "NON_RENEWING_PURCHASE",
                "CANCELLATION",
                "EXPIRATION",
                "SUBSCRIPTION_PAUSED",
                "BILLING_ISSUE",
                "TEMPORARY_ENTITLEMENT_GRANT")
            .contains(t);
    return new PaymentEvents.Event(
        type,
        new PaymentEvents.Subscription(
            e.path("original_app_user_id").asText(e.path("app_user_id").asText(null)),
            e.path("product_id").asText(null),
            e.at("/entitlement_ids/0").asText(null),
            expires,
            renew,
            status,
            Payments.isActiveStatus(status)));
  }

  @Override
  public PaymentEvents.Event handleWebhookEvent(byte[] raw, Map<String, ?> headers) {
    try {
      return raw != null && authenticateWebhook(raw, headers)
          ? parseWebhookEvent(JSON.readTree(raw))
          : null;
    } catch (IOException | Secrets.NotConfigured e) {
      return null;
    }
  }
}
