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
  private static async Task Track(Bonds bonds, string name, Guid id)
  {
    try { await bonds.GetAnalytics().Track(new(name, UserId: id.ToString())); }
    catch (Exception) { /* Analytics failures cannot undo a committed account change. */ }
  }
  private static async Task<IResult> DeleteAccount(HttpContext http, Store store, Bonds bonds)
  {
    var id = Current(http).User.Id;
    try
    {
      if (await store.Accounts.Where(a => a.Id == id).ExecuteDeleteAsync() == 0) return Error("notFound", 404);
      await Track(bonds, "user.deleted", id);
      return Results.Ok(new { props = new { id } });
    }
    catch (DbException) { return Error("failedToDeleteUser", 500); }
  }
  private static EmailMessage RecoveryMail(string token, string to, string email, IConfiguration config)
  {
    var origin = config["SITE_ORIGIN"];
    if (string.IsNullOrEmpty(origin)) origin = config["APP_ORIGIN"];
    var host = Uri.TryCreate(origin, UriKind.Absolute, out var location) ? location.Host : "localhost";
    var url = string.IsNullOrEmpty(origin) ? "" : $"{origin}/reset-password?token={token}&email={Uri.EscapeDataString(email)}";
    const string key = "user.email.passwordReset";
    var messages = Locales.Load("@molecule/api-locales-user")["en"].Messages;
    string Translate(string part) => messages[key + part].Replace("{{token}}", token).Replace("{{url}}", url).Replace("{{appName}}", config["APP_NAME"] ?? "App");
    return new(config["EMAIL_FROM"] ?? "no-reply@" + host, [to], Translate("Subject"), Translate("Text") + "\n\n" + (url == "" ? "" : Translate("Link")), Translate("Html") + (url == "" ? "" : Translate("HtmlLink")), SubjectKey: key + "Subject", TextKey: key + "Text", HtmlKey: key + "Html");
  }
  private static async Task<IResult> ForgotPassword(JsonElement input, Store store, Bonds bonds, TimeProvider clock, IConfiguration config, ILogger<Recovery> logger)
  {
    var to = Field(input, "email");
    if (string.IsNullOrEmpty(to)) return Error("emailRequired");
    if (bonds.Get<IEmailTransport>("email") is not { } transport) return Error("passwordResetUnavailable", 501);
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
        try { await transport.SendMail(RecoveryMail(token, to, email, config)); }
        catch (Exception) { logger.LogWarning("Password recovery delivery failed"); }
        await Track(bonds, "user.password_reset_requested", account.Id);
      }
      return Results.Ok(new { success = true });
    }
    catch (DbException) { return Error("failedToProcessPasswordReset", 500); }
  }
  private static async Task<IResult> ResetPassword(JsonElement input, Store store, Bonds bonds, Passwords passwords, TimeProvider clock)
  {
    var token = Field(input, "token");
    if (string.IsNullOrEmpty(token)) return Error("tokenRequired");
    var password = Field(input, "password");
    if (CheckPassword(password, "newPasswordRequired") is IResult invalid) return invalid;
    var digest = Digest(token);
    try
    {
      var row = await store.Recoveries.AsNoTracking().SingleOrDefaultAsync(r => r.Digest == digest);
      if (row == null || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(digest), Encoding.UTF8.GetBytes(row.Digest))) return Error("invalidToken", 401);
      var age = clock.GetUtcNow().UtcDateTime - row.Issued;
      if (age < TimeSpan.Zero || age > TimeSpan.FromHours(1)) return Error("invalidToken", 401);
      var hash = await passwords.HashAsync(password!);
      await using (var transaction = await store.Database.BeginTransactionAsync())
      {
        if (await store.Recoveries.Where(r => r.AccountId == row.AccountId && r.Digest == digest).ExecuteDeleteAsync() != 1) return Error("invalidToken", 401);
        if (await store.Accounts.Where(a => a.Id == row.AccountId).ExecuteUpdateAsync(set => set.SetProperty(a => a.PasswordHash, hash)) != 1) return Error("failedToUpdatePassword", 500);
        await store.Sessions.Where(s => s.User.Id == row.AccountId).ExecuteDeleteAsync();
        await transaction.CommitAsync();
      }
      await Track(bonds, "user.password_reset_completed", row.AccountId);
      return Results.Ok(new { success = true });
    }
    catch (DbException) { return Error("failedToUpdatePassword", 500); }
  }
}
