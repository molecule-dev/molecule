using System.Security.Cryptography;
using System.Text;
using Molecule.Core;
using Microsoft.EntityFrameworkCore;

namespace Molecule.Api;

public sealed class Sessions(Store store, SessionPolicy policy, TimeProvider clock, IConfiguration config, Bonds bonds)
{
  private static string Digest(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

  public async Task<Session?> Resolve(HttpContext context)
  {
    var token = policy.Read(context.Request);
    if (string.IsNullOrEmpty(token)) return null;
    var claims = await bonds.Require<ISessionTokens>("jwt").VerifyAsync(token);
    if (claims == null) return null;
    var digest = Digest(token);
    var now = clock.GetUtcNow().UtcDateTime;
    return await store.Sessions.Include(s => s.User).SingleOrDefaultAsync(s => s.Id == claims.DeviceId && s.User.Id == claims.UserId && s.Digest == digest && s.Expires > now);
  }

  public async Task<IResult> Start(HttpContext context, Account account, int status, bool oauthOnly = false, string? deviceName = null)
  {
    var issued = clock.GetUtcNow();
    var seconds = config.GetValue("JWT_EXPIRES_TIME", 604800);
    var expires = issued.AddSeconds(seconds == 0 ? 604800 : seconds);
    var installed = (config.GetSection("injected").Get<string[]>() ?? []).Contains("@molecule/api-resource-device");
    var name = string.IsNullOrEmpty(deviceName) ? "Unknown" : deviceName;
    // A missing name is a display fallback, never an identity shared by unrelated browsers.
    var device = installed && !string.IsNullOrEmpty(deviceName) ? await store.Devices.FirstOrDefaultAsync(d => d.UserId == account.Id && d.Name == name) : null;
    var claims = new SessionClaims(Guid.NewGuid(), account.Id, device?.Id ?? Guid.NewGuid());
    var accessToken = bonds.Require<ISessionTokens>("jwt").Sign(claims, issued, expires);
    if (device == null)
    {
      store.Sessions.Add(new Session { Id = claims.DeviceId, User = account, Digest = Digest(accessToken), Expires = expires.UtcDateTime });
      if (installed) store.Devices.Add(new AccountDevice { Id = claims.DeviceId, UserId = account.Id, Name = name, CreatedAt = issued.UtcDateTime, UpdatedAt = issued.UtcDateTime });
    }
    else
    {
      var session = await store.Sessions.SingleAsync(s => s.Id == device.Id && s.User.Id == account.Id);
      session.Digest = Digest(accessToken);
      session.Expires = expires.UtcDateTime;
      device.UpdatedAt = issued.UtcDateTime;
    }
    await store.SaveChangesAsync();
    policy.Write(context.Response, accessToken, claims.Id.ToString());
    var user = account.Profile();
    if (oauthOnly) return Results.Ok(new { props = user });
    return Results.Json(new { props = user, user, accessToken }, statusCode: status);
  }

  public async Task<IResult> End(HttpContext context, Session session)
  {
    store.Sessions.Remove(session);
    await store.SaveChangesAsync();
    policy.Write(context.Response, "", "");
    return Results.Ok(new { success = true });
  }
}
