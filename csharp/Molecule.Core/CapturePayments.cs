using Microsoft.AspNetCore.Http;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Core;

public sealed record CapturePrice(string? ProductId = null, string Interval = "month", long? UnitAmount = null, string Currency = "usd");
public sealed record CapturedCustomer(string Id, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? UserId, long CreatedAt);
public sealed record CapturedSession(string Id, string UserId, string CustomerId, string PriceId, string ProductId, int Quantity, string Status, string Url, string SuccessUrl, string CancelUrl, long CreatedAt, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SubscriptionId = null);
public sealed record CapturedSubscription(string Id, string ItemId, string CustomerId, string UserId, string PriceId, string ProductId, int Quantity, string Status, long CurrentPeriodStart, long CurrentPeriodEnd, bool CancelAtPeriodEnd, [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] long? CanceledAt, long CreatedAt);
public sealed record CapturedSetupIntent(string Id, string ClientSecret, string CustomerId, string Status, IReadOnlyDictionary<string, string> Metadata, long CreatedAt, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? PaymentMethodId = null);
public sealed record CapturedPaymentMethod(string Id, [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] string? CustomerId, string Brand, string Last4, int ExpMonth, int ExpYear, long CreatedAt);
public sealed record CapturedRefund(string Id, string SubscriptionId, [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] long? Amount, string Currency, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Reason, bool CanceledSubscription, long CreatedAt);
public sealed record CapturedPortalSession(string Id, string UserId, string CustomerId, string Url, long CreatedAt);
public sealed record CapturedWebhookEvent(string Id, string Type, string RawBody, string Signature, long CreatedAt);
public sealed record CapturedWebhookDelivery(bool Verified, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Type, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? EventId, [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] PaymentWebhook? Result, long ReceivedAt);
public sealed record CapturedOperation(string Method, JsonNode? Args, string Outcome, long At);
public sealed record CapturedPayments(
  CapturedCustomer[] Customers,
  CapturedSession[] CheckoutSessions,
  CapturedSubscription[] Subscriptions,
  CapturedSetupIntent[] SetupIntents,
  CapturedPaymentMethod[] PaymentMethods,
  CapturedRefund[] Refunds,
  CapturedPortalSession[] PortalSessions,
  CapturedWebhookEvent[] WebhookEvents,
  CapturedWebhookDelivery[] WebhookDeliveries,
  CapturedOperation[] Operations);
public sealed record BuildWebhookRequestInput(
  string Type,
  string? SubscriptionId = null,
  string? CheckoutSessionId = null,
  JsonObject? Object = null,
  long? SignedAt = null,
  string? Secret = null);
public sealed record CaptureWebhookRequest(
  string RawBody,
  string Body,
  IReadOnlyDictionary<string, string> Headers,
  JsonObject Event);

public sealed class PaymentsCaptureLedger
{
  internal readonly object Gate = new();
  private readonly Dictionary<string, int> counters = [];
  internal readonly List<CapturedCustomer> CustomerList = [];
  internal readonly List<CapturedSession> SessionList = [];
  internal readonly List<CapturedSubscription> SubscriptionList = [];
  internal readonly List<CapturedSetupIntent> SetupIntentList = [];
  internal readonly List<CapturedPaymentMethod> PaymentMethodList = [];
  internal readonly List<CapturedRefund> RefundList = [];
  internal readonly List<CapturedPortalSession> PortalSessionList = [];
  internal readonly List<CapturedWebhookEvent> WebhookEventList = [];
  internal readonly List<CapturedWebhookDelivery> WebhookDeliveryList = [];
  internal readonly List<CapturedOperation> OperationList = [];

