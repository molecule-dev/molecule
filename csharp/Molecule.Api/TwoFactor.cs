using Microsoft.AspNetCore.DataProtection;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public sealed class AccountFactor
{
  [System.ComponentModel.DataAnnotations.Key]
  public Guid AccountId { get; set; }
  public string? Pending { get; set; }
  public string? Active { get; set; }
  public long? LastStep { get; set; }
}
public sealed partial class Store
{
  public DbSet<AccountFactor> Factors => Set<AccountFactor>();
  private async Task EnsureFactors()
  {
    if (Database.IsSqlite())
    {
      if (!await Database.SqlQueryRaw<int>("""SELECT 1 AS "Value" FROM pragma_table_info('Accounts') WHERE name='TwoFactorEnabled'""").AnyAsync())
        await Database.ExecuteSqlRawAsync("""ALTER TABLE "Accounts" ADD COLUMN "TwoFactorEnabled" INTEGER""");
      await Database.ExecuteSqlRawAsync("""
 CREATE TABLE IF NOT EXISTS "Factors" ("AccountId" TEXT PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,
 "Pending" TEXT,"Active" TEXT,"LastStep" INTEGER);
 """);
    }
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
 ALTER TABLE "Accounts" ADD COLUMN IF NOT EXISTS "TwoFactorEnabled" boolean;
 CREATE TABLE IF NOT EXISTS "Factors" ("AccountId" uuid PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,
 "Pending" text,"Active" text,"LastStep" bigint);
 """);
  }
}
public static partial class Users
{
  private static IDataProtector FactorKey(HttpContext http, Guid id) => http.RequestServices.GetRequiredService<IDataProtectionProvider>().CreateProtector("Molecule.Totp.v1", id.ToString());
  private static async Task<bool> ConsumeFactor(HttpContext http, Store store, AccountFactor factor, string token, string action)
  {
    var ciphertext = action == "enable" ? factor.Pending : factor.Active;
    var secret = FactorKey(http, factor.AccountId).Unprotect(ciphertext!);
    var verified = await http.RequestServices.GetRequiredService<TwoFactorApi>().Verify(JsonSerializer.SerializeToElement(new { secret, token, afterTimeStep = factor.LastStep }));
    if (!verified.GetProperty("valid").GetBoolean()) return false;
    var step = verified.TryGetProperty("timeStep", out var field) && field.ValueKind == JsonValueKind.Number ? field.GetInt64() : factor.LastStep;
    // A login and a settings request may race. Bind the update to both the verified secret and its replay cursor.
    var query = store.Factors.Where(f => f.AccountId == factor.AccountId && f.LastStep == factor.LastStep && f.Active == factor.Active);
    if (action == "login") return await query.ExecuteUpdateAsync(p => p.SetProperty(f => f.LastStep, step)) == 1;
    var active = action == "enable" ? factor.Pending : null;
    return await query.Where(f => f.Pending == factor.Pending).ExecuteUpdateAsync(p => p.SetProperty(f => f.LastStep, step).SetProperty(f => f.Pending, (string?)null).SetProperty(f => f.Active, active)) == 1;
  }
  private static async Task<IResult?> CheckSecondFactor(HttpContext http, Store store, Guid id, JsonElement? token)
  {
    try
    {
      var factor = await store.Factors.FindAsync(id);
      if (factor?.Active == null) return Error("twoFactorVerificationUnavailable", 500);
      if (token == null || token.Value.ValueKind == JsonValueKind.Null || token.Value.ValueKind == JsonValueKind.String && token.Value.GetString() == "") return Results.Json(new { twoFactorRequired = true }, statusCode: 206);
      if (token.Value.ValueKind == JsonValueKind.String && await ConsumeFactor(http, store, factor, token.Value.GetString()!, "login")) return null;
      await Track(http.RequestServices.GetRequiredService<Bonds>(), "user.two_factor_failed", id);
      return Error("invalidTwoFactorToken", 403);
    }
    catch (Exception) { return Error("twoFactorVerificationUnavailable", 500); }
  }
  private static async Task<IResult> VerifyFactor(JsonElement body, HttpContext http, Store store, Bonds bonds, TwoFactorApi provider, IConfiguration config)
  {
    var account = Current(http).User;
    var id = account.Id;
    try
    {
      var action = Field(body, "action");
      var factor = await store.Factors.FindAsync(id);
      if (action == "setup")
      {
        var secret = provider.GenerateSecret();
        var urls = await provider.GetUrls(JsonSerializer.SerializeToElement(new { username = string.IsNullOrEmpty(account.Username) ? id.ToString() : account.Username, service = config["APP_NAME"] ?? "App", secret }));
        if (factor == null) { factor = new() { AccountId = id }; store.Factors.Add(factor); }
        factor.Pending = FactorKey(http, id).Protect(secret);
        await store.SaveChangesAsync();
        var result = urls.Deserialize<JsonObject>()!;
        result["secret"] = secret;
        return Results.Json(result);
      }
      if (action is not ("enable" or "disable")) return Error("invalidAction");
      var token = Field(body, "token");
      if (string.IsNullOrEmpty(token)) return Error("tokenRequired");
      bool enable = action == "enable";
      if (enable ? factor?.Pending == null : factor?.Active == null) return Error(enable ? "noPendingTwoFactorSetup" : "twoFactorNotEnabled");
      await using var tx = await store.Database.BeginTransactionAsync();
      if (!await ConsumeFactor(http, store, factor!, token, action)) return Error("invalidToken", 403);
      account.TwoFactorEnabled = enable;
      account.UpdatedAt = DateTime.UtcNow;
      await store.SaveChangesAsync();
      await tx.CommitAsync();
      await Track(bonds, enable ? "user.two_factor_enabled" : "user.two_factor_disabled", id);
      return Results.Ok(new { twoFactorEnabled = enable });
    }
    catch (Exception) { return Error("twoFactorOperationFailed", 500); }
  }
}
