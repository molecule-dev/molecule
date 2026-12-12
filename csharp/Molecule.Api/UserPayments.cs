using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public static partial class Users
{
  static IResult PaymentFailure(string provider, string code, int status = 400)
  {
    var errorKey = "user.payment." + code;
    var message = Locales.Load("@molecule/api-locales-user-payments")["en"].Messages.GetValueOrDefault(errorKey)
      ?? Locales.Load("@molecule/api-locales-user")["en"].Messages.GetValueOrDefault(errorKey, errorKey);
    return Results.Json(new { error = message.Replace("{{provider}}", provider), errorKey }, statusCode: status);
  }
  static async Task<IResult> SavePlan(Account account, Store db, Entitlements cache, string key, string? expires = null, bool? renews = null)
  {
    var plan = account.Plan ??= new AccountPlan { AccountId = account.Id };
    plan.PlanKey = key;
    account.UpdatedAt = DateTime.UtcNow;
    var props = new JsonObject { ["planKey"] = key, ["updatedAt"] = account.UpdatedAt.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'") };
    if (expires != null) props["planExpiresAt"] = plan.PlanExpiresAt = expires;
    if (renews != null) props["planAutoRenews"] = plan.PlanAutoRenews = renews;
    try { await db.SaveChangesAsync(); }
    catch (DbUpdateException) { return Results.BadRequest(new { error = "Unable to update User.", errorKey = "resource.error.unableToUpdate" }); }
    cache.InvalidateCachedPlanKey(account.Id.ToString());
    return Results.Ok(new { props });
  }
  static int PlanQuantity(JsonElement input)
  {
    if (input.ValueKind != JsonValueKind.Object || !input.TryGetProperty("quantity", out var quantity)) return 1;
    var raw = Config.ParseNumber(quantity.ToString());
    return raw is { } value && double.IsFinite(value) ? (int)Math.Clamp(Math.Floor(value), 1, 1000) : 1;
  }
  static async Task<IResult> UpdatePlan(HttpContext http, JsonElement? input, Bonds bonds, Store db, Entitlements cache, RateLimits limits, TimeProvider clock)
  {
    if (await BillingLimit(http, limits) is { } refusal) return refusal;
    var user = Current(http).User;
    var body = input ?? default;
    if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("planKey", out var raw) || raw.ValueKind is JsonValueKind.Null or JsonValueKind.False || raw.ValueKind == JsonValueKind.Number && raw.GetDouble() == 0) return Error("planKeyRequired");
    var key = Field(body, "planKey");
    try
    {
      if (bonds.Get<IPlanService>("plans") is not { } plans)
        return key == "" ? await SavePlan(user, db, cache, "", renews: false) : Error("failedToUpdatePlan");
      if (key == null || plans.FindPlan(key) is not { } plan) return Error("invalidPlan");
      var previous = plans.FindPlan(user.Plan?.PlanKey ?? "");
      if (!string.IsNullOrEmpty(previous?.PlatformKey) && previous.PlatformKey != plan.PlatformKey && bonds.Get<IPaymentProvider>("payments", previous.PlatformKey) is ISubscriptionPayments prior)
        await prior.CancelSubscription(user.Id.ToString());
      if (!string.IsNullOrEmpty(plan.PlatformKey) && bonds.Get<IPaymentProvider>("payments", plan.PlatformKey) is ISubscriptionPayments subscription)
      {
        var result = await subscription.UpdateSubscription(user.Id.ToString(), plan.PlatformProductId ?? "", previous?.PlatformProductId, PlanQuantity(body));
        if (!string.IsNullOrEmpty(result.CheckoutUrl)) return Results.Json(new { result.CheckoutUrl }, statusCode: 201);
        if (!result.Updated) return Error("failedToUpdateSubscription");
        return await SavePlan(user, db, cache, key, result.Subscription?.ExpiresAt, result.Subscription?.AutoRenews);
      }
      if (key == "" && string.IsNullOrEmpty(plan.PlatformKey))
      {
        var valid = DateTimeOffset.TryParse(user.Plan?.PlanExpiresAt, out var until) && clock.GetUtcNow() <= until;
        return await SavePlan(user, db, cache, valid ? user.Plan!.PlanKey : "", renews: false);
      }
      const string errorKey = "user.error.subscriptionActivationRequiresVerification";
      var error = Locales.Load("@molecule/api-locales-user")["en"].Messages.GetValueOrDefault(errorKey, "Subscription activation must go through receipt verification — use POST /users/:id/verify-payment/:provider.");
      return Results.BadRequest(new { error, errorKey });
    }
    catch (PaymentException e) when (Payments.IsConfigNotConfiguredError(e)) { return Results.Json(new { error = e.Message, errorKey = e.ErrorKey }, statusCode: e.StatusCode); }
    catch (Exception) { return Error("failedToUpdatePlan", 500); }
  }
  static async Task<IResult> VerifyPayment(HttpContext http, string provider, Bonds bonds, Store db, Entitlements cache, RateLimits limits)
  {
    if (await BillingLimit(http, limits) is { } refusal) return refusal;
    var user = Current(http).User;
    var request = http.Request;
    var body = request.HasJsonContentType() && request.ContentLength != 0 ? await request.ReadFromJsonAsync<JsonElement>() : default;
    IResult Fail(string code, int status = 400) => PaymentFailure(provider, code, status);
    try
    {
      var payment = bonds.Require<IPaymentProvider>("payments", provider);
      var plans = bonds.Require<IPlanService>("plans");
      VerifiedSubscription? verified;
      string? receipt = null;
      bool subscription = payment.VerifyFlow == "subscription" || payment.VerifyFlow == null && payment is ISubscriptionPayments;
      if (subscription)
      {
        var id = Field(body, "subscriptionId") ?? request.Query["subscriptionId"].FirstOrDefault() ?? request.Query["subscription_id"].FirstOrDefault() ?? request.Query["token"].FirstOrDefault();
        if (string.IsNullOrEmpty(id)) return Fail("subscriptionIdRequired");
        if (payment is not ISubscriptionPayments service) return Fail("verificationNotConfigured", 500);
        verified = await service.VerifySubscription(id);
      }
      else
      {
        receipt = Field(body, "receipt");
        var key = Field(body, "planKey");
        if (string.IsNullOrEmpty(receipt) || string.IsNullOrEmpty(key)) return Fail("receiptAndPlanRequired");
        if (plans.FindPlan(key) is not { } selected || selected.PlatformKey != provider) return Fail("invalidPlan");
        if (payment is not IReceiptPayments service) return Fail("verificationNotConfigured", 500);
        verified = await service.VerifyReceipt(receipt, selected.PlatformProductId ?? "");
      }
      if (verified == null) return Fail("verificationFailed");
      if (bonds.Get<IPaymentRecords>("paymentRecords") is not { } records) return Fail("verificationNotConfigured", 503);
      var data = JsonSerializer.SerializeToElement(verified.Data ?? new { }, JsonSerializerOptions.Web);
      var customer = Field(data, "customerId");
      if (subscription)
      {
        var owner = (await records.FindByUserId(user.Id, provider))?.CustomerId;
        if (!string.IsNullOrEmpty(owner) ? owner != customer : !(data.ValueKind == JsonValueKind.Object && data.TryGetProperty("viaCheckoutSession", out var via) && via.ValueKind == JsonValueKind.True))
          return Fail("subscriptionOwnershipMismatch", 403);
      }
      var transaction = verified.TransactionId;
      if (string.IsNullOrEmpty(transaction)) return Fail("verificationFailed");
      if (await records.FindByTransaction(provider, transaction) is { } existing && existing.UserId != user.Id) return Fail("transactionAlreadyClaimed", 403);
      var plan = plans.FindPlanByProductId(verified.ProductId) ?? (verified.PriceId == null ? null : plans.FindPlanByProductId(verified.PriceId));
      if (plan == null) return Fail("unknownPlan");
      try { await records.Store(new(user.Id, provider, transaction, customer, receipt, verified.ExpiresAt, data)); }
      catch (Exception) { if ((await records.FindByTransaction(provider, transaction))?.UserId != user.Id) return Fail("transactionAlreadyClaimed", 403); }
      return await SavePlan(user, db, cache, plan.PlanKey, verified.ExpiresAt, verified.AutoRenews);
    }
    catch (PaymentException e) when (Payments.IsConfigNotConfiguredError(e)) { return Results.Json(new { error = e.Message, errorKey = e.ErrorKey }, statusCode: e.StatusCode); }
    catch (Exception) { return Fail("verificationFailed", 500); }
  }
}
