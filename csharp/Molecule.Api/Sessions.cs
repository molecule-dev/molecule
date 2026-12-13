using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed class Sessions(Store store, SessionPolicy policy, TimeProvider clock, IConfiguration config, Bonds bonds)
{
  internal static readonly object AuthTokenKey = new();
  private static string Digest(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

  public async Task<Session?> Resolve(HttpContext context)
  {
    var (token, fromHeader) = policy.ReadWithSource(context.Request);
    if (string.IsNullOrEmpty(token)) return null;
    var claims = await bonds.Require<ISessionTokens>("jwt").VerifyAsync(token);
    if (claims == null) return null;
    var digest = Digest(token);
    var now = clock.GetUtcNow().UtcDateTime;
    var session = await store.Sessions.Include(s => s.User).SingleOrDefaultAsync(s => s.Id == claims.DeviceId && s.User.Id == claims.UserId && s.Digest == digest && s.Expires > now);
    if (session == null) return null;
    if (bonds.Get<IDeviceService>("device") is { } deviceService)
    {
      try
      {
        if (!await deviceService.Exists(session.Id)) return null;
      }
      catch (Exception)
      {
        // Best-effort: fail-open on transient lookup errors, matching TS authorization.ts.
      }
    }
    if (fromHeader) context.Items[AuthTokenKey] = token;
    else context.Items.Remove(AuthTokenKey);
    return session;
  }

  internal async Task<(string AccessToken, Guid DeviceId)> Issue(HttpContext context, Account account, string? deviceName = null)
  {
    var issued = clock.GetUtcNow();
    var seconds = config.GetValue("JWT_EXPIRES_TIME", 604800);
    var expires = issued.AddSeconds(seconds == 0 ? 604800 : seconds);
    var installed = (config.GetSection("injected").Get<string[]>() ?? []).Contains("@molecule/api-resource-device");
    var deviceService = bonds.Get<IDeviceService>("device");
    if (store.Entry(account).State == EntityState.Added)
      await store.SaveChangesAsync();
    Guid deviceId;
    bool emitRegistered = false;
    if ((installed || deviceService != null) && !string.IsNullOrEmpty(deviceName))
    {
      if (deviceService != null)
      {
        deviceId = await deviceService.CreateOrUpdate(account.Id, deviceName) ?? throw new InvalidOperationException("Failed to create session device.");
      }
      else
      {
        var existing = await store.Devices.FirstOrDefaultAsync(d => d.UserId == account.Id && d.Name == deviceName);
        if (existing != null)
        {
          deviceId = existing.Id;
          existing.UpdatedAt = issued.UtcDateTime;
        }
        else
        {
          deviceId = Guid.NewGuid();
          store.Devices.Add(new AccountDevice { Id = deviceId, UserId = account.Id, Name = deviceName, CreatedAt = issued.UtcDateTime, UpdatedAt = issued.UtcDateTime });
          emitRegistered = true;
        }
      }
    }
    else
    {
      // A missing name is a display fallback, never an identity shared by unrelated browsers.
      deviceId = Guid.NewGuid();
      if (installed || deviceService != null)
      {
        store.Devices.Add(new AccountDevice { Id = deviceId, UserId = account.Id, Name = "Unknown", CreatedAt = issued.UtcDateTime, UpdatedAt = issued.UtcDateTime });
        emitRegistered = true;
      }
    }
    var claims = new SessionClaims(Guid.NewGuid(), account.Id, deviceId);
    var accessToken = bonds.Require<ISessionTokens>("jwt").Sign(claims, issued, expires);
    var session = await store.Sessions.SingleOrDefaultAsync(s => s.Id == deviceId && s.User.Id == account.Id);
    if (session == null)
    {
      store.Sessions.Add(new Session { Id = deviceId, User = account, Digest = Digest(accessToken), Expires = expires.UtcDateTime });
    }
    else
    {
      session.Digest = Digest(accessToken);
      session.Expires = expires.UtcDateTime;
    }
    await store.SaveChangesAsync();
    if (emitRegistered)
    {
      try { await bonds.GetAnalytics().Track(new("device.registered", new Dictionary<string, object> { { "deviceId", deviceId.ToString() } }, UserId: account.Id.ToString())); }
      catch (Exception) { }
    }
    policy.Write(context.Response, accessToken, claims.Id.ToString());
    return (accessToken, deviceId);
  }

  public async Task<IResult> Start(HttpContext context, Account account, int status, bool oauthOnly = false, string? deviceName = null)
  {
    var (accessToken, _) = await Issue(context, account, deviceName);
    var user = account.Profile();
    if (oauthOnly) return Results.Ok(new { props = user });
    return Results.Json(new { props = user, user, accessToken }, statusCode: status);
  }

  public async Task<IResult> End(HttpContext context, Session session)
  {
    store.Sessions.Remove(session);
    await store.SaveChangesAsync();
    if (bonds.Get<IDeviceService>("device") is { } deviceService)
      await deviceService.Delete(session.Id);
    else
      await store.Devices.Where(d => d.Id == session.Id).ExecuteDeleteAsync();
    policy.Write(context.Response, "", "");
    return Results.Ok(new { success = true });
  }
}
