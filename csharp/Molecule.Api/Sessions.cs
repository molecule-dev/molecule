using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;

namespace Molecule.Api;

public sealed class Sessions(Store store, IWebHostEnvironment env, TimeProvider clock, IConfiguration config)
{
  private string Prefix => env.IsDevelopment() ? "" : "__Host-";
  private static string Digest(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

  public async Task<Session?> Resolve(HttpContext context)
  {
    var header = context.Request.Headers.Authorization.ToString();
    var token = header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
        ? header[7..] : context.Request.Cookies[Prefix + "token"];
    if (string.IsNullOrEmpty(token)) return null;
    var digest = Digest(token);
    var now = clock.GetUtcNow().UtcDateTime;
    return await store.Sessions.Include(s => s.User).SingleOrDefaultAsync(s => s.Digest == digest && s.Expires > now);
  }

  private void Cookies(HttpContext context, string token, string sessionId, TimeSpan lifetime)
  {
    var options = new CookieOptions { Path = "/", Secure = !env.IsDevelopment(), HttpOnly = true, SameSite = SameSiteMode.Lax, MaxAge = lifetime };
    context.Response.Cookies.Append(Prefix + "token", token, options);
    context.Response.Cookies.Append(Prefix + "sessionId", sessionId, options);
    options.HttpOnly = false;
    context.Response.Cookies.Append("mol_auth", lifetime == TimeSpan.Zero ? "" : "1", options);
  }

  public async Task<IResult> Start(HttpContext context, Account account, int status)
  {
    var accessToken = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
    var lifetime = TimeSpan.FromSeconds(config.GetValue("JWT_EXPIRES_TIME", 604800));
    var session = new Session { User = account, Digest = Digest(accessToken), Expires = clock.GetUtcNow().UtcDateTime + lifetime };
    store.Sessions.Add(session);
    await store.SaveChangesAsync();
    Cookies(context, accessToken, session.Id.ToString(), lifetime);
    context.Response.Headers.Authorization = "Bearer " + accessToken;
    var user = account.Profile();
    return Results.Json(new { props = user, user, accessToken }, statusCode: status);
  }

  public async Task<IResult> End(HttpContext context, Session session)
  {
    store.Sessions.Remove(session);
    await store.SaveChangesAsync();
    Cookies(context, "", "", TimeSpan.Zero);
    return Results.Ok(new { success = true });
  }
}