  public CapturedCustomer[] Customers { get { lock (Gate) return [.. CustomerList]; } }
  public CapturedSession[] CheckoutSessions { get { lock (Gate) return [.. SessionList]; } }
  public CapturedSubscription[] Subscriptions { get { lock (Gate) return [.. SubscriptionList]; } }
  public CapturedSetupIntent[] SetupIntents { get { lock (Gate) return [.. SetupIntentList.Select(CloneSetupIntent)]; } }
  public CapturedPaymentMethod[] PaymentMethods { get { lock (Gate) return [.. PaymentMethodList]; } }
  public CapturedRefund[] Refunds { get { lock (Gate) return [.. RefundList]; } }
  public CapturedPortalSession[] PortalSessions { get { lock (Gate) return [.. PortalSessionList]; } }
  public CapturedWebhookEvent[] WebhookEvents { get { lock (Gate) return [.. WebhookEventList]; } }
  public CapturedWebhookDelivery[] WebhookDeliveries { get { lock (Gate) return [.. WebhookDeliveryList]; } }
  public CapturedOperation[] Operations { get { lock (Gate) return [.. OperationList.Select(CloneOperation)]; } }

  public string NextId(string prefix)
  {
    lock (Gate)
    {
      var next = counters.GetValueOrDefault(prefix) + 1;
      counters[prefix] = next;
      return $"{prefix}_capture_{next:D6}";
    }
  }

  public CapturedPayments Snapshot()
  {
    lock (Gate)
    {
      return new(
        [.. CustomerList],
        [.. SessionList],
        [.. SubscriptionList],
        [.. SetupIntentList.Select(CloneSetupIntent)],
        [.. PaymentMethodList],
        [.. RefundList],
        [.. PortalSessionList],
        [.. WebhookEventList],
        [.. WebhookDeliveryList],
        [.. OperationList.Select(CloneOperation)]);
    }
  }

  public void Clear()
  {
    lock (Gate)
    {
      CustomerList.Clear();
      SessionList.Clear();
      SubscriptionList.Clear();
      SetupIntentList.Clear();
      PaymentMethodList.Clear();
      RefundList.Clear();
      PortalSessionList.Clear();
      WebhookEventList.Clear();
      WebhookDeliveryList.Clear();
      OperationList.Clear();
      counters.Clear();
    }
  }

  private static CapturedSetupIntent CloneSetupIntent(CapturedSetupIntent intent) =>
    intent with { Metadata = new Dictionary<string, string>(intent.Metadata) };

  private static CapturedOperation CloneOperation(CapturedOperation operation) =>
    operation with { Args = operation.Args?.DeepClone() };
}

/// <summary>In-process hosted checkout simulator for isolated tests and development.</summary>
public sealed class CapturePayments : ISubscriptionPayments, IBillingPortal, IPaymentMethods, IReceiptPayments, IPaymentNotifications, IWebhookPayments
{
  private static readonly JsonSerializerOptions CompactJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

  private readonly Payments payments;
  private readonly TimeProvider clock;
  private readonly IReadOnlyDictionary<string, CapturePrice>? catalog;
  private readonly bool autoComplete;
  private readonly bool strictCatalog;
  private readonly string providerName;
  private readonly string? configuredWebhookSecret;
  private readonly int webhookToleranceSeconds;
  private readonly Func<string, string?>? environment;

  public CapturePayments(
    Payments payments,
    TimeProvider clock,
    IReadOnlyDictionary<string, CapturePrice>? catalog = null,
    bool autoComplete = true,
    bool strictCatalog = false,
    string providerName = "stripe",
    PaymentsCaptureLedger? ledger = null,
    string? webhookSecret = null,
    int webhookToleranceSeconds = CaptureWebhook.DefaultToleranceSeconds,
    Func<string, string?>? environment = null)
  {
    this.payments = payments;
    this.clock = clock;
    this.catalog = catalog;
    this.autoComplete = autoComplete;
    this.strictCatalog = strictCatalog;
    this.providerName = providerName;
    Ledger = ledger ?? new PaymentsCaptureLedger();
    configuredWebhookSecret = webhookSecret;
    this.webhookToleranceSeconds = webhookToleranceSeconds;
    this.environment = environment;
  }

  public string ProviderName => providerName;
  public string VerifyFlow => "subscription";
  public string NotificationFlow => "webhook";
  public bool IsCapture => true;
  public PaymentsCaptureLedger Ledger { get; }
  public string WebhookSecret => ResolveWebhookSecret();

