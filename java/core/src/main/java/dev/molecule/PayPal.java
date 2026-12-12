package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.security.*;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class PayPal
    implements Payments.Webhooks, Payments.Receipts, Billing.Checkout, Billing.Cancel {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private static final String SUB = "/v1/billing/subscriptions",
      ORDER = "/v2/checkout/orders",
      PLAN = "/v1/billing/plans";
  private final Http http;
  private final Clock clock;
  private final BondRegistry registry;
  private final Map<String, String> env;
  private final Secrets secrets;
  private final String base;
  private String token;
  private long expires;

  public PayPal(BondRegistry registry, Map<String, String> env, Clock clock) {
    this.registry = registry;
    this.env = Map.copyOf(env);
    this.clock = clock;
    http = new Http(registry);
    secrets = new Secrets(registry, env);
    base =
        or(env.get("PAYPAL_BASE_URL"), "https://api-m.sandbox.paypal.com").replaceFirst("/+$", "");
  }

  public static final class ApiError extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;
    public final String paypalName, debugId;

    ApiError(int status, String message, String name, String debug) {
      super(message);
      this.status = status;
      paypalName = name;
      debugId = debug;
    }
  }

  private static String or(String s, String fallback) {
    return s == null || s.isEmpty() ? fallback : s;
  }

  private String required(String key) {
    var v = env.get(key);
    if (or(v, null) == null)
      throw secrets.configNotConfiguredError(
          key, key.equals("PAYPAL_WEBHOOK_ID") ? "payment webhook verification" : "payments");
    return v;
  }

  private synchronized String accessToken() throws IOException, InterruptedException {
    if (token != null && clock.millis() < expires - 60000) return token;
    String auth =
        Base64.getEncoder()
            .encodeToString(
                (required("PAYPAL_CLIENT_ID") + ":" + required("PAYPAL_CLIENT_SECRET"))
                    .getBytes(UTF_8));
    Http.Response res;
    try {
      res =
          http.post(
              base + "/v1/oauth2/token",
              "grant_type=client_credentials",
              Map.of(
                  "headers",
                  Map.of(
                      "Authorization",
                      "Basic " + auth,
                      "Content-Type",
                      "application/x-www-form-urlencoded"),
                  "redirect",
                  "manual",
                  "timeout",
                  15000));
    } catch (Http.Failure failure) {
      if (failure.response == null) throw failure;
      res = failure.response;
    }
    JsonNode b = JSON.valueToTree(res.data());
    if (res.status() / 100 != 2)
      throw new ApiError(
          res.status(),
          "PayPal OAuth token request failed ("
              + res.status()
              + "): "
              + b.path("error_description").asText(b.path("error").asText(res.statusText())),
          b.path("error").textValue(),
          null);
    token = or(b.path("access_token").textValue(), null);
    if (token == null)
      throw new ApiError(
          res.status(), "PayPal OAuth token response missing access_token", null, null);
    expires = clock.millis() + 1000L * b.path("expires_in").asInt(300);
    return token;
  }

  private JsonNode call(String path, String method, Object payload, String key)
      throws IOException, InterruptedException {
    var headers = new LinkedHashMap<String, String>();
    headers.put("Authorization", "Bearer " + accessToken());
    if (payload != null) headers.put("Content-Type", "application/json");
    if (or(key, null) != null) headers.put("PayPal-Request-Id", key);
    var options =
        new LinkedHashMap<String, Object>(
            Map.of("method", method, "headers", headers, "timeout", 15000, "redirect", "manual"));
    if (payload != null) options.put("body", JSON.writeValueAsString(payload));
    Http.Response res;
    try {
      res = http.request(base + path, options);
    } catch (Http.Failure failure) {
      if (failure.response == null) throw failure;
      res = failure.response;
    }
    JsonNode b = JSON.valueToTree(res.data());
    if (res.status() / 100 != 2)
      throw new ApiError(
          res.status(),
          "PayPal "
              + method
              + " "
              + path
              + " failed ("
              + res.status()
              + "): "
              + b.path("message").asText(b.path("error_description").asText(res.statusText())),
          b.path("name").asText(b.path("error").textValue()),
          b.path("debug_id").textValue());
    return b;
  }

  private static String path(String prefix, String id) {
    return prefix + "/" + Payments.component(id);
  }

  public JsonNode getSubscription(String id) throws IOException, InterruptedException {
    return call(path(SUB, id), "GET", null, null);
  }

  public JsonNode getPlan(String id) throws IOException, InterruptedException {
    return call(path(PLAN, id), "GET", null, null);
  }

  public JsonNode getOrder(String id) throws IOException, InterruptedException {
    return call(path(ORDER, id), "GET", null, null);
  }

  public JsonNode captureOrder(String id) throws IOException, InterruptedException {
    return call(path(ORDER, id) + "/capture", "POST", null, null);
  }

  public record Checkout(String id, String url) {}

  public record Revision(JsonNode subscription, String approveUrl) {}

  private static String approve(JsonNode object) {
    for (var link : object.path("links"))
      if ("approve".equals(link.path("rel").asText())) return link.path("href").textValue();
    return null;
  }

  public String createProduct(String name, String description, String type)
      throws IOException, InterruptedException {
    var body =
        JSON.createObjectNode()
            .put("name", name)
            .put("type", Objects.requireNonNullElse(type, "SERVICE"))
            .put("category", "SOFTWARE");
    if (description != null) body.put("description", description);
    return call("/v1/catalogs/products", "POST", body, null).path("id").textValue();
  }

  public record Plan(
      String productId,
      String name,
      String interval,
      Integer intervalCount,
      String price,
      String currency) {}

  public String createPlan(Plan p) throws IOException, InterruptedException {
    var cycle =
        Map.of(
            "frequency",
            Map.of(
                "interval_unit",
                p.interval(),
                "interval_count",
                Objects.requireNonNullElse(p.intervalCount(), 1)),
            "tenure_type",
            "REGULAR",
            "sequence",
            1,
            "total_cycles",
            0,
            "pricing_scheme",
            Map.of(
                "fixed_price",
                Map.of(
                    "value",
                    p.price(),
                    "currency_code",
                    Objects.requireNonNullElse(p.currency(), "USD"))));
    return call(
            PLAN,
            "POST",
            Map.of(
                "product_id",
                p.productId(),
                "name",
                p.name(),
                "billing_cycles",
                List.of(cycle),
                "payment_preferences",
                Map.of("auto_bill_outstanding", true, "payment_failure_threshold", 3)),
            null)
        .path("id")
        .textValue();
  }

  public record Options(
      String returnUrl, String cancelUrl, String customId, String idempotencyKey) {
    Map<String, String> context(String action) {
      return Map.of("return_url", returnUrl, "cancel_url", cancelUrl, "user_action", action);
    }
  }

  public Checkout createSubscription(String plan, int quantity, Options o)
      throws IOException, InterruptedException {
    var body = JSON.createObjectNode().put("plan_id", plan);
    if (or(o.customId(), null) != null) body.put("custom_id", o.customId());
    if (quantity > 1) body.put("quantity", Integer.toString(quantity));
    body.set("application_context", JSON.valueToTree(o.context("SUBSCRIBE_NOW")));
    var result = call(SUB, "POST", body, o.idempotencyKey());
    return new Checkout(result.path("id").textValue(), approve(result));
  }

  public Checkout createOrder(String amount, String currency, String referenceId, Options o)
      throws IOException, InterruptedException {
    var unit = JSON.createObjectNode();
    if (or(referenceId, null) != null) unit.put("reference_id", referenceId);
    if (or(o.customId(), null) != null) unit.put("custom_id", o.customId());
    unit.set(
        "amount",
        JSON.valueToTree(
            Map.of("currency_code", Objects.requireNonNullElse(currency, "USD"), "value", amount)));
    var result =
        call(
            ORDER,
            "POST",
            Map.of(
                "intent",
                "CAPTURE",
                "purchase_units",
                List.of(unit),
                "application_context",
                o.context("PAY_NOW")),
            o.idempotencyKey());
    return new Checkout(result.path("id").textValue(), approve(result));
  }

  public Revision reviseSubscription(String id, String plan)
      throws IOException, InterruptedException {
    var result = call(path(SUB, id) + "/revise", "POST", Map.of("plan_id", plan), null);
    return new Revision(result, approve(result));
  }

  public boolean cancelSubscription(String id, String reason)
      throws IOException, InterruptedException {
    call(
        path(SUB, id) + "/cancel",
        "POST",
        Map.of("reason", Objects.requireNonNullElse(reason, "Canceled by the subscriber")),
        null);
    return true;
  }

  public static String normalizeSubscriptionStatus(String status) {
    return switch (String.valueOf(status)) {
      case "APPROVAL_PENDING", "APPROVED" -> "pending";
      case "ACTIVE" -> "active";
      case "SUSPENDED" -> "past_due";
      case "CANCELLED" -> "canceled";
      case "EXPIRED" -> "expired";
      default -> "unknown";
    };
  }

  private static Long date(JsonNode n) {
    try {
      return n.isTextual() ? Instant.parse(n.asText()).toEpochMilli() : null;
    } catch (DateTimeException e) {
      return null;
    }
  }

  private static String iso(Long value) {
    return value == null ? null : ISO.format(Instant.ofEpochMilli(value));
  }

  public static Payments.Subscription normalizeSubscription(JsonNode sub, JsonNode plan) {
    var status = sub.path("status").textValue();
    var active = "ACTIVE".equals(status);
    var update = sub.path("status_update_time");
    return new Payments.Subscription(
        "paypal",
        sub.path("id").textValue(),
        plan == null
            ? sub.path("plan_id").textValue()
            : plan.path("product_id").asText(sub.path("plan_id").textValue()),
        normalizeSubscriptionStatus(status),
        active,
        date(update.isMissingNode() || update.isNull() ? sub.path("create_time") : update),
        date(sub.at("/billing_info/next_billing_time")),
        active,
        "CANCELLED".equals(status) ? date(update) : null,
        sub);
  }

  private JsonNode plan(JsonNode sub) throws InterruptedException {
    var id = sub.path("plan_id").textValue();
    if (or(id, null) == null) return null;
    try {
      return getPlan(id);
    } catch (IOException e) {
      return null;
    }
  }

  private static void put(Map<String, Object> data, String key, JsonNode value) {
    if (value.isTextual()) data.put(key, value.textValue());
  }

  @Override
  public Payments.VerifiedReceipt verifyReceipt(String id, String productId) {
    return verifySubscription(id);
  }

  public Payments.VerifiedReceipt verifySubscription(String id) {
    try {
      var data = new LinkedHashMap<String, Object>();
      data.put("viaCheckoutSession", true);
      if (id.startsWith("I-")) {
        var sub = getSubscription(id);
        var normalized = normalizeSubscription(sub, plan(sub));
        var end = normalized.currentPeriodEnd();
        if (!normalized.isActive() || end != null && end <= clock.millis()) return null;
        put(data, "customerId", sub.at("/subscriber/payer_id"));
        put(data, "planId", sub.path("plan_id"));
        put(data, "subscriptionId", sub.path("id"));
        if (!sub.path("custom_id").asText("").isEmpty()) put(data, "userId", sub.path("custom_id"));
        return new Payments.VerifiedReceipt(
            normalized.productId(),
            sub.path("plan_id").textValue(),
            normalized.subscriptionId(),
            iso(end),
            true,
            data);
      }
      var order = getOrder(id);
      if ("APPROVED".equals(order.path("status").asText())) order = captureOrder(id);
      if (!"COMPLETED".equals(order.path("status").asText())) return null;
      var unit = order.at("/purchase_units/0");
      put(data, "customerId", order.at("/payer/payer_id"));
      put(data, "orderId", order.path("id"));
      if (!unit.path("custom_id").asText("").isEmpty()) put(data, "userId", unit.path("custom_id"));
      return new Payments.VerifiedReceipt(
          unit.path("reference_id").asText(unit.path("custom_id").asText("")),
          null,
          unit.at("/payments/captures/0/id").asText(order.path("id").textValue()),
          null,
          false,
          data);
    } catch (IOException e) {
      return null;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    }
  }

  private String stored(String user) {
    return registry
        .get("paymentRecords", Payments.Records.class)
        .map(records -> records.subscriptionId(user, "paypal"))
        .orElse(null);
  }

  @Override
  public boolean cancelSubscription(String user) {
    String id = stored(user);
    try {
      return or(id, null) != null && cancelSubscription(id, null);
    } catch (IOException e) {
      return false;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return false;
    }
  }

  @Override
  public Billing.Update updateSubscription(String user, String product) {
    return updateSubscription(user, product, 1);
  }

  public Billing.Update updateSubscription(String user, String product, int quantity) {
    try {
      String id = stored(user);
      if (or(id, null) != null) {
        var rev = reviseSubscription(id, product);
        if (or(rev.approveUrl(), null) != null)
          return new Billing.Update(rev.approveUrl(), false, null);
        var fields = new LinkedHashMap<String, Object>();
        fields.put("autoRenews", "ACTIVE".equals(rev.subscription().path("status").textValue()));
        String expiresAt = iso(date(rev.subscription().at("/billing_info/next_billing_time")));
        if (expiresAt != null) fields.put("expiresAt", expiresAt);
        return new Billing.Update(null, true, fields);
      }
      var redirect = new Payments(env).resolveCheckoutRedirectUrls("paypal", null);
      var key = "checkout:" + user + ":" + product + ":" + quantity + ":" + clock.millis() / 300000;
      String digest =
          HexFormat.of()
              .formatHex(MessageDigest.getInstance("SHA-256").digest(key.getBytes(UTF_8)))
              .substring(0, 36);
      var result =
          createSubscription(
              product,
              quantity,
              new Options(redirect.successUrl(), redirect.cancelUrl(), user, digest));
      return new Billing.Update(
          or(result.id(), null) == null ? null : or(result.url(), null), false, null);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    } catch (IOException e) {
      return new Billing.Update(null, false, null);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return new Billing.Update(null, false, null);
    }
  }

  public record VerifiedEvent(String id, String type, JsonNode resource) {}

  public VerifiedEvent verifyWebhookSignature(
      String algorithm, String cert, String id, String sig, String time, JsonNode event)
      throws IOException, InterruptedException {
    var body =
        Map.of(
            "auth_algo",
            algorithm,
            "cert_url",
            cert,
            "transmission_id",
            id,
            "transmission_sig",
            sig,
            "transmission_time",
            time,
            "webhook_id",
            required("PAYPAL_WEBHOOK_ID"),
            "webhook_event",
            event);
    var result = call("/v1/notifications/verify-webhook-signature", "POST", body, null);
    if (!"SUCCESS".equals(result.path("verification_status").textValue())) return null;
    return new VerifiedEvent(
        event.path("id").textValue(),
        or(event.path("event_type").textValue(), ""),
        event.hasNonNull("resource") ? event.get("resource") : JSON.createObjectNode());
  }

  private static String header(Map<String, ?> headers, String key) {
    for (var entry : headers.entrySet())
      if (entry.getKey().equalsIgnoreCase("paypal-" + key)) {
        Object value = entry.getValue();
        if (value instanceof List<?> values && !values.isEmpty()) value = values.getFirst();
        if (value instanceof String[] values && values.length > 0) value = values[0];
        if (value instanceof String s) return or(s, null);
      }
    return null;
  }

  @Override
  public PaymentEvents.Event handleWebhookEvent(byte[] raw, Map<String, ?> headers) {
    if (raw == null || raw.length == 0 || headers == null) return null;
    String id = header(headers, "transmission-id"),
        time = header(headers, "transmission-time"),
        sig = header(headers, "transmission-sig"),
        cert = header(headers, "cert-url");
    if (id == null || time == null || sig == null || cert == null) return null;
    try {
      var parsed = JSON.readTree(raw);
      if (parsed == null || !parsed.isObject()) return null;
      var event =
          verifyWebhookSignature(or(header(headers, "auth-algo"), ""), cert, id, sig, time, parsed);
      if (event == null || event.type().isEmpty()) return null;
      var type =
          switch (event.type()) {
            case "BILLING.SUBSCRIPTION.CREATED", "BILLING.SUBSCRIPTION.ACTIVATED" -> "created";
            case "BILLING.SUBSCRIPTION.UPDATED",
                "BILLING.SUBSCRIPTION.RE-ACTIVATED",
                "PAYMENT.SALE.COMPLETED" ->
                "renewed";
            case "BILLING.SUBSCRIPTION.CANCELLED" -> "canceled";
            case "BILLING.SUBSCRIPTION.SUSPENDED" -> "paused";
            case "BILLING.SUBSCRIPTION.EXPIRED" -> "expired";
            case "PAYMENT.SALE.REFUNDED", "PAYMENT.SALE.REVERSED" -> "refund";
            default -> event.type();
          };
      var sub = event.resource();
      if (event.type().startsWith("PAYMENT.SALE.")) {
        String agreement = or(sub.path("billing_agreement_id").textValue(), null);
        if (agreement == null) return new PaymentEvents.Event(type, null);
        try {
          sub = getSubscription(agreement);
        } catch (IOException e) {
          return new PaymentEvents.Event(type, null);
        }
      } else if (!event.type().startsWith("BILLING.SUBSCRIPTION."))
        return new PaymentEvents.Event(type, null);
      var p = plan(sub);
      var n = normalizeSubscription(sub, p);
      return new PaymentEvents.Event(
          type,
          new PaymentEvents.Subscription(
              sub.at("/subscriber/payer_id").textValue(),
              p == null ? null : p.path("product_id").textValue(),
              or(sub.path("plan_id").textValue(), null),
              iso(n.currentPeriodEnd()),
              n.willRenew(),
              n.status(),
              n.isActive(),
              n.subscriptionId()));
    } catch (IOException | Secrets.NotConfigured e) {
      return null;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    }
  }
}
