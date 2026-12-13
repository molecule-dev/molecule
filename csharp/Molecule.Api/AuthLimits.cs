using Molecule.Core;
using System.Text.Json;
namespace Molecule.Api;

public static partial class Users
{
  public static async Task<IResult?> LimitAuth(HttpContext http, RateLimits limits, string? username, string? email, string? id = null)
  {
    if (!limits.HasProvider()) return null;
    var scope = http.Request.Path.Value?.TrimEnd('/').EndsWith("/verify-two-factor", StringComparison.OrdinalIgnoreCase) == true ? "2fa" : id == null ? "auth" : "credential-change";
    var ip = http.Connection.RemoteIpAddress?.ToString() ?? "unknown";
    var results = new List<LimitResult> { await limits.Consume($"auth:{scope}:ip:{ip}", 1, new(900000, 60)) };
    email = email?.Trim().ToLowerInvariant();
    string?[] identities = id != null ? [id] : [string.IsNullOrWhiteSpace(username) ? email : username.Trim(), email];
    foreach (var account in identities.Where(a => !string.IsNullOrEmpty(a)).Distinct())
      results.Add(await limits.Consume($"auth:{scope}:acct:{account!.ToLowerInvariant()}", 1, new(900000, scope == "2fa" ? 5 : 10)));
    results.MinBy(r => r.Remaining)!.SetHeaders(http.Response);
    if (results.Where(r => !r.Allowed).MaxBy(r => r.RetryAfter) is not { } limited) return null;
    http.Response.Headers.RetryAfter = (limited.RetryAfter ?? 1).ToString();
    return Results.Json(new { error = "Too many attempts. Please wait and try again.", errorKey = "user.error.tooManyRequests" }, statusCode: 429);
  }
  private static async ValueTask<object?> Throttle(EndpointFilterInvocationContext ctx, EndpointFilterDelegate next)
  {
    var http = ctx.HttpContext;
    var credentials = ctx.Arguments.OfType<Credentials>().FirstOrDefault();
    var body = ctx.Arguments.OfType<JsonElement>().FirstOrDefault();
    var result = await LimitAuth(http, http.RequestServices.GetRequiredService<RateLimits>(), credentials?.Username ?? Field(body, "username"), credentials?.Email ?? Field(body, "email"), http.Request.RouteValues["id"]?.ToString());
    return result ?? await next(ctx);
  }
}
