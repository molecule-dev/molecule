namespace Molecule.Core;

public sealed record CapturePrice(string ProductId, string Interval = "month", long? UnitAmount = null, string Currency = "usd");
public sealed record CapturedSession(string Id, string UserId, string CustomerId, string PriceId, string ProductId, int Quantity, string Status, string Url, string SuccessUrl, string CancelUrl, long CreatedAt, string? SubscriptionId = null);
public sealed record CapturedSubscription(string Id, string ItemId, string CustomerId, string UserId, string PriceId, string ProductId, int Quantity, string Status, long CurrentPeriodStart, long CurrentPeriodEnd, bool CancelAtPeriodEnd, [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.Never)] long? CanceledAt, long CreatedAt);
public sealed record CapturedRefund(string Id, string SubscriptionId, long? Amount, string Currency, string? Reason, bool CanceledSubscription, long CreatedAt);

/// <summary>In-process hosted checkout simulator for isolated tests and development.</summary>
public sealed class CapturePayments(Payments payments, TimeProvider clock, IReadOnlyDictionary<string, CapturePrice>? catalog = null, bool autoComplete = true, bool strictCatalog = false, string providerName = "stripe") : ISubscriptionPayments, IBillingPortal, IPaymentMethods
{
  public string ProviderName => providerName;
  public string VerifyFlow => "subscription";
  public string NotificationFlow => "webhook";
  private readonly Dictionary<string, int> counters = [];
  private readonly Dictionary<string, string?> customers = [];
  private readonly Dictionary<string, CapturedSession> sessions = [];
  private readonly Dictionary<string, CapturedSubscription> subscriptions = [];
  private readonly Dictionary<string, SetupIntentResult> intents = [];
  private readonly HashSet<string> confirmed = [];
  private readonly Dictionary<string, PaymentMethod> methods = [];
  private long Now => clock.GetUtcNow().ToUnixTimeMilliseconds();
  private long Seconds => clock.GetUtcNow().ToUnixTimeSeconds();
  private string Next(string name) => $"{name}_capture_{(counters[name] = counters.GetValueOrDefault(name) + 1):D6}";
  private CapturePrice? Price(string id) => catalog?.GetValueOrDefault(id);
  private static string Expiry(CapturedSubscription sub) => DateTimeOffset.FromUnixTimeSeconds(sub.CurrentPeriodEnd).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
  private static PaymentException Missing(string kind, string id) => new("payments.capture.notFound", $"No captured {kind} with id \"{id}\".");
  private static PaymentException Invalid(string message) => new("payments.capture.invalidState", message);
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
  private CapturedSubscription Settle(CapturedSubscription sub) => sub.CancelAtPeriodEnd && sub.Status != "canceled" && Seconds >= sub.CurrentPeriodEnd
    ? subscriptions[sub.Id] = sub with { Status = "canceled", CanceledAt = sub.CurrentPeriodEnd } : sub;
  private CapturedSubscription? Latest(string userId) => subscriptions.Values.LastOrDefault(s => s.UserId == userId) is { } sub ? Settle(sub) : null;
  private CapturedSubscription Require(string id) => subscriptions.TryGetValue(id, out var sub) ? Settle(sub) : throw Missing("subscription", id);
  public CapturedSession[] Sessions() { lock (counters) return [.. sessions.Values]; }
  public CapturedSubscription[] Subscriptions() { lock (counters) return [.. subscriptions.Values]; }
  public CapturedSession CompleteCheckout(string id, bool declined = false)
  {
    lock (counters)
    {
      if (!sessions.TryGetValue(id, out var session)) throw Missing("checkout session", id);
      if (session.Status != "open") throw Invalid($"Checkout session \"{id}\" is already {session.Status}.");
      if (declined) return sessions[id] = session with { Status = "expired" };
      var start = Seconds;
      var sub = Next("sub");
      subscriptions[sub] = new(sub, Next("si"), session.CustomerId, session.UserId, session.PriceId, session.ProductId, session.Quantity, "active", start, End(start, session.PriceId), false, null, Now);
      return sessions[id] = session with { Status = "complete", SubscriptionId = sub };
    }
  }
  public Task<SubscriptionUpdateResult> UpdateSubscription(string userId, string newProductId, string? previousProductId = null, int quantity = 1)
  {
    lock (counters)
    {
      quantity = Math.Max(1, quantity);
      var price = Price(newProductId);
      if (string.IsNullOrEmpty(newProductId) || strictCatalog && price == null) return Task.FromResult(new SubscriptionUpdateResult(false));
      var product = price?.ProductId ?? newProductId;
      if (Latest(userId) is { } current && current.Status is not ("canceled" or "incomplete_expired"))
      {
        if (!Payments.IsActiveStatus(current.Status)) return Task.FromResult(new SubscriptionUpdateResult(false));
        subscriptions[current.Id] = current with { PriceId = newProductId, ProductId = product, Quantity = quantity };
        return Task.FromResult(new SubscriptionUpdateResult(true, Subscription: new(Expiry(current), !current.CancelAtPeriodEnd)));
      }
      var reuse = sessions.Values.FirstOrDefault(s => s.UserId == userId && s.Status == "open" && s.PriceId == newProductId && s.Quantity == quantity && Now - s.CreatedAt < 300000);
      if (reuse != null) return Task.FromResult(new SubscriptionUpdateResult(false, reuse.Url));
      var id = Next("cs");
      var urls = payments.ResolveCheckoutRedirectUrls(providerName, id);
      var customer = customers.FirstOrDefault(pair => pair.Value == userId).Key ?? Next("cus");
      customers[customer] = userId;
      sessions[id] = new(id, userId, customer, newProductId, product, quantity, "open", urls.SuccessUrl, urls.SuccessUrl, urls.CancelUrl, Now);
      if (autoComplete) CompleteCheckout(id);
      return Task.FromResult(new SubscriptionUpdateResult(false, urls.SuccessUrl));
    }
  }
  public Task<VerifiedSubscription?> VerifySubscription(string subscriptionId)
  {
    lock (counters)
    {
      var viaCheckoutSession = subscriptionId.StartsWith("cs_", StringComparison.Ordinal);
      var id = viaCheckoutSession ? sessions.GetValueOrDefault(subscriptionId)?.SubscriptionId : subscriptionId;
      if (id == null || !subscriptions.TryGetValue(id, out var value)) return Task.FromResult<VerifiedSubscription?>(null);
      var sub = Settle(value);
      return Task.FromResult<VerifiedSubscription?>(!Payments.IsActiveStatus(sub.Status) || sub.CurrentPeriodEnd * 1000 <= Now ? null :
        new(sub.ProductId, sub.PriceId, id, Expiry(sub), !sub.CancelAtPeriodEnd, new { customerId = sub.CustomerId, subscriptionId = id, viaCheckoutSession }));
    }
  }
  public Task<bool> CancelSubscription(string userId)
  {
    lock (counters)
    {
      var sub = Latest(userId);
      if (sub == null || sub.Status is "canceled" or "incomplete_expired") return Task.FromResult(false);
      subscriptions[sub.Id] = sub with { CancelAtPeriodEnd = true };
      return Task.FromResult(true);
    }
  }
  public Task<PortalSession?> CreatePortalSession(string userId, string? returnUrl = null)
  {
    lock (counters) return Task.FromResult<PortalSession?>(customers.ContainsValue(userId) ? new(Next("bps"), returnUrl ?? payments.ResolveBillingPortalReturnUrl()) : null);
  }
  public CapturedSubscription RenewSubscription(string id, bool failed = false)
  {
    lock (counters)
    {
      var sub = Require(id);
      if (failed && !Payments.IsActiveStatus(sub.Status)) throw Invalid($"Subscription \"{id}\" is {sub.Status}; only an active subscription can fail a renewal.");
      if (sub.Status is "canceled" or "incomplete_expired") throw Invalid($"Subscription \"{id}\" is {sub.Status} and cannot renew.");
      return subscriptions[id] = sub with { CurrentPeriodStart = sub.CurrentPeriodEnd, CurrentPeriodEnd = End(sub.CurrentPeriodEnd, sub.PriceId), Status = failed ? "past_due" : "active" };
    }
  }
  public CapturedRefund Refund(string id, long? amount = null, string? reason = null, bool cancel = true)
  {
    lock (counters)
    {
      var sub = Require(id);
      var price = Price(sub.PriceId);
      if (cancel && sub.Status != "canceled") subscriptions[id] = sub with { Status = "canceled", CanceledAt = Seconds, CancelAtPeriodEnd = false };
      return new(Next("re"), id, amount ?? price?.UnitAmount * sub.Quantity, price?.Currency ?? "usd", reason, cancel, Now);
    }
  }
  public Task<SetupIntentResult> CreateSetupIntent(string? customerId = null, IReadOnlyDictionary<string, string>? metadata = null, string? idempotencyKey = null)
  {
    lock (counters)
    {
      if (!string.IsNullOrEmpty(customerId))
      {
        if (!customers.ContainsKey(customerId)) throw Missing("customer", customerId);
      }
      else customers[customerId = Next("cus")] = metadata?.GetValueOrDefault("userId");
      var id = Next("seti");
      return Task.FromResult(intents[id] = new(id, id + "_secret_capture", customerId));
    }
  }
  public PaymentMethod ConfirmSetupIntent(string id, string brand = "visa", string last4 = "4242", int expMonth = 12, int? expYear = null)
  {
    lock (counters)
    {
      if (!intents.TryGetValue(id, out var intent)) throw Missing("SetupIntent", id);
      if (!confirmed.Add(id)) throw Invalid($"SetupIntent \"{id}\" is already succeeded.");
      var method = Next("pm");
      return methods[method] = new(method, brand, last4, expMonth, expYear ?? clock.GetUtcNow().Year + 3, intent.CustomerId);
    }
  }
  public Task<PaymentMethod?> GetPaymentMethod(string providerPaymentMethodId) { lock (counters) return Task.FromResult(methods.GetValueOrDefault(providerPaymentMethodId)); }
  public Task<bool> DetachPaymentMethod(string providerPaymentMethodId)
  {
    lock (counters)
    {
      if (!methods.TryGetValue(providerPaymentMethodId, out var method) || method.CustomerId == null) return Task.FromResult(false);
      methods[method.Id] = method with { CustomerId = null };
      return Task.FromResult(true);
    }
  }
}
