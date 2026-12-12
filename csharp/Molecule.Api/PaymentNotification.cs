using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Molecule.Api;

public static partial class Users
{
  static bool Authorized(HttpRequest request, IConfiguration config)
  {
    if (config["PAYMENT_NOTIFICATION_REQUIRE_SECRET"] == "false") return true;
    var configured = config["PAYMENT_NOTIFICATION_SECRET"];
    var supplied = request.Headers["x-payment-notification-secret"].FirstOrDefault();
    if (string.IsNullOrEmpty(supplied) && request.Query["secret"].Count == 1) supplied = request.Query["secret"].FirstOrDefault();
    return !string.IsNullOrEmpty(configured) && !string.IsNullOrEmpty(supplied) && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(configured), Encoding.UTF8.GetBytes(supplied));
  }
  static async Task<IResult> PaymentNotification(HttpRequest request, string provider, Bonds bonds, Store db, Entitlements cache, IConfiguration config, TimeProvider clock)
  {
    var payment = bonds.Get<IPaymentProvider>("payments", provider);
    var webhook = payment?.NotificationFlow == "webhook" || payment?.NotificationFlow == null && payment is IWebhookPayments;
    if (!webhook && !Authorized(request, config)) return Results.Json(new { error = "Unauthorized payment notification" }, statusCode: 401);
    var ok = Results.Text("OK");
    if (payment == null || bonds.Get<IPlanService>("plans") is not { } plans) return ok;
    try
    {
      PaymentWebhook? parsed;
      var records = bonds.Get<IPaymentRecords>("paymentRecords");
      if (webhook)
      {
        if (payment is CapturePayments)
        {
          var secret = config["PAYMENTS_CAPTURE_WEBHOOK_SECRET"];
          using var reader = new StreamReader(request.Body, Encoding.UTF8, false, 4096, true);
          var raw = await reader.ReadToEndAsync(request.HttpContext.RequestAborted);
          parsed = string.IsNullOrEmpty(secret) ? null : CaptureWebhook.Handle(raw, request.Headers[CaptureWebhook.Header].FirstOrDefault() ?? "", secret, clock.GetUtcNow().ToUnixTimeSeconds());
        }
        else if (payment is IWebhookPayments handler) parsed = await handler.HandleWebhookEvent(request);
        else return ok;
        if (parsed == null) return Results.BadRequest(new { error = "Invalid webhook event" });
      }
      else if (payment is IPaymentNotifications notifications)
        parsed = await notifications.ParseNotification(await request.ReadFromJsonAsync<JsonElement>());
      else return ok;
      if (records == null || parsed?.Subscription is not { ValueKind: JsonValueKind.Object } data) return ok;
      var identity = Field(data, webhook ? "customerId" : "transactionId");
      if (string.IsNullOrEmpty(identity)) return ok;
      var record = webhook ? await records.FindByCustomer(provider, identity) : await records.FindByTransaction(provider, identity);
      if (record == null || await db.Accounts.SingleOrDefaultAsync(u => u.Id == record.UserId) is not { } account) return ok;
      if (parsed.Type is "canceled" or "expired" or "refund" or "revoked")
      {
        await SavePlan(account, db, cache, "", renews: false);
        return ok;
      }
      var expires = Field(data, "expiresAt");
      if (webhook)
      {
        if (data.TryGetProperty("isActive", out var active) && active.ValueKind == JsonValueKind.False) return ok;
        if (data.TryGetProperty("status", out _) && !Payments.IsActiveStatus(Field(data, "status") ?? "")) return ok;
      }
      else if (string.IsNullOrEmpty(expires)) return ok;
      var plan = Field(data, "productId") is { } product ? plans.FindPlanByProductId(product) : null;
      if (webhook && plan == null && Field(data, "priceId") is { } price) plan = plans.FindPlanByProductId(price);
      if (plan != null)
      {
        bool? renews = data.TryGetProperty("autoRenews", out var auto) && auto.ValueKind is JsonValueKind.True or JsonValueKind.False ? auto.GetBoolean() : webhook ? null : true;
        await SavePlan(account, db, cache, plan.PlanKey, expires, renews);
      }
    }
    catch (Exception e) when (e is not OperationCanceledException)
    {
      request.HttpContext.RequestServices.GetRequiredService<ILogger<Payments>>().LogWarning("Payment notification failed for {Provider} ({ErrorType})", provider, e.GetType().Name);
    }
    return ok;
  }
}
