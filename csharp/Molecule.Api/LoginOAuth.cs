using System.Net;
using System.Net.Sockets;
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
  private const int AvatarFetchTimeoutMs = 5000;
  private const int MaxAvatarBytes = ((MaxAvatarLength - 64) * 3) / 4;
  private const int MaxAvatarRedirects = 3;
  private static readonly Regex AvatarImageType = new(@"^image/(png|jpe?g|gif|webp|avif)(\s*;.*)?$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

  private static bool IsSafeAvatarUrl(Uri uri)
  {
    if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return false;
    var host = uri.Host.Trim('[', ']').ToLowerInvariant();
    if (host.Length == 0 || host == "localhost" || host.EndsWith(".localhost", StringComparison.Ordinal)) return false;
    if (host.EndsWith(".local", StringComparison.Ordinal) || host.EndsWith(".internal", StringComparison.Ordinal) || host.EndsWith(".home.arpa", StringComparison.Ordinal)) return false;
    return true;
  }

  internal static async Task<string?> FetchAvatarDataUriAsync(string url, CancellationToken cancel = default)
  {
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(AvatarFetchTimeoutMs);
    try
    {
      if (!Uri.TryCreate(url, UriKind.Absolute, out var target)) return null;
      for (int hop = 0; ; hop++)
      {
        if (!IsSafeAvatarUrl(target)) return null;
        var host = target.Host.Trim('[', ']');
        var resolved = await Uptime.ResolvePublicAddress(host);
        if (resolved == null || !IPAddress.TryParse(resolved.Address, out var pinnedIp)) return null;

        var port = target.IsDefaultPort ? 443 : target.Port;
        using var handler = new SocketsHttpHandler
        {
          AllowAutoRedirect = false,
          ConnectCallback = async (_, ct) =>
          {
            var socket = new Socket(pinnedIp.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
            try
            {
              await socket.ConnectAsync(new IPEndPoint(pinnedIp, port), ct);
              return new NetworkStream(socket, ownsSocket: true);
            }
            catch
            {
              socket.Dispose();
              throw;
            }
          }
        };
        using var client = new HttpClient(handler);
        using var response = await client.GetAsync(target, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        var code = (int)response.StatusCode;
        if (code is 301 or 302 or 303 or 307 or 308)
        {
          var location = response.Headers.Location;
          if (location == null || hop >= MaxAvatarRedirects) return null;
          target = location.IsAbsoluteUri ? location : new Uri(target, location);
          continue;
        }
        if (code is < 200 or >= 300) return null;

        var mediaType = response.Content.Headers.ContentType?.ToString() ?? "";
        var match = AvatarImageType.Match(mediaType);
        if (!match.Success) return null;

        if (response.Content.Headers.ContentLength is { } declared && declared > MaxAvatarBytes) return null;

        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
        using var buffer = new MemoryStream();
        var chunk = new byte[8192];
        int total = 0;
        int read;
        while ((read = await stream.ReadAsync(chunk, timeout.Token)) > 0)
        {
          total += read;
          if (total > MaxAvatarBytes) return null;
          buffer.Write(chunk, 0, read);
        }
        if (total == 0) return null;

        var mime = "image/" + match.Groups[1].Value.ToLowerInvariant();
        var dataUri = $"data:{mime};base64,{Convert.ToBase64String(buffer.ToArray())}";
        return dataUri.Length <= MaxAvatarLength ? dataUri : null;
      }
    }
    catch (Exception)
    {
      return null;
    }
  }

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

  private static async Task<IResult> LoginOAuth(HttpContext http, SessionPolicy policy, IConfiguration config, Store store, Bonds bonds, Sessions sessions, RateLimits limits)
  {
    var (ok, body) = await ReadJsonBodyAsync(http);
    if (!ok) return Error(http, "badRequest");
    if (await LimitAuth(http, limits, null, null) is { } limited) return limited;
    if (Field(body, "server") is not { Length: > 0 } server || Field(body, "code") is not { Length: > 0 } code) return Error(http, "badRequest");
    if (config["OAUTH_REQUIRE_STATE"] != "false")
    {
      var cookie = ConsumeCookie(http, policy, "oauth_state");
      if (string.IsNullOrEmpty(cookie) || Field(body, "state") is not { Length: > 0 } state || !CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(cookie), Encoding.UTF8.GetBytes(state))) return Error(http, "oauthStateMismatch", 403);
    }
    var verifier = ConsumeCookie(http, policy, "oauth_verifier") ?? Field(body, "codeVerifier");
    if (bonds.Get<IOAuthVerifier>("oauth-verify", server) is not { } oauth)
      return Error(http, "oauthServerNotConfigured", 400, values: new Dictionary<string, string> { ["server"] = server });
    try
    {
      var path = RedirectPath(ConsumeCookie(http, policy, "oauth_redirect"));
      var profile = await oauth.Verify(code, verifier, config["APP_ORIGIN"] is { Length: > 0 } origin ? origin + path : null);
      if (profile?["oauthId"]?.ToString() is not { Length: > 0 } subject || profile["oauthServer"]?.ToString() != server)
      {
        await Track(bonds, "user.login_failed", null, new Dictionary<string, object> { ["reason"] = "oauth_verification_failed", ["provider"] = server });
        return Error(http, "oauthVerificationFailed", 403);
      }
      var email = profile["email"]?.ToString().Trim().ToLowerInvariant();
      if (email == "") email = null;
      bool verified = email != null && profile["emailVerified"]?.GetValueKind() == JsonValueKind.True;
      var display = Limited(profile["name"]?.ToString() ?? email?.Split('@')[0]);
      var bioRaw = profile["bio"]?.GetValueKind() == JsonValueKind.String ? profile["bio"]!.ToString() : null;
      var bio = !string.IsNullOrEmpty(bioRaw) ? Limited(bioRaw, MaxBioLength) : null;
      var rawAvatar = profile["avatar"]?.GetValueKind() == JsonValueKind.String ? profile["avatar"]!.ToString() : null;
      var fetchedAvatar = !string.IsNullOrEmpty(rawAvatar) ? await FetchAvatarDataUriAsync(rawAvatar, http.RequestAborted) : null;
      var oauthDataCreate = profile["oauthData"] is JsonObject oauthObj ? oauthObj.ToJsonString() : null;
      var oauthDataUpdate = profile["oauthData"] is { } rawOAuthData ? rawOAuthData.ToJsonString() : null;
      var deviceName = Field(body, "deviceName");

      await using var tx = await store.Database.BeginTransactionAsync(System.Data.IsolationLevel.Serializable);
      var account = await store.Accounts.SingleOrDefaultAsync(a => a.Identity != null && a.Identity.Server == server && a.Identity.Subject == subject);
      bool claimed = false;
      bool created = false;
      if (account == null)
      {
        if (email != null) account = await store.Accounts.SingleOrDefaultAsync(a => a.Email == email);
        if (account != null)
        {
          if (!verified || account.EmailVerified == true || account.Identity?.EmailVerified == true)
          {
            await Track(bonds, "user.login_failed", null, new Dictionary<string, object> { ["reason"] = "oauth_email_collision", ["provider"] = server });
            return Error(http, "oauthEmailCollision", 409);
          }
          claimed = true;
          account.PasswordHash = "";
          account.TwoFactorEnabled = false;
          account.EmailVerified = true;
          if (oauthDataUpdate != null) account.OAuthData = oauthDataUpdate;
          await store.Factors.Where(f => f.AccountId == account.Id).ExecuteDeleteAsync();
          await store.Recoveries.Where(r => r.AccountId == account.Id).ExecuteDeleteAsync();
          await store.Sessions.Where(s => s.User.Id == account.Id).ExecuteDeleteAsync();
        }
        else
        {
          created = true;
          account = new Account
          {
            Email = email,
            EmailVerified = verified,
            Name = display,
            Bio = bio,
            Avatar = fetchedAvatar,
            OAuthData = oauthDataCreate
          };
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
        if (bio != null) account.Identity.Bio ??= bio;
      }
      else
      {
        if (verified)
        {
          if (account.Email == null && !await store.Accounts.AnyAsync(a => a.Email == email))
          {
            account.Email = email;
            account.EmailVerified = true;
            account.Identity!.EmailVerified = true;
          }
          else if (account.Email == email)
          {
            account.EmailVerified = true;
            account.Identity!.EmailVerified = true;
          }
        }
        if (oauthDataUpdate != null) account.OAuthData = oauthDataUpdate;
      }
      if (account.TwoFactorEnabled == true) return Error(http, "twoFactorRequiresPassword", 403);
      if (string.IsNullOrEmpty(account.Name)) account.Name = display;
      if (string.IsNullOrEmpty(account.Bio) && string.IsNullOrEmpty(account.Identity!.Bio) && bio != null)
      {
        account.Bio = bio;
        account.Identity!.Bio = bio;
      }
      if (string.IsNullOrEmpty(account.Avatar) && fetchedAvatar != null) account.Avatar = fetchedAvatar;
      account.UpdatedAt = DateTime.UtcNow;
      await store.SaveChangesAsync();
      await tx.CommitAsync();

      if (claimed)
      {
        if (bonds.Get<IDeviceService>("device") is { } deviceService)
        {
          try { await deviceService.DeleteByUserId(account.Id); }
          catch (Exception) { /* Squatted sessions were already cleared in the transaction. */ }
        }
        await Track(bonds, "user.oauth_linked", account.Id, new Dictionary<string, object>
        {
          ["provider"] = server,
          ["reason"] = "verified_email_claimed_unverified_account"
        });
      }
      if (created)
      {
        await Track(bonds, "user.signup", account.Id, new Dictionary<string, object>
        {
          ["method"] = "oauth",
          ["provider"] = server
        });
        await Identify(bonds, account.Id, email, display);
      }
      else
      {
        await Track(bonds, "user.login", account.Id, new Dictionary<string, object>
        {
          ["method"] = "oauth",
          ["provider"] = server
        });
      }
      return await sessions.Start(http, account, 200, oauthOnly: true, deviceName: deviceName);
    }
    catch (Exception) { return Error(http, "oauthLoginFailed", 500); }
  }
}