  private long Now => clock.GetUtcNow().ToUnixTimeMilliseconds();
  private long Seconds => clock.GetUtcNow().ToUnixTimeSeconds();
  private CapturePrice? Price(string id) => catalog?.GetValueOrDefault(id);
  private static string Expiry(CapturedSubscription sub) => DateTimeOffset.FromUnixTimeSeconds(sub.CurrentPeriodEnd).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
  private static PaymentException Missing(string kind, string id) => new("payments.capture.notFound", $"No captured {kind} with id \"{id}\".", 404);
  private static PaymentException Invalid(string message) => new("payments.capture.invalidState", message, 409);
  private static PaymentException Unsupported(string method, string why) => new("payments.capture.unsupported", $"{method} is not simulated by @molecule/api-payments-capture: {why}", 501);

  public static bool IsPaymentsCaptureError(object? error, string? errorKey = null) =>
    error is PaymentException pe
    && pe.ErrorKey is "payments.capture.unsupported" or "payments.capture.notFound" or "payments.capture.invalidState"
    && (errorKey == null || pe.ErrorKey == errorKey);

  private string? ReadEnv(string name)
  {
    var value = environment != null ? environment(name) : Environment.GetEnvironmentVariable(name);
    return string.IsNullOrEmpty(value) ? null : value;
  }

  private bool IsProduction() => ReadEnv("NODE_ENV") == "production";

  private string ResolveWebhookSecret() =>
    configuredWebhookSecret ?? ReadEnv("PAYMENTS_CAPTURE_WEBHOOK_SECRET") ?? CaptureWebhook.DefaultSecret;

  private void Log(string method, JsonNode? args, string outcome) =>
    Ledger.OperationList.Add(new(method, args?.DeepClone(), outcome, Now));

  private long End(long start, string price)
  {
    var d = DateTimeOffset.FromUnixTimeSeconds(start);
    var next = Price(price)?.Interval switch
    {
      "day" => d.AddDays(1),
      "week" => d.AddDays(7),
      "year" => d.AddDays(1 - d.Day).AddYears(1).AddDays(d.Day - 1),
      _ => d.AddDays(1 - d.Day).AddMonths(1).AddDays(d.Day - 1)
    };
    return next.ToUnixTimeSeconds();
  }

  private CapturedSubscription Settle(CapturedSubscription sub)
  {
    if (sub.CancelAtPeriodEnd && sub.Status != "canceled" && Seconds >= sub.CurrentPeriodEnd)
    {
      var updated = sub with { Status = "canceled", CanceledAt = sub.CurrentPeriodEnd };
      var index = Ledger.SubscriptionList.FindIndex(s => s.Id == sub.Id);
      if (index >= 0) Ledger.SubscriptionList[index] = updated;
      return updated;
    }
    return sub;
  }

  private CapturedSubscription? FindSubscription(string id) =>
    Ledger.SubscriptionList.Find(s => s.Id == id);

  private CapturedSession? FindSession(string id) =>
    Ledger.SessionList.Find(s => s.Id == id);

  private CapturedSubscription? Latest(string userId)
  {
    for (int i = Ledger.SubscriptionList.Count - 1; i >= 0; i--)
      if (Ledger.SubscriptionList[i].UserId == userId) return Settle(Ledger.SubscriptionList[i]);
    return null;
  }

  private CapturedSubscription Require(string id) =>
    FindSubscription(id) is { } sub ? Settle(sub) : throw Missing("subscription", id);

  private string? CustomerFor(string userId, bool create)
  {
    var existing = Ledger.CustomerList.Find(c => c.UserId == userId);
    if (existing != null || !create) return existing?.Id;
    var id = Ledger.NextId("cus");
    Ledger.CustomerList.Add(new(id, userId, Now));
    return id;
  }

