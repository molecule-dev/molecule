package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.*;
import java.time.format.*;
import java.util.*;

/** In-memory hosted checkout simulator. Never use as proof of a real payment. */
public final class PaymentCapture {
  public record Price(String productId, Long unitAmount, String currency, String interval) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Customer(String id, String userId, long createdAt) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Session(
      String id,
      String userId,
      String customerId,
      String priceId,
      String productId,
      int quantity,
      String status,
      String url,
      String successUrl,
      String cancelUrl,
      long createdAt,
      String subscriptionId) {}

  public record Subscription(
      String id,
      String itemId,
      String customerId,
      String userId,
      String priceId,
      String productId,
      int quantity,
      String status,
      long currentPeriodStart,
      long currentPeriodEnd,
      boolean cancelAtPeriodEnd,
      Long canceledAt,
      long createdAt) {}

  public record Portal(String id, String userId, String customerId, String url, long createdAt) {}

  public record Refund(
      String id,
      String subscriptionId,
      Long amount,
      String currency,
      String reason,
      boolean canceledSubscription,
      long createdAt) {}

  public record WebhookEventRecord(
      String id, String type, long created, Map<String, Object> data) {}

  public record WebhookDeliveryRecord(
      String id, String eventId, String type, boolean verified, String error, long receivedAt) {}

  public record OperationRecord(String operation, Map<String, Object> detail, long timestamp) {}

  public record SignedWebhookRequest(
      String rawBody,
      Map<String, Object> body,
      Map<String, String> headers,
      WebhookEventRecord event) {}

  public record Snapshot(
      List<Customer> customers,
      List<Session> checkoutSessions,
      List<Subscription> subscriptions,
      List<Refund> refunds,
      List<Portal> portalSessions,
      List<SetupIntent> setupIntents,
      List<Method> paymentMethods) {}

  public synchronized List<WebhookEventRecord> webhookEvents() {
    return List.copyOf(webhookEvents);
  }

  public synchronized List<WebhookDeliveryRecord> webhookDeliveries() {
    return List.copyOf(webhookDeliveries);
  }

  public synchronized List<OperationRecord> operations() {
    return List.copyOf(operations);
  }

  public record Verified(
      String productId,
      String priceId,
      String transactionId,
      String expiresAt,
      boolean autoRenews,
      Map<String, Object> data) {}

  public static final class CaptureError extends IllegalStateException {
    private static final long serialVersionUID = 1L;
    public final String errorKey;
    public final int statusCode;

    CaptureError(String code, String message) {
      super(message);
      errorKey = "payments.capture." + code;
      statusCode = code.equals("notFound") ? 404 : code.equals("unsupported") ? 501 : 409;
    }
  }

  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Map<String, Integer> counters = new HashMap<>();
  private final Map<String, Customer> customers = new LinkedHashMap<>();
  private final Map<String, Subscription> subscriptions = new LinkedHashMap<>();
  private final Map<String, Session> sessions = new LinkedHashMap<>();
  private final List<Refund> refunds = new ArrayList<>();
  private final List<Portal> portals = new ArrayList<>();
  private final List<WebhookEventRecord> webhookEvents = new ArrayList<>();
  private final List<WebhookDeliveryRecord> webhookDeliveries = new ArrayList<>();
  private final List<OperationRecord> operations = new ArrayList<>();
  private final String webhookSecret;
  private final long webhookToleranceSeconds;
  private final Map<String, Price> catalog;
  private final Clock clock;
  private final String provider;
  private final Payments payments;
  private final boolean auto, strict;

  public PaymentCapture(
      Map<String, Price> catalog,
      Clock clock,
      String provider,
      Payments payments,
      boolean autoComplete,
      boolean strictCatalog) {
    this(
        catalog,
        clock,
        provider,
        payments,
        autoComplete,
        strictCatalog,
        "whsec_capture_dev_secret",
        300);
  }

