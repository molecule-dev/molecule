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

  public async Task<IResult> Start(HttpContext context, Account account, int status, bool oauthOnly = false)
  {
    var issued = clock.GetUtcNow();
    var seconds = config.GetValue("JWT_EXPIRES_TIME", 604800);
    var expires = issued.AddSeconds(seconds == 0 ? 604800 : seconds);
    var claims = new SessionClaims(Guid.NewGuid(), account.Id, Guid.NewGuid());
    var accessToken = bonds.Require<ISessionTokens>("jwt").Sign(claims, issued, expires);
    var session = new Session { Id = claims.DeviceId, User = account, Digest = Digest(accessToken), Expires = expires.UtcDateTime };
    store.Sessions.Add(session);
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