  private JsonObject SubscriptionObject(CapturedSubscription sub)
  {
    var price = Price(sub.PriceId);
    return new JsonObject
    {
      ["id"] = sub.Id,
      ["object"] = "subscription",
      ["customer"] = sub.CustomerId,
      ["status"] = sub.Status,
      ["cancel_at_period_end"] = sub.CancelAtPeriodEnd,
      ["canceled_at"] = sub.CanceledAt,
      ["current_period_start"] = sub.CurrentPeriodStart,
      ["current_period_end"] = sub.CurrentPeriodEnd,
      ["start_date"] = sub.CreatedAt / 1000,
      ["livemode"] = false,
      ["metadata"] = new JsonObject { ["userId"] = sub.UserId },
      ["items"] = new JsonObject
      {
        ["object"] = "list",
        ["data"] = new JsonArray(new JsonObject
        {
          ["id"] = sub.ItemId,
          ["object"] = "subscription_item",
          ["quantity"] = sub.Quantity,
          ["current_period_start"] = sub.CurrentPeriodStart,
          ["current_period_end"] = sub.CurrentPeriodEnd,
          ["price"] = new JsonObject
          {
            ["id"] = sub.PriceId,
            ["object"] = "price",
            ["product"] = sub.ProductId,
            ["unit_amount"] = price?.UnitAmount,
            ["currency"] = price?.Currency ?? "usd",
            ["recurring"] = new JsonObject { ["interval"] = price?.Interval ?? "month" },
          },
        }),
      },
    };
  }

  private static JsonObject SessionObject(CapturedSession session) => new()
  {
    ["id"] = session.Id,
    ["object"] = "checkout.session",
    ["mode"] = "subscription",
    ["status"] = session.Status,
    ["payment_status"] = session.Status == "complete" ? "paid" : "unpaid",
    ["customer"] = session.CustomerId,
    ["subscription"] = session.SubscriptionId,
    ["client_reference_id"] = session.UserId,
    ["metadata"] = new JsonObject { ["userId"] = session.UserId },
    ["url"] = session.Url,
    ["success_url"] = session.SuccessUrl,
    ["cancel_url"] = session.CancelUrl,
    ["created"] = session.CreatedAt / 1000,
    ["livemode"] = false,
  };

  public CapturedPayments GetCaptured() => Ledger.Snapshot();
  public void Clear() => Ledger.Clear();
  public CapturedSession[] Sessions() => Ledger.CheckoutSessions;
  public CapturedSubscription[] Subscriptions() => Ledger.Subscriptions;

  public CapturedSession CompleteCheckout(string id, bool declined = false)
  {
    lock (Ledger.Gate)
    {
      var index = Ledger.SessionList.FindIndex(s => s.Id == id);
      if (index < 0) throw Missing("checkout session", id);
      var session = Ledger.SessionList[index];
      if (session.Status != "open") throw Invalid($"Checkout session \"{id}\" is already {session.Status}.");
      if (declined) return Ledger.SessionList[index] = session with { Status = "expired" };
      var start = Seconds;
      var subId = Ledger.NextId("sub");
      var sub = new CapturedSubscription(subId, Ledger.NextId("si"), session.CustomerId, session.UserId, session.PriceId, session.ProductId, session.Quantity, "active", start, End(start, session.PriceId), false, null, Now);
      Ledger.SubscriptionList.Add(sub);
      return Ledger.SessionList[index] = session with { Status = "complete", SubscriptionId = subId };
    }
  }

