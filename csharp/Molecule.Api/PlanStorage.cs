using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using System.Text.Json;
namespace Molecule.Api;

public sealed class AccountPlan
{
  public Guid AccountId { get; set; }
  public string PlanKey { get; set; } = "";
  public string? PlanExpiresAt { get; set; }
  public bool? PlanAutoRenews { get; set; }
}
public sealed class PaymentClaim
{
  public required string Platform { get; set; }
  public required string TransactionId { get; set; }
  public Guid UserId { get; set; }
  public string? Customer { get; set; }
  public required string Payload { get; set; }
}
public sealed partial class Store
{
  public DbSet<AccountPlan> AccountPlans => Set<AccountPlan>();
  public DbSet<PaymentClaim> PaymentClaims => Set<PaymentClaim>();
  async Task EnsurePlans()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "AccountPlans" ("AccountId" TEXT PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE, "PlanKey" TEXT NOT NULL, "PlanExpiresAt" TEXT, "PlanAutoRenews" INTEGER);
      CREATE TABLE IF NOT EXISTS "PaymentClaims" ("Platform" TEXT NOT NULL,"TransactionId" TEXT NOT NULL,"UserId" TEXT NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Customer" TEXT,"Payload" TEXT NOT NULL,PRIMARY KEY ("Platform","TransactionId"));
      """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "AccountPlans" ("AccountId" uuid PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE, "PlanKey" text NOT NULL, "PlanExpiresAt" text, "PlanAutoRenews" boolean);
      CREATE TABLE IF NOT EXISTS "PaymentClaims" ("Platform" text NOT NULL,"TransactionId" text NOT NULL,"UserId" uuid NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Customer" text,"Payload" text NOT NULL,PRIMARY KEY ("Platform","TransactionId"));
      """);
  }
}

public sealed class DatabasePaymentRecords(IServiceScopeFactory factory) : IPaymentRecords
{
  async Task<Purchase?> Find(System.Linq.Expressions.Expression<Func<PaymentClaim, bool>> filter)
  {
    await using var scope = factory.CreateAsyncScope();
    var database = scope.ServiceProvider.GetRequiredService<Store>();
    var claim = await database.PaymentClaims.AsNoTracking().FirstOrDefaultAsync(filter);
    return claim == null ? null : JsonSerializer.Deserialize<Purchase>(claim.Payload);
  }
  public Task<Purchase?> FindByUserId(Guid id, string platform) => Find(r => r.UserId == id && r.Platform == platform);
  public Task<Purchase?> FindByCustomer(string platform, string customer) => Find(r => r.Customer == customer && r.Platform == platform);
  public Task<Purchase?> FindByTransaction(string platform, string transaction) => Find(r => r.Platform == platform && r.TransactionId == transaction);
  public async Task Store(Purchase purchase)
  {
    await using var scope = factory.CreateAsyncScope();
    var database = scope.ServiceProvider.GetRequiredService<Store>();
    var claim = await database.PaymentClaims.FindAsync(purchase.PlatformKey, purchase.TransactionId);
    if (claim == null)
    {
      claim = new PaymentClaim { Platform = purchase.PlatformKey, TransactionId = purchase.TransactionId, UserId = purchase.UserId, Payload = "" };
      database.PaymentClaims.Add(claim);
    }
    else if (claim.UserId != purchase.UserId) throw new InvalidOperationException("This transaction is already claimed.");
    claim.Payload = JsonSerializer.Serialize(purchase);
    claim.Customer = purchase.CustomerId;
    await database.SaveChangesAsync();
  }
  public async Task DeleteByUserId(Guid userId)
  {
    await using var scope = factory.CreateAsyncScope();
    var database = scope.ServiceProvider.GetRequiredService<Store>();
    await database.PaymentClaims.Where(r => r.UserId == userId).ExecuteDeleteAsync();
  }
}
