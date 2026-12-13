using System.Text.RegularExpressions;

namespace Molecule.Api;

public sealed class SessionPolicy(IConfiguration config, IWebHostEnvironment host)
{
  private string Prefix => host.IsProduction() ? "__Host-" : "";
  public string Scheme { get; } = Normalize(config["AUTH_SCHEME"]);
  public bool? AllowCookieSession { get; set; }
  private static string Normalize(string? raw)
  {
    var text = raw?.Trim() ?? "";
    return Regex.IsMatch(text, @"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\z") ? text : "Bearer";
  }
  public bool AllowsCookies => AllowCookieSession ?? Scheme.Equals("Bearer", StringComparison.OrdinalIgnoreCase);
  private static string? Origin(string? raw)
  {
    if (!Uri.TryCreate(raw?.Trim(), UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")) return null;
    return uri.Scheme + "://" + uri.IdnHost + ":" + uri.Port;
  }
  private bool AllowWrite(HttpRequest request)
  {
    if (request.Method.ToUpperInvariant() is "" or "GET" or "HEAD" or "OPTIONS") return true;
    var site = request.Headers["Sec-Fetch-Site"].FirstOrDefault()?.Trim().ToLowerInvariant();
    if (site is null or "" or "none" or "same-origin") return true;
    var origin = Origin(request.Headers.Origin.FirstOrDefault());
    return origin != null && new[] { "APP_ORIGIN", "SITE_ORIGIN" }.Any(key => (config[key] ?? "").Split(',').Any(value => Origin(value) == origin));
  }
  public (string? Token, bool FromHeader) ReadWithSource(HttpRequest request)
  {
    var header = request.Headers.Authorization.FirstOrDefault()?.Trim();
    if (header != null && header.IndexOf(' ') is int split && split > 0)
    {
      var scheme = header[..split];
      if (scheme.Equals(Scheme, StringComparison.OrdinalIgnoreCase) || scheme.ToLowerInvariant() is "bearer" or "token")
        return (header[(split + 1)..].Trim(), true);
    }
    return AllowsCookies && AllowWrite(request) ? (request.Cookies[Prefix + "token"], false) : (null, false);
  }
  public string? Read(HttpRequest request) => ReadWithSource(request).Token;
  public void Write(HttpResponse response, string token, string sessionId)
  {
    if (token.Length > 0) response.Headers.Authorization = Scheme + " " + token;
    if (!AllowsCookies) return;
    var options = CookieOptions(token.Length == 0 ? TimeSpan.Zero : TimeSpan.FromDays(7));
    response.Cookies.Append(Prefix + "token", token, options);
    response.Cookies.Append(Prefix + "sessionId", sessionId, options);
    options.HttpOnly = false;
    response.Cookies.Append("mol_auth", token.Length == 0 ? "" : "1", options);
  }
  internal string CookieName(string name) => Prefix + name;
  internal CookieOptions CookieOptions(TimeSpan age)
  {
    var preview = config["MOL_CROSS_SITE_COOKIES"] == "1";
    var options = new CookieOptions { Path = "/", Secure = preview || host.IsProduction(), HttpOnly = true, SameSite = preview ? SameSiteMode.None : SameSiteMode.Lax, MaxAge = age };
    if (preview) options.Extensions.Add("Partitioned");
    return options;
  }
}
