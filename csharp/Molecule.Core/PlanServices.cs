using System.Text.Json;

namespace Molecule.Core;

public sealed record PaymentPlan(string PlanKey, string? PlatformKey = null, string? PlatformProductId = null);
public interface IPlanService
{
  PaymentPlan? FindPlan(string key);
  PaymentPlan? FindPlanByProductId(string id);
  PaymentPlan? GetDefaultPlan() => FindPlan("");
}
public sealed class PlanCatalog(IEnumerable<PaymentPlan> plans) : IPlanService
{
  readonly PaymentPlan[] entries = plans.ToArray();
  public PaymentPlan? FindPlan(string key) => entries.FirstOrDefault(e => e.PlanKey == key);
  public PaymentPlan? FindPlanByProductId(string id) => entries.FirstOrDefault(e => e.PlatformProductId == id);
}
public interface IReceiptPayments : IPaymentProvider
{
  Task<VerifiedSubscription?> VerifyReceipt(string receipt, string productId);
}
public interface IPaymentNotifications : IPaymentProvider
{
  Task<PaymentWebhook?> ParseNotification(JsonElement body);
}
public interface IWebhookPayments : IPaymentProvider
{
  Task<PaymentWebhook?> HandleWebhookEvent(Microsoft.AspNetCore.Http.HttpRequest request);
}
public sealed record Purchase(Guid UserId, string PlatformKey, string TransactionId, string? CustomerId, string? Receipt, string? ExpiresAt, JsonElement Data);
public interface IPaymentRecords
{
  Task<Purchase?> FindByUserId(Guid id, string platform);
  Task<Purchase?> FindByTransaction(string platform, string transaction);
  Task<Purchase?> FindByCustomer(string platform, string customer);
  Task Store(Purchase purchase);
  Task DeleteByUserId(Guid userId) => Task.CompletedTask;
}
