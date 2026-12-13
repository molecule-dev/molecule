using Microsoft.AspNetCore.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public enum MiddlewareFlavor { Express, Hono, Fastify, NestJs }
public sealed record ParsedCookies(JsonObject Cookies, JsonObject SignedCookies, bool HasKey);
public sealed class CookieParser(MiddlewareFlavor flavor, TimeProvider? clock = null)
{
  static readonly object Key = new();
  static readonly UTF8Encoding Strict = new(false, true);
  public static ParsedCookies? Get(HttpContext context) => context.Items[Key] as ParsedCookies;
  static string Mac(string value, string secret) => Convert.ToBase64String(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(value))).TrimEnd('=');
  public static string SignCookie(string value, string secret) => "s:" + value + "." + Mac(value, secret);
  public static string? UnsignCookie(string signed, IEnumerable<string> keys)
  {
    var dot = signed.LastIndexOf('.');
    if (dot < 0 || signed.Length - dot != 44) return null;
    var text = signed[..dot];
    var signature = Encoding.UTF8.GetBytes(signed[(dot + 1)..]);
    foreach (var key in keys) if (CryptographicOperations.FixedTimeEquals(signature, Encoding.UTF8.GetBytes(Mac(text, key)))) return text;
    return null;
  }
  static JsonNode JsonCookie(string value)
  {
    if (value.StartsWith("j:", StringComparison.Ordinal))
    {
      try
      {
        if (JsonNode.Parse(value[2..]) is { } parsed && parsed.GetValueKind() switch
        {
          JsonValueKind.False => false,
          JsonValueKind.String => parsed.ToString().Length > 0,
          JsonValueKind.Number => parsed.GetValue<double>() != 0,
          _ => true
        }) return parsed;
      }
      catch (JsonException) { }
    }
    return JsonValue.Create(value)!;
  }
  static string Decode(string raw)
  {
    if (!raw.Contains('%')) return raw;
    var bytes = Encoding.UTF8.GetBytes(raw);
    int n = 0;
    for (var i = 0; i < bytes.Length; i++)
    {
      if (bytes[i] != '%') { bytes[n++] = bytes[i]; continue; }
      if (i + 2 >= bytes.Length || !byte.TryParse(bytes.AsSpan(i + 1, 2), System.Globalization.NumberStyles.AllowHexSpecifier, null, out var octet)) return raw;
      bytes[n++] = octet; i += 2;
    }
    try { return Strict.GetString(bytes, 0, n); } catch (DecoderFallbackException) { return raw; }
  }
  public HttpMiddleware Create(string[]? secrets = null, Func<string, string>? decode = null)
  {
    var keys = secrets?.ToArray() ?? [];
    if (secrets != null && (keys.Length == 0 || keys.Any(string.IsNullOrEmpty))) throw new ArgumentException("Cookie signing secrets must be nonempty" + (flavor == MiddlewareFlavor.Express ? "" : "."));
    return async (ctx, next) =>
    {
      if (Get(ctx) != null) { await next(ctx); return; }
      var values = new ParsedCookies(new(), new(), keys.Length != 0);
      var header = string.Join("; ", ctx.Request.Headers.Cookie.ToArray());
      foreach (var pair in header.Split(';'))
      {
        var separator = pair.IndexOf('=');
        if (separator < 0) continue;
        var name = pair[..separator].Trim(' ', '\t');
        if (values.Cookies.ContainsKey(name) || values.SignedCookies.ContainsKey(name)) continue;
        var value = pair[(separator + 1)..].Trim(' ', '\t');
        if (flavor == MiddlewareFlavor.Express && value.StartsWith('"') && value.EndsWith('"')) value = value.Length > 1 ? value[1..^1] : "";
        try { value = (decode ?? Decode)(value); } catch (Exception) when (flavor == MiddlewareFlavor.Express) { }
        if (keys.Length != 0 && value.StartsWith("s:", StringComparison.Ordinal))
        {
          var unsigned = UnsignCookie(value[2..], keys);
          values.SignedCookies[name] = unsigned == null ? JsonValue.Create(false) : JsonCookie(unsigned);
        }
        else values.Cookies[name] = JsonCookie(value);
      }
      ctx.Items[Key] = values;
      await next(ctx);
    };
  }
  internal static string Encode(string value) => Uri.EscapeDataString(value).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
  public string SerializeCookie(string name, string value, JsonObject options, string? secret = null, Func<string, string>? encode = null)
  {
    bool Flag(string key) => options[key]?.GetValueKind() == JsonValueKind.True;
    if (Flag("signed"))
    {
      if (string.IsNullOrEmpty(secret)) throw new InvalidOperationException("Signed cookies require a configured cookie signing secret.");
      value = SignCookie(value, secret);
    }
    if (!Regex.IsMatch(name, @"\A[\x21-\x3a\x3c\x3e-\x7e]+\z")) throw new ArgumentException("cookie name is invalid: " + name);
    var encoded = (encode ?? Encode)(value);
    if (!Regex.IsMatch(encoded, @"\A[\x21-\x3a\x3c-\x7e]*\z")) throw new ArgumentException("cookie value is invalid: " + value);
    List<string> parts = [name + "=" + encoded];
    DateTimeOffset? expires = options["expires"]?.Deserialize<DateTimeOffset>();
    if (options["maxAge"] is { } max)
    {
      var ms = max.Deserialize<double>();
      parts.Add(FormattableString.Invariant($"Max-Age={Math.Floor(ms / 1000)}"));
      expires = (clock ?? TimeProvider.System).GetUtcNow().AddMilliseconds(ms);
    }
    if (options["domain"]?.ToString() is { Length: > 0 } domain)
    {
      if (!Regex.IsMatch(domain, @"\A[.]?[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?([.][a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\z", RegexOptions.NonBacktracking)) throw new ArgumentException("cookie domain is invalid: " + domain);
      parts.Add("Domain=" + domain);
    }
    var path = options.ContainsKey("path") ? options["path"]?.ToString() : "/";
    if (!string.IsNullOrEmpty(path))
    {
      if (!Regex.IsMatch(path, @"\A[\x20-\x3a\x3d-\x7e]*\z")) throw new ArgumentException("cookie path is invalid: " + path);
      parts.Add("Path=" + path);
    }
    if (expires != null) parts.Add("Expires=" + expires.Value.ToString("R", System.Globalization.CultureInfo.InvariantCulture));
    if (Flag("httpOnly")) parts.Add("HttpOnly");
    if (Flag("secure")) parts.Add("Secure");
    if (Flag("partitioned")) parts.Add("Partitioned");
    if (options["priority"]?.ToString() is { Length: > 0 } priority) parts.Add("Priority=" + (priority.ToLowerInvariant() switch { "low" => "Low", "medium" => "Medium", "high" => "High", _ => throw new ArgumentException("cookie priority is invalid: " + priority) }));
    if (options["sameSite"] is { } same && same.GetValueKind() != JsonValueKind.False) parts.Add("SameSite=" + (Flag("sameSite") ? "Strict" : same.ToString().ToLowerInvariant() switch { "strict" => "Strict", "lax" => "Lax", "none" => "None", _ => throw new ArgumentException("cookie sameSite is invalid: " + same) }));
    return string.Join("; ", parts);
  }
}