  public Task<SubscriptionUpdateResult> UpdateSubscription(string userId, string newProductId, string? previousProductId = null, int quantity = 1)
  {
    lock (Ledger.Gate)
    {
      var args = new JsonObject { ["userId"] = userId, ["newProductId"] = newProductId, ["quantity"] = quantity };
      if (previousProductId != null) args["previousProductId"] = previousProductId;
      quantity = Math.Max(1, quantity);
      var price = Price(newProductId);
      if (string.IsNullOrEmpty(newProductId) || strictCatalog && price == null)
      {
        Log("updateSubscription", args, "error");
        return Task.FromResult(new SubscriptionUpdateResult(false));
      }
      var product = price?.ProductId ?? newProductId;
      if (Latest(userId) is { } current && current.Status is not ("canceled" or "incomplete_expired"))
      {
        if (!Payments.IsActiveStatus(current.Status))
        {
          Log("updateSubscription", args, "error");
          return Task.FromResult(new SubscriptionUpdateResult(false));
        }
        var index = Ledger.SubscriptionList.FindIndex(s => s.Id == current.Id);
        Ledger.SubscriptionList[index] = current with { PriceId = newProductId, ProductId = product, Quantity = quantity };
        Log("updateSubscription", args, "ok");
        return Task.FromResult(new SubscriptionUpdateResult(true, Subscription: new(Expiry(current), !current.CancelAtPeriodEnd)));
      }
      var reuse = Ledger.SessionList.FirstOrDefault(s => s.UserId == userId && s.Status == "open" && s.PriceId == newProductId && s.Quantity == quantity && Now - s.CreatedAt < 300000);
      if (reuse != null)
      {
        Log("updateSubscription", args, "ok");
        return Task.FromResult(new SubscriptionUpdateResult(false, reuse.Url));
      }
      var id = Ledger.NextId("cs");
      var urls = payments.ResolveCheckoutRedirectUrls(providerName, id);
      var customer = CustomerFor(userId, true)!;
      Ledger.SessionList.Add(new(id, userId, customer, newProductId, product, quantity, "open", urls.SuccessUrl, urls.SuccessUrl, urls.CancelUrl, Now));
      if (autoComplete) CompleteCheckout(id);
      Log("updateSubscription", args, "ok");
      return Task.FromResult(new SubscriptionUpdateResult(false, urls.SuccessUrl));
    }
  }

  public Task<VerifiedSubscription?> VerifySubscription(string subscriptionId)
  {
    lock (Ledger.Gate)
    {
      var args = new JsonObject { ["subscriptionId"] = subscriptionId };
      var viaCheckoutSession = subscriptionId.StartsWith("cs_", StringComparison.Ordinal);
      var id = viaCheckoutSession ? FindSession(subscriptionId)?.SubscriptionId : subscriptionId;
      if (id == null || FindSubscription(id) is not { } found)
      {
        Log("verifySubscription", args, "null");
        return Task.FromResult<VerifiedSubscription?>(null);
      }
      var sub = Settle(found);
      if (!Payments.IsActiveStatus(sub.Status) || sub.CurrentPeriodEnd * 1000 <= Now)
      {
        Log("verifySubscription", args, "null");
        return Task.FromResult<VerifiedSubscription?>(null);
      }
      Log("verifySubscription", args, "ok");
      return Task.FromResult<VerifiedSubscription?>(new(sub.ProductId, sub.PriceId, id, Expiry(sub), !sub.CancelAtPeriodEnd, new { customerId = sub.CustomerId, subscriptionId = id, viaCheckoutSession }));
    }
  }

  public Task<VerifiedSubscription?> VerifyReceipt(string receipt, string productId)
  {
    lock (Ledger.Gate)
    {
      Log("verifyReceipt", new JsonObject { ["productId"] = productId }, "refused");
      return Task.FromException<VerifiedSubscription?>(Unsupported("verifyReceipt", "App Store receipts are signed by Apple and cannot be verified offline. This provider simulates a hosted-checkout vendor (verifyFlow \"subscription\")."));
    }
  }

  public Task<VerifiedSubscription?> VerifyPurchase(string receipt, string productId)
  {
    lock (Ledger.Gate)
    {
      Log("verifyPurchase", new JsonObject { ["productId"] = productId }, "refused");
      return Task.FromException<VerifiedSubscription?>(Unsupported("verifyPurchase", "Google Play purchase tokens are issued by Google and cannot be verified offline. This provider simulates a hosted-checkout vendor (verifyFlow \"subscription\")."));
    }
  }

  public Task<PaymentWebhook?> ParseNotification(JsonElement body)
  {
    lock (Ledger.Gate)
    {
      var bodyType = body.ValueKind switch
      {
        JsonValueKind.String => "string",
        JsonValueKind.Number => "number",
        JsonValueKind.True or JsonValueKind.False => "boolean",
        JsonValueKind.Undefined => "undefined",
        _ => "object"
      };
      Log("parseNotification", new JsonObject { ["bodyType"] = bodyType }, "refused");
      return Task.FromException<PaymentWebhook?>(Unsupported("parseNotification", "server-to-server store notifications come from Apple/Google. This provider delivers signed webhooks instead (notificationFlow \"webhook\") — use handleWebhookEvent."));
    }
  }

