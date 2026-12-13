package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.security.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public final class PaymentEvents {
  public static final String CAPTURE_SIGNATURE_HEADER = "stripe-signature";

  private PaymentEvents() {}

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Subscription(
      String customerId,
      String productId,
      String priceId,
      String expiresAt,
      boolean autoRenews,
      String status,
      boolean isActive,
      String transactionId) {
    public Subscription(
        String customerId,
        String productId,
        String priceId,
        String expiresAt,
        boolean autoRenews,
        String status,
        boolean isActive) {
      this(customerId, productId, priceId, expiresAt, autoRenews, status, isActive, null);
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Event(String type, Subscription subscription) {}

  private static String mac(String payload, String secret, String timestamp) {
    try {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(secret.getBytes(UTF_8), "HmacSHA256"));
      return HexFormat.of().formatHex(mac.doFinal((timestamp + "." + payload).getBytes(UTF_8)));
    } catch (GeneralSecurityException ex) {
      throw new IllegalStateException("Cannot compute payment signature", ex);
    }
  }

  public static String signCaptureWebhookPayload(String payload, String secret, long timestamp) {
    return "t=" + timestamp + ",v1=" + mac(payload, secret, Long.toString(timestamp));
  }

  public static boolean verifyCaptureWebhookSignature(
      String payload, String header, String secret, long nowMillis, long toleranceSeconds) {
    if (payload == null
        || payload.isEmpty()
        || header == null
        || secret == null
        || secret.isEmpty()) return false;
    var signatures = new ArrayList<String>();
    String timestamp = null;
    for (var part : header.split(",")) {
      int index = part.indexOf('=');
      if (index <= 0) continue;
      var key = part.substring(0, index).trim();
      var value = part.substring(index + 1).trim();
      if (key.equals("t")) timestamp = value;
      else if (key.equals("v1")) signatures.add(value);
    }
    if (timestamp == null || signatures.isEmpty()) return false;
    double seconds;
    try {
      seconds = Double.parseDouble(timestamp);
    } catch (NumberFormatException ex) {
      return false;
    }
    if (!Double.isFinite(seconds)
        || toleranceSeconds > 0
            && Math.abs(Math.floorDiv(nowMillis, 1000) - seconds) > toleranceSeconds) return false;
    byte[] expected = mac(payload, secret, MarketHttp.number(seconds)).getBytes(UTF_8);
    return signatures.stream().anyMatch(s -> MessageDigest.isEqual(expected, s.getBytes(UTF_8)));
  }

  public static String mapCaptureEventType(String type) {
    return switch (type) {
      case "customer.subscription.created" -> "created";
      case "customer.subscription.updated",
          "customer.subscription.resumed",
          "customer.subscription.pending_update_applied" ->
          "renewed";
      case "customer.subscription.deleted" -> "canceled";
      case "customer.subscription.paused" -> "paused";
      case "customer.subscription.pending_update_expired" -> "expired";
      case "customer.subscription.trial_will_end" -> "trial_ending";
      default -> type;
    };
  }

  public static String normalizeCaptureStatus(String status) {
    return switch (Objects.toString(status, "")) {
      case "active", "canceled", "past_due", "paused", "trialing" -> status;
      case "incomplete" -> "pending";
      case "incomplete_expired" -> "expired";
      case "unpaid" -> "past_due";
      default -> "unknown";
    };
  }

  private static boolean truthy(JsonNode n) {
    return !n.isNull()
        && !n.isMissingNode()
        && (!n.isNumber() || n.doubleValue() != 0)
        && (!n.isBoolean() || n.asBoolean())
        && (!n.isTextual() || !n.textValue().isEmpty());
  }

  private static String field(JsonNode n) {
    return truthy(n) ? n.isObject() ? "[object Object]" : n.asText() : null;
  }

  public static Event parseCaptureWebhookEvent(JsonNode event) {
    String type = event.required("type").asText();
    if (!type.startsWith("customer.subscription.")) return new Event(type, null);
    var obj = event.at("/data/object");
    var item = obj.at("/items/data/0");
    var end =
        item.hasNonNull("current_period_end")
            ? item.path("current_period_end")
            : obj.path("current_period_end");
    double ms = end.asDouble() * 1000;
    String expiry =
        end.isNumber() && ms != 0 && Math.abs(ms) <= 8.64e15
            ? ISO.format(Instant.ofEpochMilli((long) ms))
            : null;
    var status = obj.path("status").textValue();
    boolean auto =
        !type.equals("customer.subscription.deleted")
            && !truthy(obj.path("canceled_at"))
            && !truthy(obj.path("cancel_at_period_end"));
    return new Event(
        mapCaptureEventType(type),
        new Subscription(
            field(obj.path("customer")),
            field(item.at("/price/product")),
            field(item.at("/price/id")),
            expiry,
            auto,
            normalizeCaptureStatus(status),
            Payments.isActiveStatus(status)));
  }

  public static Optional<Event> handleWebhookEvent(
      String body, String signature, String secret, Clock clock) {
    return handleWebhookEvent(body, signature, secret, clock, 300);
  }

  public static Optional<Event> handleWebhookEvent(
      String body, String signature, String secret, Clock clock, long toleranceSeconds) {
    if (!verifyCaptureWebhookSignature(body, signature, secret, clock.millis(), toleranceSeconds))
      return Optional.empty();
    try {
      var event = JSON.readTree(body);
      if (!event.path("type").isTextual()) return Optional.empty();
      return Optional.of(parseCaptureWebhookEvent(event));
    } catch (java.io.IOException invalid) {
      return Optional.empty();
    }
  }
}