  public PaymentCapture(
      Map<String, Price> catalog,
      Clock clock,
      String provider,
      Payments payments,
      boolean autoComplete,
      boolean strictCatalog,
      String webhookSecret,
      long webhookToleranceSeconds) {
    this.catalog = Map.copyOf(catalog);
    this.clock = clock;
    this.provider = provider;
    this.payments = payments;
    auto = autoComplete;
    strict = strictCatalog;
    this.webhookSecret =
        webhookSecret == null || webhookSecret.isEmpty()
            ? "whsec_capture_dev_secret"
            : webhookSecret;
    this.webhookToleranceSeconds = webhookToleranceSeconds <= 0 ? 300 : webhookToleranceSeconds;
  }

  public Billing.Provider billing() {
    return new Billing.Provider(
        (user, price) -> updateSubscription(user, price, 1),
        this::cancelSubscription,
        this::createPortalSession);
  }

  public synchronized Snapshot getCaptured() {
    return new Snapshot(
        List.copyOf(customers.values()),
        List.copyOf(sessions.values()),
        List.copyOf(subscriptions.values()),
        List.copyOf(refunds),
        List.copyOf(portals),
        List.copyOf(intents.values()),
        List.copyOf(methods.values()));
  }

  public synchronized void clear() {
    customers.clear();
    intents.clear();
    methods.clear();
    subscriptions.clear();
    sessions.clear();
    refunds.clear();
    portals.clear();
    webhookEvents.clear();
    webhookDeliveries.clear();
    operations.clear();
    counters.clear();
  }

  private String next(String prefix) {
    return prefix
        + "_capture_"
        + String.format(Locale.ROOT, "%06d", counters.merge(prefix, 1, Integer::sum));
  }

  private long now() {
    return Math.floorDiv(clock.millis(), 1000);
  }

  private long end(long start, String priceId) {
    var date = Instant.ofEpochSecond(start).atZone(ZoneOffset.UTC);
    var price = catalog.get(priceId);
    return (switch (price == null ? "month" : Objects.toString(price.interval(), "month")) {
          case "day" -> date.plusDays(1);
          case "week" -> date.plusWeeks(1);
          case "year" -> date.withDayOfMonth(1).plusYears(1).plusDays(date.getDayOfMonth() - 1);
          default -> date.withDayOfMonth(1).plusMonths(1).plusDays(date.getDayOfMonth() - 1);
        })
        .toEpochSecond();
  }

  private static boolean active(Subscription sub) {
    return Payments.isActiveStatus(sub.status());
  }

  private static String expires(Subscription sub) {
    return ISO.format(Instant.ofEpochSecond(sub.currentPeriodEnd()));
  }

  private Subscription replace(
      Subscription s, String status, long start, long end, boolean cancel, Long canceledAt) {
    var changed =
        new Subscription(
            s.id(),
            s.itemId(),
            s.customerId(),
            s.userId(),
            s.priceId(),
            s.productId(),
            s.quantity(),
            status,
            start,
            end,
            cancel,
            canceledAt,
            s.createdAt());
    subscriptions.put(changed.id(), changed);
    return changed;
  }

  private Subscription settle(Subscription s) {
    if (s != null
        && s.cancelAtPeriodEnd()
        && !s.status().equals("canceled")
        && now() >= s.currentPeriodEnd())
      return replace(
          s, "canceled", s.currentPeriodStart(), s.currentPeriodEnd(), true, s.currentPeriodEnd());
    return s;
  }

  private Subscription require(String id) {
    var sub = settle(subscriptions.get(id));
    if (sub == null)
      throw new CaptureError("notFound", "No captured subscription with id \"" + id + "\".");
    return sub;
  }

  private Subscription latest(String user) {
    Subscription result = null;
    for (var s : subscriptions.values()) if (s.userId().equals(user)) result = s;
    return settle(result);
  }

