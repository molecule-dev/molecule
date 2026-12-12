package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class ApplePurchases implements Payments.Receipts, Payments.Notifications {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Clock clock;
  private final Http http;
  private final Secrets secrets;
  private final String secret, bundle;
  private final boolean sandbox;

  public ApplePurchases(BondRegistry registry, Map<String, String> env, Clock clock) {
    this.clock = clock;
    http = new Http(registry);
    secrets = new Secrets(registry, env);
    secret = env.get("APPLE_SHARED_SECRET");
    bundle = env.get("APPLE_IAP_BUNDLE_ID");
    sandbox = "true".equals(env.get("APPLE_ALLOW_SANDBOX_RECEIPTS"));
  }

  private static boolean present(String s) {
    return s != null && !s.isEmpty();
  }

  public JsonNode verifyReceipt(String receipt, boolean useSandbox)
      throws IOException, InterruptedException {
    if (!present(secret)) throw secrets.configNotConfiguredError("APPLE_SHARED_SECRET", "payments");
    if (useSandbox && !sandbox)
      throw new IllegalStateException("Sandbox receipts are not accepted.");
    String host = useSandbox ? "sandbox" : "buy";
    var response =
        http.post(
            "https://" + host + ".itunes.apple.com/verifyReceipt",
            Map.of("receipt-data", receipt, "password", secret, "exclude-old-transactions", true),
            Map.of("redirect", "manual", "timeout", 15000, "maxResponseBytes", 8388608));
    if (response.status() != 200)
      throw new IOException("Apple receipt verification request failed");
    JsonNode data = JSON.valueToTree(response.data());
    if (data.path("status").isNumber() && data.path("status").asDouble() == 21007 && !useSandbox)
      return verifyReceipt(receipt, true);
    if (!sandbox && "Sandbox".equals(data.path("environment").textValue()))
      throw new IllegalStateException("Sandbox receipts are not accepted.");
    if (ok(data) && present(bundle) && !bundle.equals(data.at("/receipt/bundle_id").textValue()))
      throw new IllegalStateException("Receipt belongs to another App Store bundle.");
    return data;
  }

  private static boolean ok(JsonNode data) {
    return data.path("status").isNumber() && data.get("status").asDouble() == 0;
  }

  public static String describeAppleStatus(int status) {
    return switch (status) {
      case 21000 -> "The request to Apple was not a valid JSON POST (malformed request).";
      case 21002 -> "The receipt data was malformed or missing.";
      case 21003 -> "The receipt could not be authenticated — not a genuine App Store receipt.";
      case 21004 ->
          "The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong (App Store Connect → App Information → App-Specific Shared Secret).";
      case 21005 -> "Apple’s receipt server is temporarily unavailable — retry later.";
      case 21006 -> "The receipt is valid but the subscription has expired.";
      case 21007 ->
          "This is a SANDBOX receipt sent to the production endpoint (rejected unless APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only).";
      case 21008 -> "This is a PRODUCTION receipt sent to the sandbox endpoint.";
      case 21009 -> "Internal Apple data access error — retry later.";
      case 21010 -> "The user account cannot be found or has been deleted.";
      default -> "Unrecognized Apple verifyReceipt status.";
    };
  }

  private static Long timestamp(JsonNode n, String key) {
    String s = n.path(key).asText("");
    return s.matches("[0-9]{1,16}") ? Long.parseLong(s) : null;
  }

  public static JsonNode getLatestSubscription(JsonNode response) {
    var rows =
        response.hasNonNull("latest_receipt_info")
            ? response.get("latest_receipt_info")
            : response.at("/receipt/in_app");
    JsonNode best = null;
    long max = -1;
    for (var s : rows) {
      var end = timestamp(s, "expires_date_ms");
      if (end != null && end > max) {
        best = s;
        max = end;
      }
    }
    return best;
  }

  private static boolean canceled(JsonNode s) {
    return present(s.path("cancellation_date").asText(null))
        || present(s.path("cancellation_date_ms").asText(null));
  }

  public boolean isSubscriptionActive(JsonNode s) {
    return s != null
        && !canceled(s)
        && Objects.requireNonNullElse(timestamp(s, "expires_date_ms"), 0L) > clock.millis();
  }

  public static Boolean getAutoRenewStatus(JsonNode response, String transaction) {
    if (response != null)
      for (var info : response.path("pending_renewal_info")) {
        if (Objects.equals(transaction, info.path("original_transaction_id").textValue())) {
          var status = info.path("auto_renew_status").textValue();
          if ("1".equals(status)) return true;
          if ("0".equals(status)) return false;
          return null;
        }
      }
    return null;
  }

  public Payments.Subscription normalizeSubscription(JsonNode s, JsonNode response) {
    var active = isSubscriptionActive(s);
    var id = s.path("original_transaction_id").textValue();
    var status =
        canceled(s)
            ? "canceled"
            : active
                ? "true".equals(s.path("is_trial_period").textValue()) ? "trialing" : "active"
                : "expired";
    return new Payments.Subscription(
        "apple",
        id,
        s.path("product_id").textValue(),
        status,
        active,
        timestamp(s, "purchase_date_ms"),
        Objects.requireNonNullElse(timestamp(s, "expires_date_ms"), 0L),
        Objects.requireNonNullElse(getAutoRenewStatus(response, id), active),
        timestamp(s, "cancellation_date_ms"),
        s);
  }

  private static String expires(JsonNode s) {
    var end = timestamp(s, "expires_date_ms");
    return end != null && end <= 8640000000000000L ? ISO.format(Instant.ofEpochMilli(end)) : null;
  }

  private JsonNode verified(String receipt) {
    try {
      var r = verifyReceipt(receipt, false);
      return ok(r) ? r : null;
    } catch (Secrets.NotConfigured e) {
      throw e;
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      return null;
    } catch (IOException | IllegalStateException failure) {
      return null;
    }
  }

  @Override
  public Payments.VerifiedReceipt verifyReceipt(String receipt, String productId) {
    var r = verified(receipt);
    if (r == null) return null;
    var s = getLatestSubscription(r);
    if (!isSubscriptionActive(s) || !productId.equals(s.path("product_id").textValue()))
      return null;
    var tx = s.path("original_transaction_id").textValue();
    return new Payments.VerifiedReceipt(
        productId,
        null,
        tx,
        expires(s),
        Objects.requireNonNullElse(getAutoRenewStatus(r, tx), true),
        JSON.convertValue(s, new TypeReference<Map<String, Object>>() {}));
  }

  public static String subscriptionEvent(String type) {
    return switch (type) {
      case "SUBSCRIBED",
          "DID_RENEW",
          "DID_CHANGE_RENEWAL_STATUS",
          "DID_CHANGE_RENEWAL_PREF",
          "OFFER_REDEEMED",
          "PRICE_INCREASE",
          "RENEWAL_EXTENDED",
          "REFUND_REVERSED",
          "INITIAL_BUY",
          "INTERACTIVE_RENEWAL",
          "DID_RECOVER",
          "PRICE_INCREASE_CONSENT" ->
          "renewed";
      case "DID_FAIL_TO_RENEW", "EXPIRED", "GRACE_PERIOD_EXPIRED" -> "expired";
      case "CANCEL", "REVOKE" -> "canceled";
      case "REFUND" -> "refund";
      default -> type.toLowerCase(Locale.ROOT);
    };
  }

  @Override
  public Payments.ParsedNotification parseNotification(JsonNode body) {
    if (body == null) return null;
    if (body.path("signedPayload").isTextual())
      return new AppleNotifications(bundle, sandbox, clock)
          .parseV2Notification(body.get("signedPayload").asText());
    String name = body.path("notification_type").textValue();
    if (!present(name) || name.equals("TEST") || name.equals("CONSUMPTION_REQUEST")) return null;
    var receipt =
        body.at("/unified_receipt/latest_receipt").asText(body.path("latest_receipt").textValue());
    if (!present(receipt)) return null;
    JsonNode r;
    try {
      r = verified(receipt);
    } catch (Secrets.NotConfigured e) {
      return null;
    }
    if (r == null) return null;
    var s = getLatestSubscription(r);
    if (s == null) return null;
    var tx = s.path("original_transaction_id").textValue();
    var product = s.path("product_id").textValue();
    var type = subscriptionEvent(name);
    if (!present(tx)
        || !present(product)
        || type.equals("renewed") && !isSubscriptionActive(s)
        || type.equals("expired") && isSubscriptionActive(s)
        || (type.equals("canceled") || type.equals("refund")) && !canceled(s)) return null;
    return new Payments.ParsedNotification(
        tx, product, type, expires(s), getAutoRenewStatus(r, tx));
  }
}
