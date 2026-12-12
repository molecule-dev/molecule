using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed class OAuthIdentity
{
  [System.ComponentModel.DataAnnotations.Key]
  public Guid AccountId { get; set; }
  public required string Server { get; set; }
  public required string Subject { get; set; }
  public bool EmailVerified { get; set; }
  public string? Bio { get; set; }
}
public sealed partial class Store
{
  public DbSet<OAuthIdentity> Identities => Set<OAuthIdentity>();
  private async Task EnsureIdentities()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
 CREATE TABLE IF NOT EXISTS "Identities" ("AccountId" TEXT PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,
 "Server" TEXT NOT NULL,"Subject" TEXT NOT NULL,"EmailVerified" INTEGER NOT NULL,"Bio" TEXT, UNIQUE("Server","Subject"));
 """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
 CREATE TABLE IF NOT EXISTS "Identities" ("AccountId" uuid PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,
 "Server" text NOT NULL,"Subject" text NOT NULL,"EmailVerified" boolean NOT NULL,"Bio" text, UNIQUE("Server","Subject"));
 """);
  }
}
public static partial class Users
{
  private static string? ConsumeCookie(HttpContext http, SessionPolicy policy, string name)
  {
    var key = policy.CookieName(name);
    var options = policy.CookieOptions(TimeSpan.Zero);
    options.HttpOnly = false;
    options.Expires = DateTimeOffset.UnixEpoch;
    options.MaxAge = null;
    http.Response.Cookies.Append(key, "", options);
    http.Response.Cookies.Append(name, "", new CookieOptions { Path = "/", Expires = DateTimeOffset.UnixEpoch });
    return http.Request.Cookies[key];
  }
  private static async Task<IResult> LoginOAuth(JsonElement body, HttpContext http, SessionPolicy policy, IConfiguration config, Store store, Bonds bonds, Sessions sessions)
  {
    if (Field(body, "server") is not { Length: > 0 } server || Field(body, "code") is not { Length: > 0 } code) return Error("badRequest");
    if (config["OAUTH_REQUIRE_STATE"] != "false")
    {
      var cookie = ConsumeCookie(http, policy, "oauth_state");
      if (string.IsNullOrEmpty(cookie) || Field(body, "state") is not { Length: > 0 } state || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(cookie), Encoding.UTF8.GetBytes(state))) return Error("oauthStateMismatch", 403);
    }
    var verifier = ConsumeCookie(http, policy, "oauth_verifier") ?? Field(body, "codeVerifier");
    if (bonds.Get<IOAuthVerifier>("oauth-verify", server) is not { } oauth) return MissingOAuth(server, 400);
    try
    {
      var path = RedirectPath(ConsumeCookie(http, policy, "oauth_redirect"));
      var profile = await oauth.Verify(code, verifier, config["APP_ORIGIN"] is { Length: > 0 } origin ? origin + path : null);
      if (profile?["oauthId"]?.ToString() is not { Length: > 0 } subject || profile["oauthServer"]?.ToString() != server) return Error("oauthVerificationFailed", 403);
      var email = profile["email"]?.ToString().Trim().ToLowerInvariant();
      if (email == "") email = null;
      bool verified = email != null && profile["emailVerified"]?.GetValueKind() == JsonValueKind.True;
      var display = Limited(profile["name"]?.ToString() ?? email?.Split('@')[0]);
      var bio = Limited(profile["bio"]?.ToString(), 1000);
      await using var tx = await store.Database.BeginTransactionAsync(System.Data.IsolationLevel.Serializable);
      var account = await store.Accounts.SingleOrDefaultAsync(a => a.Identity != null && a.Identity.Server == server && a.Identity.Subject == subject);
      bool claimed = false;
      if (account == null)
      {
        if (email != null) account = await store.Accounts.SingleOrDefaultAsync(a => a.Email == email);
        if (account != null)
        {
          if (!verified || account.Identity?.EmailVerified == true) return Error("oauthEmailCollision", 409);
          claimed = true;
          account.PasswordHash = "";
          account.TwoFactorEnabled = false;
          await store.Factors.Where(f => f.AccountId == account.Id).ExecuteDeleteAsync();
          await store.Recoveries.Where(r => r.AccountId == account.Id).ExecuteDeleteAsync();
          await store.Sessions.Where(s => s.User.Id == account.Id).ExecuteDeleteAsync();
        }
        else
        {
          account = new Account { Email = email };
          static string Clean(string raw) => Limited(Regex.Replace(Regex.Replace(raw, "[^A-Za-z0-9_.-]", ""), "^[^A-Za-z0-9]+", ""))!;
          var candidate = Clean(profile["username"]?.ToString().Split('@')[0] ?? "");
          if (candidate == "") candidate = Clean(subject);
          if (candidate == "") candidate = "user" + account.Id.ToString()[..8];
          var username = candidate;
          for (int attempt = 1; attempt <= 20 && await store.Accounts.AnyAsync(a => a.Username == username); attempt++)
          {
            var suffix = attempt <= 10 ? (attempt + 1).ToString() : account.Id.ToString()[..8] + attempt;
            username = Limited(candidate, 255 - suffix.Length) + suffix;
          }
          account.Username = username;
          store.Accounts.Add(account);
        }
        account.Identity ??= new OAuthIdentity { AccountId = account.Id, Server = server, Subject = subject };
        account.Identity.Server = server;
        account.Identity.Subject = subject;
        account.Identity.EmailVerified = verified;
      }
      else if (verified)
      {
        if (account.Email == null && !await store.Accounts.AnyAsync(a => a.Email == email)) account.Email = email;
        if (account.Email == email) account.Identity!.EmailVerified = true;
      }
      if (account.TwoFactorEnabled == true) return Error("twoFactorRequiresPassword", 403);
      account.Name ??= display;
      account.Identity!.Bio ??= bio;
      account.UpdatedAt = DateTime.UtcNow;
      await store.SaveChangesAsync();
      await tx.CommitAsync();
      if (claimed) await Track(bonds, "user.oauth_linked", account.Id);
      return await sessions.Start(http, account, 200, oauthOnly: true);
    }
    catch (Exception) { return Error("oauthLoginFailed", 500); }
  }
}