  public Task<PaymentWebhook?> HandleWebhookEvent(CaptureWebhookRequest request) =>
    HandleWebhookEvent(request.RawBody, request.Headers);

  public async Task<PaymentWebhook?> HandleWebhookEvent(HttpRequest request)
  {
    string rawBody;
    if (BodyParser.RawBody(request.HttpContext) is { } cached)
    {
      rawBody = cached;
    }
    else
    {
      using var reader = new StreamReader(request.Body, Encoding.UTF8, false, 4096, true);
      rawBody = await reader.ReadToEndAsync(request.HttpContext.RequestAborted);
    }
    var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (var pair in request.Headers)
      if (pair.Value.FirstOrDefault() is { } val) headers[pair.Key] = val;
    return await HandleWebhookEvent(rawBody, headers);
  }

  public Task<PaymentWebhook?> HandleWebhookEvent(string? rawBody, IReadOnlyDictionary<string, string>? headers)
  {
    lock (Ledger.Gate)
    {
      string? signature = null;
      if (headers != null)
      {
        foreach (var pair in headers)
        {
          if (string.Equals(pair.Key, CaptureWebhook.Header, StringComparison.OrdinalIgnoreCase))
          {
            signature = pair.Value;
            break;
          }
        }
      }

      Task<PaymentWebhook?> Reject(string? type = null, string? eventId = null)
      {
        Ledger.WebhookDeliveryList.Add(new(false, type, eventId, null, Now));
        Log("handleWebhookEvent", new JsonObject { ["signed"] = !string.IsNullOrEmpty(signature) }, "null");
        return Task.FromResult<PaymentWebhook?>(null);
      }

      if (string.IsNullOrEmpty(rawBody) || string.IsNullOrEmpty(signature)) return Reject();

      var secret = ResolveWebhookSecret();
      if (IsProduction() && secret == CaptureWebhook.DefaultSecret)
      {
        return Task.FromException<PaymentWebhook?>(new InvalidOperationException(
          "The payments stand-in provider has no webhook secret of its own, and its development " +
          "secret is not accepted in production. Set PAYMENTS_CAPTURE_WEBHOOK_SECRET, or the " +
          "provider's webhookSecret option, before serving webhook requests."));
      }

      if (!CaptureWebhook.Verify(rawBody, signature, secret, Seconds, webhookToleranceSeconds))
        return Reject();

      JsonObject? ev;
      try { ev = JsonNode.Parse(rawBody) as JsonObject; }
      catch (JsonException) { return Reject(); }
      if (ev == null) return Reject();

      var eventId = ev["id"]?.GetValueKind() == JsonValueKind.String ? ev["id"]!.ToString() : null;
      if (ev["type"]?.GetValueKind() != JsonValueKind.String) return Reject(null, eventId);

      var eventType = ev["type"]!.ToString();
      var result = CaptureWebhook.Parse(eventType, (ev["data"] as JsonObject)?["object"] as JsonObject);
      Ledger.WebhookDeliveryList.Add(new(true, eventType, eventId, result, Now));
      Log("handleWebhookEvent", new JsonObject { ["type"] = eventType }, "ok");
      return Task.FromResult<PaymentWebhook?>(result);
    }
  }

  public Task<bool> CancelSubscription(string userId)
  {
    lock (Ledger.Gate)
    {
      var args = new JsonObject { ["userId"] = userId };
      var sub = Latest(userId);
      if (sub == null || sub.Status is "canceled" or "incomplete_expired")
      {
        Log("cancelSubscription", args, "error");
        return Task.FromResult(false);
      }
      var index = Ledger.SubscriptionList.FindIndex(s => s.Id == sub.Id);
      Ledger.SubscriptionList[index] = sub with { CancelAtPeriodEnd = true };
      Log("cancelSubscription", args, "ok");
      return Task.FromResult(true);
    }
  }

