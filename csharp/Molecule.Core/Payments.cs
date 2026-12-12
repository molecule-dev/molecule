using Microsoft.Extensions.Configuration;
using System.Globalization;
using System.Text.Json;
namespace Molecule.Core;

public sealed record AppOrigin(string Origin, bool UsingFallbackOrigin);
public sealed record CheckoutRedirectUrls(string SuccessUrl, string CancelUrl, string AppOrigin, bool UsingFallbackOrigin);
public sealed record PortalSession(string Id, string Url);
public sealed record VerifiedSubscription(string ProductId, string? PriceId = null, string? TransactionId = null, string? ExpiresAt = null, bool? AutoRenews = null, object? Data = null);
public sealed record SubscriptionState(string? ExpiresAt, bool? AutoRenews);
public sealed record SubscriptionUpdateResult(bool Updated, string? CheckoutUrl = null, SubscriptionState? Subscription = null);
public sealed record PaymentMethod(string Id, string Brand, string Last4, int ExpMonth, int ExpYear, string? CustomerId = null);
public sealed record SetupIntentResult(string Id, string ClientSecret, string CustomerId);
public sealed record PaymentWebhook(string Type, JsonElement? Subscription = null);
public interface IPaymentProvider
{
  string ProviderName { get; }
  string? VerifyFlow => null;
  string? NotificationFlow => null;
}
public interface ISubscriptionPayments : IPaymentProvider
{
  Task<VerifiedSubscription?> VerifySubscription(string subscriptionId);
  Task<SubscriptionUpdateResult> UpdateSubscription(string userId, string newProductId, string? previousProductId = null, int quantity = 1);
  Task<bool> CancelSubscription(string userId);
}
public interface IBillingPortal : IPaymentProvider
{
  Task<PortalSession?> CreatePortalSession(string userId, string? returnUrl = null);
}
public interface IPaymentMethods : IPaymentProvider
{
  Task<SetupIntentResult> CreateSetupIntent(string? customerId = null, IReadOnlyDictionary<string, string>? metadata = null, string? idempotencyKey = null);
  Task<PaymentMethod?> GetPaymentMethod(string providerPaymentMethodId);
  Task<bool> DetachPaymentMethod(string providerPaymentMethodId);
}
public sealed class PaymentException(string key, string message, int statusCode = 500) : Exception(message)
{
  public string ErrorKey => key;
  public int StatusCode => statusCode;
}
public sealed class Payments(IConfiguration config)
{
  public const string DefaultPlanUpdatedPath = "/plan-updated";
  public static bool IsActiveStatus(string status) => status is "active" or "trialing";
  public static bool IsConfigNotConfiguredError(object? error) => error is PaymentException { ErrorKey: "config.notConfigured" } ||
     error is JsonElement { ValueKind: JsonValueKind.Object } obj && obj.TryGetProperty("errorKey", out var key) && key.ValueKind == JsonValueKind.String && key.GetString() == "config.notConfigured" && obj.TryGetProperty("statusCode", out var status) && status.ValueKind == JsonValueKind.Number;
  public AppOrigin ResolveAppOrigin()
  {
    var configured = config["APP_ORIGIN"];
    if (string.IsNullOrEmpty(configured)) configured = config["ORIGIN"];
    if (!string.IsNullOrEmpty(configured)) return new(configured.TrimEnd('/'), false);
    if (!double.TryParse(config["PORT"], NumberStyles.Float, CultureInfo.InvariantCulture, out var port) || port == 0 || double.IsNaN(port)) port = 4000;
    return new("http://localhost:" + (port - 1000).ToString(CultureInfo.InvariantCulture), true);
  }
  private string PathSetting(string name, string fallback = "")
  {
    var value = config[name];
    if (string.IsNullOrEmpty(value)) value = fallback;
    return value == "" || value.StartsWith('/') ? value : "/" + value;
  }
  private static string Encode(string value) => Uri.EscapeDataString(value).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
  public CheckoutRedirectUrls ResolveCheckoutRedirectUrls(string provider, string? sessionIdToken = null)
  {
    var (origin, fallback) = ResolveAppOrigin();
    var success = origin + PathSetting("PAYMENTS_PLAN_UPDATED_PATH", DefaultPlanUpdatedPath) + "?provider=" + Encode(provider);
    if (!string.IsNullOrEmpty(sessionIdToken)) success += "&sessionId=" + sessionIdToken;
    return new(success, origin + PathSetting("PAYMENTS_CHECKOUT_CANCEL_PATH"), origin, fallback);
  }
  public string ResolveBillingPortalReturnUrl(string? returnPath = null)
  {
    var safe = returnPath != null && returnPath.StartsWith('/') && !returnPath.StartsWith("//", StringComparison.Ordinal) && !returnPath.Contains('\\');
    return ResolveAppOrigin().Origin + (safe ? returnPath : PathSetting("PAYMENTS_BILLING_RETURN_PATH"));
  }
}
