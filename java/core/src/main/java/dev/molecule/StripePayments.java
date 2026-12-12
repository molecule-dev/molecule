package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.annotation.*;
import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.*;
import java.net.*;
import java.security.*;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class StripePayments
    implements Payments.Receipts,
        Payments.Webhooks,
        Billing.Checkout,
        Billing.Cancel,
        Billing.Portal {
  private final Http http;
  private final Clock clock;
  private final BondRegistry registry;
  private final Map<String, String> env;
  private final Secrets secrets;
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private static final String VERSION = "2026-07-29.dahlia";

  public StripePayments(BondRegistry registry, Map<String, String> env, Clock clock) {
    this.registry = registry;
    this.env = Map.copyOf(env);
    this.clock = clock;
    http = new Http(registry);
    secrets = new Secrets(registry, env);
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  private static String id(JsonNode n) {
    return n.isTextual() ? n.textValue() : n.path("id").textValue();
  }

  private static String path(String prefix, String id) {
    if (!present(id) || id.equals(".") || id.equals(".."))
      throw new IllegalArgumentException("Invalid Stripe identifier");
    return prefix + "/" + Payments.component(id);
  }

  private static Map<String, String> fields(Object... args) {
    var out = new LinkedHashMap<String, String>();
    for (int i = 0; i < args.length; i += 2)
      if (args[i + 1] != null) out.put(args[i].toString(), args[i + 1].toString());
    return out;
  }

  private static String form(Map<String, String> values) {
    var j = new StringJoiner("&");
    values.forEach(
        (k, v) -> j.add(URLEncoder.encode(k, UTF_8) + "=" + URLEncoder.encode(v, UTF_8)));
    return j.toString();
  }

  private static void metadata(
      Map<String, String> body, String prefix, Map<String, String> values) {
    if (values != null) values.forEach((k, v) -> body.put(prefix + "[" + k + "]", v));
  }

  private JsonNode request(
      String method, String path, Map<String, String> form, String key, String account)
      throws IOException, InterruptedException {
    var secret = env.get("STRIPE_SECRET_KEY");
    if (!present(secret)) throw secrets.configNotConfiguredError("STRIPE_SECRET_KEY", "payments");
    var headers =
        fields(
            "Authorization",
            "Bearer " + secret,
            "Stripe-Version",
            VERSION,
            "Stripe-Account",
            account);
    var options =
        new LinkedHashMap<String, Object>(
            Map.of("method", method, "headers", headers, "redirect", "manual", "timeout", 15000));
    if (method.equals("POST")) {
      headers.put("Content-Type", "application/x-www-form-urlencoded");
      headers.put("Idempotency-Key", present(key) ? key : "stripe-java-retry-" + UUID.randomUUID());
      options.put("body", form(form));
    }
    for (int attempt = 0; ; attempt++) {
      try {
        var response = http.request("https://api.stripe.com/v1/" + path, options);
        if (response.status() / 100 != 2) throw new IOException("Stripe HTTP " + response.status());
        return JSON.valueToTree(response.data());
      } catch (Http.Failure failure) {
        var res = failure.response;
        if (attempt >= 2 || res != null && !retry(res)) throw failure;
        Thread.sleep(500L << attempt);
      }
    }
  }

  private static boolean retry(Http.Response response) {
    for (var e : response.headers().entrySet())
      if (e.getKey().equalsIgnoreCase("stripe-should-retry"))
        return Boolean.parseBoolean(e.getValue());
    return response.status() == 409 || response.status() >= 500;
  }

  private JsonNode get(String path) throws IOException, InterruptedException {
    return request("GET", path, Map.of(), null, null);
  }

  private JsonNode post(String path, Map<String, String> body, String key)
      throws IOException, InterruptedException {
    return request("POST", path, body, key, null);
  }

  private static ObjectNode subscription(JsonNode n) throws IOException {
    if (!n.at("/items/data").isArray()) throw new IOException("Subscription missing items");
    var out = JSON.createObjectNode();
    for (String name : List.of("id", "status", "cancel_at_period_end", "canceled_at"))
      if (n.has(name)) out.set(name, n.get(name));
    var customer = id(n.path("customer"));
    if (customer != null) out.put("customer", customer);
    var items = out.putObject("items").putArray("data");
    for (var item : n.at("/items/data")) {
      var struct = items.addObject();
      for (var k : List.of("id", "quantity")) if (item.has(k)) struct.set(k, item.get(k));
      if (item.hasNonNull("price")) {
        var price = struct.putObject("price");
        for (var k : List.of("id", "product"))
          if (item.path("price").path(k).isTextual()) price.set(k, item.path("price").get(k));
      }
    }
    for (var k : List.of("current_period_start", "current_period_end")) {
      var date = n.at("/items/data/0/" + k);
      if (date.isNumber()) out.set(k, date);
      else out.put(k, 0);
    }
    return out;
  }

  public JsonNode getSubscription(String id) throws IOException, InterruptedException {
    return subscription(get(path("subscriptions", id) + "?expand[0]=items.data"));
  }

  public JsonNode updateSubscription(String id, Map<String, String> changes)
      throws IOException, InterruptedException {
    return subscription(post(path("subscriptions", id), changes, null));
  }

  public JsonNode cancelImmediately(String id) throws IOException, InterruptedException {
    return subscription(request("DELETE", path("subscriptions", id), Map.of(), null, null));
  }

  public static Payments.Subscription normalizeSubscription(JsonNode n) {
    var status = n.path("status").textValue();
    var canceled = n.path("canceled_at").asLong();
    return new Payments.Subscription(
        "stripe",
        n.path("id").textValue(),
        n.at("/items/data/0/price/product").asText(""),
        PaymentEvents.normalizeCaptureStatus(status),
        Payments.isActiveStatus(status),
        n.path("current_period_start").asLong() * 1000L,
        n.path("current_period_end").asLong() * 1000L,
        !n.path("cancel_at_period_end").asBoolean(),
        canceled == 0 ? null : canceled * 1000L,
        n);
  }

  public record Session(String id, String url, String subscription) {}

  public Session getCheckoutSession(String id) throws IOException, InterruptedException {
    var n = get(path("checkout/sessions", id));
    return new Session(
        n.path("id").textValue(), n.path("url").textValue(), id(n.path("subscription")));
  }

  public record CheckoutOptions(
      String priceId,
      int quantity,
      String successUrl,
      String cancelUrl,
      String customerId,
      String clientReferenceId,
      Map<String, String> metadata,
      String idempotencyKey) {}

  public record Link(String id, String url) {}

  public Link createCustomerPortalSession(String customerId, String returnUrl)
      throws IOException, InterruptedException {
    var res =
        post(
            "billing_portal/sessions",
            fields("customer", customerId, "return_url", returnUrl),
            null);
    return new Link(res.path("id").textValue(), res.path("url").textValue());
  }

  public Link createCheckoutSession(CheckoutOptions o) throws IOException, InterruptedException {
    var body =
        fields(
            "mode",
            "subscription",
            "payment_method_types[0]",
            "card",
            "line_items[0][price]",
            o.priceId(),
            "line_items[0][quantity]",
            Math.max(1, o.quantity()),
            "success_url",
            o.successUrl(),
            "cancel_url",
            o.cancelUrl(),
            "customer",
            o.customerId(),
            "client_reference_id",
            o.clientReferenceId());
    metadata(body, "metadata", o.metadata());
    metadata(body, "subscription_data[metadata]", o.metadata());
    var n = post("checkout/sessions", body, o.idempotencyKey());
    return new Link(n.path("id").textValue(), n.path("url").textValue());
  }

  private static String iso(long millis) {
    return millis == 0 ? null : ISO.format(Instant.ofEpochMilli(millis));
  }

  @Override
  public Payments.VerifiedReceipt verifyReceipt(String id, String product) {
    return verifySubscription(id);
  }

  public Payments.VerifiedReceipt verifySubscription(String id) {
    try {
      boolean session = id.startsWith("cs_");
      if (session) id = getCheckoutSession(id).subscription();
      if (!present(id)) return null;
      var s = getSubscription(id);
      var n = normalizeSubscription(s);
      long end = n.currentPeriodEnd();
      if (!n.isActive() || end != 0 && end <= clock.millis()) return null;
      var data = new LinkedHashMap<String, Object>();
      if (s.hasNonNull("customer")) data.put("customerId", s.path("customer").asText());
      data.put("viaCheckoutSession", session);
      return new Payments.VerifiedReceipt(
          n.productId(),
          s.at("/items/data/0/price/id").textValue(),
          n.subscriptionId(),
          iso(end),
          n.willRenew(),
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
        .map(records -> records.subscriptionId(user, "stripe"))
        .orElse(null);
  }

  @Override
  public boolean cancelSubscription(String user) {
    String id = stored(user);
    try {
      if (!present(id)) return false;
      getSubscription(id);
      updateSubscription(id, Map.of("cancel_at_period_end", "true"));
      return true;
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
      var id = stored(user);
      if (present(id)) {
        var current = getSubscription(id);
        var status = current.path("status").asText("");
        if (!Set.of("", "active", "trialing", "canceled", "incomplete_expired").contains(status))
          return new Billing.Update(null, false, null);
        var item = current.at("/items/data/0/id").textValue();
        if (present(item) && (status.isEmpty() || Payments.isActiveStatus(status))) {
          var updated =
              updateSubscription(
                  id,
                  fields(
                      "proration_behavior",
                      "always_invoice",
                      "payment_behavior",
                      "error_if_incomplete",
                      "items[0][id]",
                      item,
                      "items[0][price]",
                      product,
                      "items[0][quantity]",
                      Math.max(1, quantity)));
          var fields = new LinkedHashMap<String, Object>();
          fields.put("autoRenews", !updated.path("cancel_at_period_end").asBoolean());
          var expiry = iso(updated.path("current_period_end").asLong() * 1000L);
          if (expiry != null) fields.put("expiresAt", expiry);
          return new Billing.Update(null, true, fields);
        }
      }
      var redirect =
          new Payments(env).resolveCheckoutRedirectUrls("stripe", "{CHECKOUT_SESSION_ID}");
      var key = "checkout:" + user + ":" + product + ":" + quantity + ":" + clock.millis() / 300000;
      String digest =
          HexFormat.of()
              .formatHex(MessageDigest.getInstance("SHA-256").digest(key.getBytes(UTF_8)));
      var link =
          createCheckoutSession(
              new CheckoutOptions(
                  product,
                  quantity,
                  redirect.successUrl(),
                  redirect.cancelUrl(),
                  null,
                  user,
                  Map.of("userId", user),
                  digest));
      return new Billing.Update(
          present(link.id()) && present(link.url()) ? link.url() : null, false, null);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    } catch (IOException e) {
      return new Billing.Update(null, false, null);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return new Billing.Update(null, false, null);
    }
  }

  public Link portal(String user, String returnUrl) {
    var customer =
        registry
            .get("paymentRecords", Payments.Records.class)
            .map(records -> records.customerId(user, "stripe"))
            .orElse(null);
    if (!present(customer)) return null;
    var url = returnUrl != null ? returnUrl : env.getOrDefault("APP_ORIGIN", env.get("ORIGIN"));
    try {
      var n =
          post("billing_portal/sessions", fields("customer", customer, "return_url", url), null);
      return new Link(n.path("id").textValue(), n.path("url").textValue());
    } catch (IOException e) {
      return null;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    }
  }

  @Override
  public String createPortalSession(String user, String returnUrl) {
    var link = portal(user, returnUrl);
    return link == null ? null : link.url();
  }

  @Override
  public PaymentEvents.Event handleWebhookEvent(byte[] raw, Map<String, ?> headers) {
    if (raw == null) return null;
    try {
      return PaymentEvents.parseCaptureWebhookEvent(
          verifyWebhookSignature(raw, header(headers, "stripe-signature"), null));
    } catch (IOException | SecurityException | Secrets.NotConfigured e) {
      return null;
    }
  }

  public record Setup(String id, String clientSecret, String customerId) {}

  public Setup createSetupIntent(String customer, Map<String, String> values, String key)
      throws IOException, InterruptedException {
    var body = fields();
    metadata(body, "metadata", values);
    if (!present(customer))
      customer =
          post("customers", body, present(key) ? key + ":customer" : null).path("id").textValue();
    body.putAll(
        fields("customer", customer, "payment_method_types[0]", "card", "usage", "off_session"));
    var n = post("setup_intents", body, key);
    var secret = n.path("client_secret").textValue();
    if (!present(secret)) throw new IOException("Stripe SetupIntent missing client_secret");
    return new Setup(n.path("id").textValue(), secret, customer);
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Card(
      String id, String customerId, String brand, String last4, int expMonth, int expYear) {}

  public Card getPaymentMethod(String method) {
    try {
      var n = get(path("payment_methods", method));
      var card = n.path("card");
      if (!card.isObject()) return null;
      return new Card(
          n.path("id").textValue(),
          id(n.path("customer")),
          card.path("brand").textValue(),
          card.path("last4").textValue(),
          card.path("exp_month").asInt(),
          card.path("exp_year").asInt());
    } catch (IOException e) {
      return null;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return null;
    }
  }

  public boolean detachPaymentMethod(String method) {
    try {
      post(path("payment_methods", method) + "/detach", Map.of(), null);
      return true;
    } catch (IOException e) {
      return false;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return false;
    }
  }

  public record Amount(
      String customerId,
      double amountCents,
      String currency,
      String description,
      Map<String, String> metadata,
      String idempotencyKey) {
    Map<String, String> body() {
      var body =
          fields(
              "customer",
              customerId,
              "amount",
              Math.round(amountCents),
              "currency",
              Objects.requireNonNullElse(currency, "usd"),
              "description",
              description);
      StripePayments.metadata(body, "metadata", metadata);
      return body;
    }
  }

  public record InvoiceItem(String id, long amountCents) {}

  public InvoiceItem reportUsageOverage(Amount o, String price, String subscription)
      throws IOException, InterruptedException {
    var body = o.body();
    body.put("metadata[overagePriceId]", price);
    if (present(subscription)) body.put("subscription", subscription);
    var n = post("invoiceitems", body, o.idempotencyKey());
    return new InvoiceItem(n.path("id").textValue(), n.path("amount").asLong());
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Charge(
      @JsonInclude(JsonInclude.Include.ALWAYS) String id,
      String status,
      long amountCents,
      String failureMessage,
      String declineCode) {}

  public Charge chargeOffSession(Amount o, String method) throws IOException, InterruptedException {
    long amount = Math.round(o.amountCents());
    if (!Double.isFinite(o.amountCents()) || amount <= 0)
      throw new IllegalArgumentException("chargeOffSession requires a positive amountCents");
    if (!present(method)) {
      try {
        var customer = get(path("customers", o.customerId()));
        if (!customer.path("deleted").asBoolean())
          method = id(customer.at("/invoice_settings/default_payment_method"));
      } catch (IOException unavailable) {
        method = null;
      }
    }
    if (!present(method))
      method =
          get("payment_methods?customer="
                  + Payments.component(o.customerId())
                  + "&type=card&limit=1")
              .at("/data/0/id")
              .textValue();
    if (!present(method))
      return new Charge(null, "failed", 0, "No saved card on file for this customer.", null);
    var body = o.body();
    body.putAll(
        fields(
            "payment_method",
            method,
            "off_session",
            true,
            "confirm",
            true,
            "automatic_payment_methods[enabled]",
            true,
            "automatic_payment_methods[allow_redirects]",
            "never"));
    try {
      var n = post("payment_intents", body, o.idempotencyKey());
      var status = n.path("status").textValue();
      var id = n.path("id").textValue();
      if ("succeeded".equals(status)) {
        long received = n.path("amount_received").asLong();
        return new Charge(id, status, received == 0 ? amount : received, null, null);
      }
      return declined(n, n.path("last_payment_error"));
    } catch (Http.Failure failure) {
      if (failure.response == null) throw failure;
      JsonNode error = JSON.<JsonNode>valueToTree(failure.response.data()).path("error");
      if (!"card_error".equals(error.path("type").textValue())) throw failure;
      return declined(error.path("payment_intent"), error);
    }
  }

  private static Charge declined(JsonNode intent, JsonNode error) {
    return new Charge(
        intent.path("id").textValue(),
        "requires_action".equals(intent.path("status").textValue()) ? "requires_action" : "failed",
        0,
        error.path("message").textValue(),
        error.path("decline_code").textValue());
  }

  public record BusinessProfile(
      String name,
      String url,
      String productDescription,
      String supportEmail,
      String supportPhone,
      String mcc) {}

  public record AccountOptions(
      String type,
      String country,
      String email,
      BusinessProfile businessProfile,
      Map<String, String> metadata,
      String idempotencyKey) {}

  public record Account(String id) {}

  public Account createConnectedAccount(AccountOptions o) throws IOException, InterruptedException {
    var body = fields("type", o.type(), "country", o.country(), "email", o.email());
    var p = o.businessProfile();
    if (p != null)
      metadata(
          body,
          "business_profile",
          fields(
              "name",
              p.name(),
              "url",
              p.url(),
              "product_description",
              p.productDescription(),
              "support_email",
              p.supportEmail(),
              "support_phone",
              p.supportPhone(),
              "mcc",
              p.mcc()));
    metadata(body, "metadata", o.metadata());
    return new Account(post("accounts", body, o.idempotencyKey()).path("id").textValue());
  }

  public record AccountLink(String url, long expiresAt) {}

  public AccountLink createAccountLink(
      String accountId, String returnUrl, String refreshUrl, String type, String key)
      throws IOException, InterruptedException {
    var n =
        post(
            "account_links",
            fields(
                "account",
                accountId,
                "return_url",
                returnUrl,
                "refresh_url",
                refreshUrl,
                "type",
                type),
            key);
    return new AccountLink(n.path("url").textValue(), n.path("expires_at").asLong());
  }

  public record TransferOptions(
      long amount,
      String currency,
      String destination,
      String sourceTransaction,
      String transferGroup,
      Map<String, String> metadata,
      String idempotencyKey) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Transfer(
      String id, long amount, String currency, String destination, String transferGroup) {}

  public Transfer createTransfer(TransferOptions o) throws IOException, InterruptedException {
    var body =
        fields(
            "amount",
            o.amount(),
            "currency",
            o.currency(),
            "destination",
            o.destination(),
            "source_transaction",
            o.sourceTransaction(),
            "transfer_group",
            o.transferGroup());
    metadata(body, "metadata", o.metadata());
    var n = post("transfers", body, o.idempotencyKey());
    return new Transfer(
        n.path("id").textValue(),
        n.path("amount").asLong(),
        n.path("currency").textValue(),
        Objects.requireNonNullElse(id(n.path("destination")), ""),
        n.path("transfer_group").textValue());
  }

  public record PayoutOptions(
      String accountId,
      long amount,
      String currency,
      String method,
      Map<String, String> metadata,
      String idempotencyKey) {}

  public record Payout(String id, long amount, String currency, String status, long arrivalDate) {}

  public Payout createPayout(PayoutOptions o) throws IOException, InterruptedException {
    if (!present(o.accountId()))
      throw new IllegalArgumentException("Connected account is required");
    var body = fields("amount", o.amount(), "currency", o.currency(), "method", o.method());
    metadata(body, "metadata", o.metadata());
    var n = request("POST", "payouts", body, o.idempotencyKey(), o.accountId());
    return new Payout(
        n.path("id").textValue(),
        n.path("amount").asLong(),
        n.path("currency").textValue(),
        n.path("status").textValue(),
        n.path("arrival_date").asLong());
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record AccountStatus(
      String id,
      boolean chargesEnabled,
      boolean payoutsEnabled,
      boolean requirementsCurrent,
      String type,
      List<String> currentlyDue) {}

  public AccountStatus getAccountStatus(String accountId) throws IOException, InterruptedException {
    var n = get(path("accounts", accountId));
    var due = new ArrayList<String>();
    for (var v : n.at("/requirements/currently_due")) due.add(v.asText());
    return new AccountStatus(
        n.path("id").textValue(),
        n.path("charges_enabled").isBoolean() && n.path("charges_enabled").asBoolean(),
        n.path("payouts_enabled").isBoolean() && n.path("payouts_enabled").asBoolean(),
        due.isEmpty(),
        n.path("type").textValue(),
        List.copyOf(due));
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record ConnectEvent(
      String type, String rawType, String resourceId, String accountId, JsonNode data) {}

  private static String header(Map<String, ?> headers, String key) {
    if (headers != null)
      for (var e : headers.entrySet())
        if (e.getKey().equalsIgnoreCase(key)) {
          Object value = e.getValue();
          if (value instanceof List<?> list && !list.isEmpty()) value = list.getFirst();
          if (value instanceof String[] array && array.length > 0) value = array[0];
          if (value instanceof String s) return s;
        }
    return null;
  }

  public JsonNode verifyWebhookSignature(byte[] raw, String signature, String override)
      throws IOException {
    var secret = present(override) ? override : env.get("STRIPE_WEBHOOK_SECRET");
    if (!present(secret))
      throw secrets.configNotConfiguredError(
          "STRIPE_WEBHOOK_SECRET", "payment webhook verification");
    String payload = new String(raw, UTF_8);
    if (!Arrays.equals(payload.getBytes(UTF_8), raw)
        || !PaymentEvents.verifyCaptureWebhookSignature(
            payload, signature, secret, clock.millis(), 300))
      throw new SecurityException("Invalid Stripe webhook signature");
    var event = JSON.readTree(payload);
    if (!event.path("type").isTextual()) throw new IOException("Missing Stripe webhook event type");
    var out = JSON.createObjectNode().put("type", event.path("type").asText());
    var data = event.at("/data/object");
    out.putObject("data").set("object", data.isObject() ? data : JSON.createObjectNode());
    return out;
  }

  public ConnectEvent processConnectWebhook(Map<String, ?> headers, byte[] raw) throws IOException {
    String signature = header(headers, "stripe-signature");
    if (!present(signature)) throw new IllegalArgumentException("Missing stripe-signature header");
    var event = verifyWebhookSignature(raw, signature, env.get("STRIPE_CONNECT_WEBHOOK_SECRET"));
    var type = event.path("type").textValue();
    var name =
        switch (type) {
          case "account.updated",
              "payout.created",
              "transfer.created",
              "application_fee.refunded" ->
              type;
          default -> "unknown";
        };
    var data = event.at("/data/object");
    var account = header(headers, "stripe-account");
    return new ConnectEvent(
        name,
        type,
        data.path("id").textValue(),
        present(account) ? account : data.path("account").textValue(),
        data);
  }
}