  public Task<PortalSession?> CreatePortalSession(string userId, string? returnUrl = null)
  {
    lock (Ledger.Gate)
    {
      var args = new JsonObject { ["userId"] = userId };
      if (returnUrl != null) args["returnUrl"] = returnUrl;
      var customerId = CustomerFor(userId, false);
      if (customerId == null)
      {
        Log("createPortalSession", args, "null");
        return Task.FromResult<PortalSession?>(null);
      }
      var url = returnUrl ?? payments.ResolveBillingPortalReturnUrl();
      var id = Ledger.NextId("bps");
      Ledger.PortalSessionList.Add(new(id, userId, customerId, url, Now));
      Log("createPortalSession", args, "ok");
      return Task.FromResult<PortalSession?>(new(id, url));
    }
  }

  public CapturedSubscription RenewSubscription(string id, bool failed = false)
  {
    lock (Ledger.Gate)
    {
      var sub = Require(id);
      if (failed && !Payments.IsActiveStatus(sub.Status))
        throw Invalid($"Subscription \"{id}\" is {sub.Status}; only an active subscription can fail a renewal.");
      if (sub.Status is "canceled" or "incomplete_expired")
        throw Invalid($"Subscription \"{id}\" is {sub.Status} and cannot renew.");
      var updated = sub with
      {
        CurrentPeriodStart = sub.CurrentPeriodEnd,
        CurrentPeriodEnd = End(sub.CurrentPeriodEnd, sub.PriceId),
        Status = failed ? "past_due" : "active",
      };
      var index = Ledger.SubscriptionList.FindIndex(s => s.Id == id);
      return Ledger.SubscriptionList[index] = updated;
    }
  }

  public CapturedSubscription FailRenewal(string id) => RenewSubscription(id, failed: true);

  public CapturedRefund Refund(string id, long? amount = null, string? reason = null, bool cancel = true)
  {
    lock (Ledger.Gate)
    {
      var sub = Require(id);
      var price = Price(sub.PriceId);
      var record = new CapturedRefund(
        Ledger.NextId("re"),
        sub.Id,
        amount ?? (price?.UnitAmount is { } unit ? unit * sub.Quantity : null),
        price?.Currency ?? "usd",
        reason,
        cancel,
        Now);
      if (cancel && sub.Status != "canceled")
      {
        var index = Ledger.SubscriptionList.FindIndex(s => s.Id == id);
        Ledger.SubscriptionList[index] = sub with { Status = "canceled", CanceledAt = Seconds, CancelAtPeriodEnd = false };
      }
      Ledger.RefundList.Add(record);
      return record;
    }
  }

  public Task<SetupIntentResult> CreateSetupIntent(string? customerId = null, IReadOnlyDictionary<string, string>? metadata = null, string? idempotencyKey = null)
  {
    lock (Ledger.Gate)
    {
      var args = new JsonObject();
      if (customerId != null) args["customerId"] = customerId;
      if (metadata != null)
      {
        var metaNode = new JsonObject();
        foreach (var pair in metadata) metaNode[pair.Key] = pair.Value;
        args["metadata"] = metaNode;
      }
      if (idempotencyKey != null) args["idempotencyKey"] = idempotencyKey;

      if (!string.IsNullOrEmpty(customerId))
      {
        if (!Ledger.CustomerList.Any(c => c.Id == customerId))
        {
          Log("createSetupIntent", args, "error");
          return Task.FromException<SetupIntentResult>(Missing("customer", customerId));
        }
      }
      else
      {
        customerId = Ledger.NextId("cus");
        Ledger.CustomerList.Add(new(customerId, metadata?.GetValueOrDefault("userId"), Now));
      }
      var id = Ledger.NextId("seti");
      var clientSecret = id + "_secret_capture";
      Ledger.SetupIntentList.Add(new(
        id,
        clientSecret,
        customerId,
        "requires_payment_method",
        metadata == null ? new Dictionary<string, string>() : new Dictionary<string, string>(metadata),
        Now));
      Log("createSetupIntent", args, "ok");
      return Task.FromResult(new SetupIntentResult(id, clientSecret, customerId));
    }
  }