  public synchronized Billing.Update updateSubscription(String user, String priceId, double count) {
    int quantity = Math.max(1, (int) Math.floor(count));
    if (priceId == null || priceId.isEmpty() || strict && !catalog.containsKey(priceId))
      return new Billing.Update(null, false, null);
    var price = catalog.get(priceId);
    var product = price == null ? priceId : Objects.requireNonNullElse(price.productId(), priceId);
    var s = latest(user);
    if (s != null && active(s)) {
      subscriptions.put(
          s.id(),
          new Subscription(
              s.id(),
              s.itemId(),
              s.customerId(),
              s.userId(),
              priceId,
              product,
              quantity,
              s.status(),
              s.currentPeriodStart(),
              s.currentPeriodEnd(),
              s.cancelAtPeriodEnd(),
              s.canceledAt(),
              s.createdAt()));
      return new Billing.Update(
          null, true, Map.of("expiresAt", expires(s), "autoRenews", !s.cancelAtPeriodEnd()));
    }
    if (s != null && !Set.of("canceled", "incomplete_expired").contains(s.status()))
      return new Billing.Update(null, false, null);
    for (var old : sessions.values())
      if (old.status().equals("open")
          && old.userId().equals(user)
          && old.priceId().equals(priceId)
          && old.quantity() == quantity
          && clock.millis() - old.createdAt() < 300000)
        return new Billing.Update(old.url(), false, null);
    var id = next("cs");
    var redirects = payments.resolveCheckoutRedirectUrls(provider, "{CHECKOUT_SESSION_ID}");
    var success = redirects.successUrl().replace("{CHECKOUT_SESSION_ID}", id);
    var customer = findCustomer(user).orElseGet(() -> customer(user));
    sessions.put(
        id,
        new Session(
            id,
            user,
            customer.id(),
            priceId,
            product,
            quantity,
            "open",
            success,
            success,
            redirects.cancelUrl(),
            clock.millis(),
            null));
    if (auto) completeCheckout(id, false);
    return new Billing.Update(success, false, null);
  }

  public synchronized Session completeCheckout(String id, boolean declined) {
    var s = sessions.get(id);
    if (s == null)
      throw new CaptureError("notFound", "No captured checkout session with id \"" + id + "\".");
    if (!s.status().equals("open"))
      throw new CaptureError(
          "invalidState", "Checkout session \"" + id + "\" is already " + s.status() + ".");
    String subId = null;
    if (!declined) {
      long start = now();
      subId = next("sub");
      subscriptions.put(
          subId,
          new Subscription(
              subId,
              next("si"),
              s.customerId(),
              s.userId(),
              s.priceId(),
              s.productId(),
              s.quantity(),
              "active",
              start,
              end(start, s.priceId()),
              false,
              null,
              clock.millis()));
    }
    var result =
        new Session(
            s.id(),
            s.userId(),
            s.customerId(),
            s.priceId(),
            s.productId(),
            s.quantity(),
            declined ? "expired" : "complete",
            s.url(),
            s.successUrl(),
            s.cancelUrl(),
            s.createdAt(),
            subId);
    sessions.put(id, result);
    return result;
  }

  public synchronized Verified verifySubscription(String id) {
    boolean via = id.startsWith("cs_");
    if (via && !sessions.containsKey(id)) return null;
    var s = settle(subscriptions.get(via ? sessions.get(id).subscriptionId() : id));
    if (s == null || !active(s) || s.currentPeriodEnd() * 1000 <= clock.millis()) return null;
    return new Verified(
        s.productId(),
        s.priceId(),
        s.id(),
        expires(s),
        !s.cancelAtPeriodEnd(),
        Map.of("customerId", s.customerId(), "subscriptionId", s.id(), "viaCheckoutSession", via));
  }

  public synchronized boolean cancelSubscription(String user) {
    var sub = latest(user);
    if (sub == null || Set.of("canceled", "incomplete_expired").contains(sub.status()))
      return false;
    replace(
        sub,
        sub.status(),
        sub.currentPeriodStart(),
        sub.currentPeriodEnd(),
        true,
        sub.canceledAt());
    return true;
  }

  public synchronized String createPortalSession(String user, String returnUrl) {
    var customer = findCustomer(user).orElse(null);
    if (customer == null) return null;
    var url = returnUrl == null ? payments.resolveBillingPortalReturnUrl(null) : returnUrl;
    portals.add(new Portal(next("bps"), user, customer.id(), url, clock.millis()));
    return url;
  }

