using System.Data.Common;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed class Recovery
{
  [System.ComponentModel.DataAnnotations.Key]
  public Guid AccountId { get; set; }
  public required string Digest { get; set; }
  public DateTime Issued { get; set; }
}
public sealed partial class Store
{
  public DbSet<Recovery> Recoveries => Set<Recovery>();
  private async Task EnsureRecovery()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Recoveries" ("AccountId" TEXT PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,
        "Digest" TEXT NOT NULL UNIQUE, "Issued" TEXT NOT NULL);
      """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Recoveries" ("AccountId" uuid PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,
        "Digest" text NOT NULL UNIQUE, "Issued" timestamptz NOT NULL);
      """);
  }
}

public static partial class Users
{
  private static string? Field(JsonElement input, string name) => input.ValueKind == JsonValueKind.Object && input.TryGetProperty(name, out var field) && field.ValueKind == JsonValueKind.String ? field.GetString() : null;
  private static string Digest(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
  private static Task Track(Bonds bonds, string name, Guid id) => Track(bonds, name, (Guid?)id, null);
  private static async Task Track(Bonds bonds, string name, Guid? id, IReadOnlyDictionary<string, object>? properties = null)
  {
    try { await bonds.GetAnalytics().Track(new(name, Properties: properties, UserId: id?.ToString())); }
    catch (Exception) { /* Analytics failures cannot undo a committed account change. */ }
  }
  private static async Task Identify(Bonds bonds, Guid id, string? email, string? name)
  {
    try { await bonds.GetAnalytics().Identify(new(id.ToString(), Email: string.IsNullOrEmpty(email) ? null : email, Name: string.IsNullOrEmpty(name) ? null : name)); }
    catch (Exception) { /* Analytics failures cannot undo a committed account change. */ }
  }
  private static async Task DeletePaymentRecordsAsync(IPaymentRecords records, Guid id)
  {
    if (records is IDeletablePaymentRecords deletable)
    {
      await deletable.DeleteByUserId(id);
      return;
    }
    var guidMethod = records.GetType().GetMethod("DeleteByUserId", [typeof(Guid)]);
    if (guidMethod != null)
    {
      if (guidMethod.Invoke(records, [id]) is Task task) await task;
      return;
    }
    var stringMethod = records.GetType().GetMethod("DeleteByUserId", [typeof(string)]);
    if (stringMethod != null && stringMethod.Invoke(records, [id.ToString()]) is Task stringTask)
      await stringTask;
  }
  private static async Task<IResult> DeleteAccount(HttpContext http, Store store, Bonds bonds)
  {
    var id = Current(http).User.Id;
    try
    {
      if (await store.Accounts.Where(a => a.Id == id).ExecuteDeleteAsync() == 0) return Error(http, "notFound", 404);
      if (bonds.Get<IDeviceService>("device") is { } deviceService)
      {
        try { await deviceService.DeleteByUserId(id); }
        catch (Exception) { /* Account row is already deleted. */ }
      }
      if (bonds.Get<IPaymentRecords>("paymentRecords") is { } paymentRecords)
      {
        try { await DeletePaymentRecordsAsync(paymentRecords, id); }
        catch (Exception) { /* Account row is already deleted. */ }
      }
      await Track(bonds, "user.deleted", id);
      return Results.Ok(new { props = new { id } });
    }
    catch (DbException) { return Error(http, "failedToDeleteUser", 500); }
  }
  private static EmailMessage RecoveryMail(string token, string to, string email, IConfiguration config, Translation? translation)
  {
    var origin = config["SITE_ORIGIN"];
    if (string.IsNullOrEmpty(origin)) origin = config["APP_ORIGIN"];
    var host = Uri.TryCreate(origin, UriKind.Absolute, out var location) ? location.Host : "localhost";
    var url = string.IsNullOrEmpty(origin) ? "" : $"{origin}/reset-password?token={token}&email={Uri.EscapeDataString(email)}";
    const string key = "user.email.passwordReset";
    var vars = new Dictionary<string, string>
    {
      ["token"] = token,
      ["url"] = url,
      ["appName"] = config["APP_NAME"] ?? "App"
    };
    string Part(string part) => Translate(translation, key + part, vars);
    return new(config["EMAIL_FROM"] ?? "no-reply@" + host, [to], Part("Subject"), Part("Text") + "\n\n" + (url == "" ? "" : Part("Link")), Part("Html") + (url == "" ? "" : Part("HtmlLink")), SubjectKey: key + "Subject", TextKey: key + "Text", HtmlKey: key + "Html");
  }
  private static async Task<IResult> ForgotPassword(HttpContext http, Store store, Bonds bonds, TimeProvider clock, IConfiguration config, RateLimits limits, ILogger<Recovery> logger)
  {
    var (ok, input) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");
    var to = Field(input, "email");
    if (await LimitAuth(http, limits, null, to) is { } limited) return limited;
    if (string.IsNullOrEmpty(to)) return Error(http, "emailRequired");
    if (bonds.Get<IEmailTransport>("email") is not { } transport) return Error(http, "passwordResetUnavailable", 501);
    var email = to.Trim().ToLowerInvariant();
    try
    {
      var account = await store.Accounts.SingleOrDefaultAsync(a => a.Email == email);
      if (account != null)
      {
        var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        var digest = Digest(token);
        var issued = clock.GetUtcNow().UtcDateTime;
        await store.Database.ExecuteSqlInterpolatedAsync($"""
          INSERT INTO "Recoveries" ("AccountId","Digest","Issued") VALUES ({account.Id},{digest},{issued})
          ON CONFLICT ("AccountId") DO UPDATE SET "Digest"=excluded."Digest","Issued"=excluded."Issued"
          """);
        try { await transport.SendMail(RecoveryMail(token, to, email, config, GetTranslation(http))); }
        catch (Exception) { logger.LogWarning("Password recovery delivery failed"); }
        await Track(bonds, "user.password_reset_requested", account.Id);
      }
      return Results.Ok(new { success = true });
    }
    catch (DbException) { return Error(http, "failedToProcessPasswordReset", 500); }
  }
  private static async Task<IResult> ResetPassword(HttpContext http, Store store, Bonds bonds, Passwords passwords, TimeProvider clock, RateLimits limits)
  {
    var (ok, input) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");
    if (await LimitAuth(http, limits, null, null) is { } limited) return limited;
    var token = Field(input, "token");
    if (string.IsNullOrEmpty(token)) return Error(http, "tokenRequired");
    var password = Field(input, "password");
    if (CheckPassword(http, password, "newPasswordRequired") is IResult invalid) return invalid;
    var digest = Digest(token);
    try
    {
      var row = await store.Recoveries.AsNoTracking().SingleOrDefaultAsync(r => r.Digest == digest);
      if (row == null || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(digest), Encoding.UTF8.GetBytes(row.Digest))) return Error(http, "invalidToken", 401);
      var age = clock.GetUtcNow().UtcDateTime - row.Issued;
      if (age < TimeSpan.Zero || age > TimeSpan.FromHours(1)) return Error(http, "invalidToken", 401);
      var hash = await passwords.HashAsync(password!);
      await using (var transaction = await store.Database.BeginTransactionAsync())
      {
        if (await store.Recoveries.Where(r => r.AccountId == row.AccountId && r.Digest == digest).ExecuteDeleteAsync() != 1) return Error(http, "invalidToken", 401);
        if (await store.Accounts.Where(a => a.Id == row.AccountId).ExecuteUpdateAsync(set => set.SetProperty(a => a.PasswordHash, hash)) != 1) return Error(http, "failedToUpdatePassword", 500);
        await store.Sessions.Where(s => s.User.Id == row.AccountId).ExecuteDeleteAsync();
        await transaction.CommitAsync();
      }
      if (bonds.Get<IDeviceService>("device") is { } deviceService)
      {
        try { await deviceService.DeleteByUserId(row.AccountId); }
        catch (Exception) { /* Sessions were already removed in the transaction. */ }
      }
      await Track(bonds, "user.password_reset_completed", row.AccountId);
      return Results.Ok(new { success = true });
    }
    catch (DbException) { return Error(http, "failedToUpdatePassword", 500); }
  }
}
