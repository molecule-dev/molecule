using Molecule.Core;
using System.Text.Json;
namespace Molecule.Api;

public static partial class Users
{
  private static async Task<IResult> BillingPortal(HttpContext http, string provider, JsonElement? input, Bonds bonds, Payments payments, RateLimits limits)
  {
    var id = Current(http).User.Id.ToString();
    if (await BillingLimit(http, limits) is { } refusal) return refusal;
    IResult Failure(string key, int status)
    {
      var errorKey = "user.payment." + key;
      var error = Locales.Load("@molecule/api-locales-user")["en"].Messages[errorKey].Replace("{{provider}}", provider);
      return Results.Json(new { error, errorKey }, statusCode: status);
    }
    try
    {
      var payment = bonds.Require<IPaymentProvider>("payments", provider);
      if (payment is not IBillingPortal portal) return Failure("portalNotSupported", 400);
      var url = payments.ResolveBillingPortalReturnUrl(input.HasValue ? Field(input.Value, "returnPath") : null);
      var session = await portal.CreatePortalSession(id, url);
      if (string.IsNullOrEmpty(session?.Url)) return Failure("noBillingAccount", 404);
      try { await bonds.GetAnalytics().Track(new("payment.portal_opened", new Dictionary<string, object> { { "provider", provider } }, UserId: id)); }
      catch (Exception) {/* The session has already been created. */}
      return Results.Ok(session);
    }
    catch (PaymentException error) when (Payments.IsConfigNotConfiguredError(error))
    {
      return Results.Json(new { error = error.Message, errorKey = error.ErrorKey }, statusCode: error.StatusCode);
    }
    catch (Exception) { return Failure("portalFailed", 500); }
  }
  static async Task<IResult?> BillingLimit(HttpContext http, RateLimits limits)
  {
    var id = Current(http).User.Id.ToString();
    if (limits.HasProvider())
    {
      var ip = http.Connection.RemoteIpAddress?.ToString() ?? "unknown";
      var shared = await limits.Consume($"auth:billing:ip:{ip}", 1, new(900000, 60));
      var account = await limits.Consume($"auth:billing:acct:{id}", 1, new(900000, 10));
      (shared.Remaining <= account.Remaining ? shared : account).SetHeaders(http.Response);
      if (!shared.Allowed || !account.Allowed)
      {
        http.Response.Headers.RetryAfter = Math.Max(shared.RetryAfter ?? 1, account.RetryAfter ?? 1).ToString();
        return Error("tooManyRequests", 429);
      }
    }
    return null;
  }
}