  public synchronized Subscription renewSubscription(String id) {
    return advance(id, false);
  }

  public synchronized Subscription failRenewal(String id) {
    return advance(id, true);
  }

  private Subscription advance(String id, boolean fail) {
    var sub = require(id);
    if (fail && !active(sub))
      throw new CaptureError(
          "invalidState",
          "Subscription \""
              + id
              + "\" is "
              + sub.status()
              + "; only an active subscription can fail a renewal.");
    if (!fail && Set.of("canceled", "incomplete_expired").contains(sub.status()))
      throw new CaptureError(
          "invalidState", "Subscription \"" + id + "\" is " + sub.status() + " and cannot renew.");
    return replace(
        sub,
        fail ? "past_due" : "active",
        sub.currentPeriodEnd(),
        end(sub.currentPeriodEnd(), sub.priceId()),
        sub.cancelAtPeriodEnd(),
        sub.canceledAt());
  }

  public synchronized Refund refund(String id, Long amount, String reason, boolean cancel) {
    var sub = require(id);
    var price = catalog.get(sub.priceId());
    if (amount == null && price != null && price.unitAmount() != null)
      amount = price.unitAmount() * sub.quantity();
    var refund =
        new Refund(
            next("re"),
            id,
            amount,
            price == null ? "usd" : Objects.requireNonNullElse(price.currency(), "usd"),
            reason,
            cancel,
            clock.millis());
    if (cancel && !sub.status().equals("canceled"))
      replace(sub, "canceled", sub.currentPeriodStart(), sub.currentPeriodEnd(), false, now());
    refunds.add(refund);
    return refund;
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record SetupIntent(
      String id,
      String clientSecret,
      String customerId,
      String status,
      Map<String, String> metadata,
      long createdAt,
      String paymentMethodId) {}

  public record Method(
      String id,
      String customerId,
      String brand,
      String last4,
      int expMonth,
      int expYear,
      long createdAt) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record MethodView(
      String id, String customerId, String brand, String last4, int expMonth, int expYear) {}

  public record Card(String brand, String last4, Integer expMonth, Integer expYear) {}

  public record Setup(String id, String clientSecret, String customerId) {}

  private final Map<String, SetupIntent> intents = new LinkedHashMap<>();
  private final Map<String, Method> methods = new LinkedHashMap<>();

  private Optional<Customer> findCustomer(String user) {
    return customers.values().stream().filter(c -> Objects.equals(c.userId(), user)).findFirst();
  }

  private Customer customer(String user) {
    var c = new Customer(next("cus"), user, clock.millis());
    customers.put(c.id(), c);
    return c;
  }

  public synchronized Setup createSetupIntent(String customerId, Map<String, String> metadata) {
    var fields = metadata == null ? Map.<String, String>of() : Map.copyOf(metadata);
    if (customerId == null || customerId.isEmpty())
      customerId = customer(fields.get("userId")).id();
    else if (!customers.containsKey(customerId))
      throw new CaptureError("notFound", "No captured customer with id \"" + customerId + "\".");
    String id = next("seti"), secret = id + "_secret_capture";
    intents.put(
        id,
        new SetupIntent(
            id, secret, customerId, "requires_payment_method", fields, clock.millis(), null));
    return new Setup(id, secret, customerId);
  }

  public synchronized Method confirmSetupIntent(String id, Card card) {
    var intent = intents.get(id);
    if (intent == null)
      throw new CaptureError("notFound", "No captured SetupIntent with id \"" + id + "\".");
    if (!intent.status().equals("requires_payment_method"))
      throw new CaptureError(
          "invalidState", "SetupIntent \"" + id + "\" is already " + intent.status() + ".");
    if (card == null) card = new Card(null, null, null, null);
    var pm =
        new Method(
            next("pm"),
            intent.customerId(),
            Objects.requireNonNullElse(card.brand(), "visa"),
            Objects.requireNonNullElse(card.last4(), "4242"),
            Objects.requireNonNullElse(card.expMonth(), 12),
            Objects.requireNonNullElse(
                card.expYear(), LocalDate.now(clock.withZone(ZoneOffset.UTC)).getYear() + 3),
            clock.millis());
    methods.put(pm.id(), pm);
    intents.put(
        id,
        new SetupIntent(
            id,
            intent.clientSecret(),
            intent.customerId(),
            "succeeded",
            intent.metadata(),
            intent.createdAt(),
            pm.id()));
    return pm;
  }

  public synchronized MethodView getPaymentMethod(String id) {
    var pm = methods.get(id);
    return pm == null
        ? null
        : new MethodView(id, pm.customerId(), pm.brand(), pm.last4(), pm.expMonth(), pm.expYear());
  }

  public synchronized boolean detachPaymentMethod(String id) {
    var pm = methods.get(id);
    if (pm == null || pm.customerId() == null) return false;
    methods.put(
        id,
        new Method(id, null, pm.brand(), pm.last4(), pm.expMonth(), pm.expYear(), pm.createdAt()));
    return true;
  }

  public synchronized SignedWebhookRequest buildWebhookRequest(
      String type, String subscriptionId, String checkoutSessionId, Map<String, Object> object)
      throws java.io.IOException {
    var mapper = new com.fasterxml.jackson.databind.ObjectMapper();
    Map<String, Object> obj;
    if (object != null) obj = new LinkedHashMap<>(object);
    else if (subscriptionId != null && subscriptions.containsKey(subscriptionId))
      obj =
          mapper.convertValue(
              subscriptions.get(subscriptionId),
              new com.fasterxml.jackson.core.type.TypeReference<>() {});
    else if (checkoutSessionId != null && sessions.containsKey(checkoutSessionId))
      obj =
          mapper.convertValue(
              sessions.get(checkoutSessionId),
              new com.fasterxml.jackson.core.type.TypeReference<>() {});
    else obj = Map.of();
    String id = next("evt");
    long created = now();
    var data = Map.<String, Object>of("object", obj);
    var body = new LinkedHashMap<String, Object>();
    body.put("id", id);
    body.put("type", type);
    body.put("created", created);
    body.put("data", data);
    String rawBody = mapper.writeValueAsString(body);
    String sig = PaymentEvents.signCaptureWebhookPayload(rawBody, webhookSecret, created);
    var event = new WebhookEventRecord(id, type, created, data);
    webhookEvents.add(event);
    operations.add(
        new OperationRecord("buildWebhookRequest", Map.of("id", id, "type", type), clock.millis()));
    return new SignedWebhookRequest(
        rawBody, body, Map.of(PaymentEvents.CAPTURE_SIGNATURE_HEADER, sig), event);
  }

  public synchronized Optional<PaymentEvents.Event> handleWebhookEvent(
      String rawBody, String signature, boolean production) {
    if (production && "whsec_capture_dev_secret".equals(webhookSecret))
      throw new CaptureError(
          "unsupported", "Capture webhook default secret cannot be used in production.");
    var outcome =
        PaymentEvents.handleWebhookEvent(
            rawBody, signature, webhookSecret, clock, webhookToleranceSeconds);
    boolean ok = outcome.isPresent();
    webhookDeliveries.add(
        new WebhookDeliveryRecord(
            next("whd"),
            null,
            ok ? outcome.get().type() : null,
            ok,
            ok ? null : "Invalid signature or payload",
            clock.millis()));
    return outcome;
  }

  public Object verifyReceipt(Object receipt) {
    throw new CaptureError(
        "unsupported", "verifyReceipt is not supported by the capture payments provider.");
  }

  public Object verifyPurchase(Object purchase) {
    throw new CaptureError(
        "unsupported", "verifyPurchase is not supported by the capture payments provider.");
  }

  public Object parseNotification(Object payload) {
    throw new CaptureError(
        "unsupported", "parseNotification is not supported by the capture payments provider.");
  }
}
