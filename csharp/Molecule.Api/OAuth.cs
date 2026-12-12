using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using Molecule.Core;

namespace Molecule.Api;

public static partial class Users
{
  private static string RedirectPath(string? value) => value != null && value.StartsWith('/') && !value.StartsWith("//", StringComparison.Ordinal) && !value.Contains('\\') ? value : "";
  private static IResult MissingOAuth(string provider, int status)
  {
    const string errorKey = "user.error.oauthServerNotConfigured";
    var error = Locales.Load("@molecule/api-locales-user")["en"].Messages.GetValueOrDefault(errorKey, errorKey).Replace("{{server}}", provider);
    return Results.Json(new { error, errorKey }, statusCode: status);
  }
  private static IResult AuthorizeOAuth(string provider, Bonds bonds, SessionPolicy policy, IConfiguration config, HttpContext http)
  {
    var oauth = bonds.Get<IOAuthAuthorization>("oauth", provider);
    if (oauth == null) return MissingOAuth(provider, 404);
    var state = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
    var verifier = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
    var challenge = WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));
    var paths = http.Request.Query["redirect_to"];
    var path = RedirectPath(paths.Count == 1 ? paths[0] : null);
    var cookies = policy.CookieOptions(TimeSpan.FromMinutes(5));
    foreach (var (key, value) in new[] { ("oauth_state", state), ("oauth_verifier", verifier), ("oauth_redirect", path) })
      http.Response.Cookies.Append(policy.CookieName(key), value, cookies);
    var url = oauth.GetAuthorizeUrl(state, config["APP_ORIGIN"] is { Length: > 0 } origin ? origin + path : null, challenge, "S256");
    return string.IsNullOrEmpty(url) ? MissingOAuth(provider, 503) : Results.Redirect(url);
  }
}