  public CapturedPaymentMethod ConfirmSetupIntent(string id, string brand = "visa", string last4 = "4242", int expMonth = 12, int? expYear = null)
  {
    lock (Ledger.Gate)
    {
      var index = Ledger.SetupIntentList.FindIndex(s => s.Id == id);
      if (index < 0) throw Missing("SetupIntent", id);
      var intent = Ledger.SetupIntentList[index];
      if (intent.Status != "requires_payment_method")
        throw Invalid($"SetupIntent \"{id}\" is already {intent.Status}.");
      var method = new CapturedPaymentMethod(Ledger.NextId("pm"), intent.CustomerId, brand, last4, expMonth, expYear ?? clock.GetUtcNow().Year + 3, Now);
      Ledger.PaymentMethodList.Add(method);
      Ledger.SetupIntentList[index] = intent with { Status = "succeeded", PaymentMethodId = method.Id };
      return method;
    }
  }

  public Task<PaymentMethod?> GetPaymentMethod(string providerPaymentMethodId)
  {
    lock (Ledger.Gate)
    {
      var method = Ledger.PaymentMethodList.Find(pm => pm.Id == providerPaymentMethodId);
      Log("getPaymentMethod", new JsonObject { ["providerPaymentMethodId"] = providerPaymentMethodId }, method != null ? "ok" : "null");
      if (method == null) return Task.FromResult<PaymentMethod?>(null);
      return Task.FromResult<PaymentMethod?>(new(method.Id, method.Brand, method.Last4, method.ExpMonth, method.ExpYear, method.CustomerId));
    }
  }

  public Task<bool> DetachPaymentMethod(string providerPaymentMethodId)
  {
    lock (Ledger.Gate)
    {
      var index = Ledger.PaymentMethodList.FindIndex(pm => pm.Id == providerPaymentMethodId);
      if (index < 0 || Ledger.PaymentMethodList[index].CustomerId == null)
      {
        Log("detachPaymentMethod", new JsonObject { ["providerPaymentMethodId"] = providerPaymentMethodId }, "error");
        return Task.FromResult(false);
      }
      Ledger.PaymentMethodList[index] = Ledger.PaymentMethodList[index] with { CustomerId = null };
      Log("detachPaymentMethod", new JsonObject { ["providerPaymentMethodId"] = providerPaymentMethodId }, "ok");
      return Task.FromResult(true);
    }
  }

  public CaptureWebhookRequest BuildWebhookRequest(BuildWebhookRequestInput input)
  {
    lock (Ledger.Gate)
    {
      JsonObject dataObj;
      if (!string.IsNullOrEmpty(input.SubscriptionId))
      {
        dataObj = SubscriptionObject(Require(input.SubscriptionId));
      }
      else if (!string.IsNullOrEmpty(input.CheckoutSessionId))
      {
        var session = FindSession(input.CheckoutSessionId) ?? throw Missing("checkout session", input.CheckoutSessionId);
        dataObj = SessionObject(session);
      }
      else if (input.Object != null)
      {
        dataObj = (JsonObject)input.Object.DeepClone();
      }
      else
      {
        throw Invalid("buildWebhookRequest needs a subscriptionId, a checkoutSessionId or an explicit object.");
      }

      var signedAt = input.SignedAt ?? Now;
      var createdSeconds = (long)Math.Floor(signedAt / 1000.0);
      var eventId = Ledger.NextId("evt");
      var ev = new JsonObject
      {
        ["id"] = eventId,
        ["object"] = "event",
        ["created"] = createdSeconds,
        ["type"] = input.Type,
        ["livemode"] = false,
        ["pending_webhooks"] = 1,
        ["request"] = new JsonObject { ["id"] = null, ["idempotency_key"] = null },
        ["data"] = new JsonObject { ["object"] = dataObj },
      };
      var rawBody = ev.ToJsonString(CompactJson);
      var signature = CaptureWebhook.Sign(rawBody, input.Secret ?? ResolveWebhookSecret(), createdSeconds);
      Ledger.WebhookEventList.Add(new(eventId, input.Type, rawBody, signature, Now));
      return new CaptureWebhookRequest(
        rawBody,
        rawBody,
        new Dictionary<string, string> { [CaptureWebhook.Header] = signature, ["content-type"] = "application/json" },
        (JsonObject)ev.DeepClone());
    }
  }
}
