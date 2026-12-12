using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

public delegate Task HttpMiddleware(HttpContext context, RequestDelegate next);
public delegate HttpMiddleware ParserFactory(params object?[] arguments);

/// <summary>Intercept requests through the currently bonded implementation, including after a swap.</summary>
public sealed class MiddlewareSlot(Bonds bonds, string category, string label, string factoryLabel, string factory = "factory")
{
  private string Key => "middleware:" + category;
  private string Missing(string kind) => $"No {kind} has been bonded. Install a {label} bond (e.g., @molecule/api-middleware-{category}-express).";
  public void Set(HttpMiddleware handler) => bonds.Bond(Key, handler);
  public bool Has() => bonds.IsBonded(Key);
  public HttpMiddleware Get() => bonds.Get<HttpMiddleware>(Key) ?? throw new InvalidOperationException(Missing(label + " implementation"));
  public Task Invoke(HttpContext context, RequestDelegate next) => Get()(context, next);
  public void SetFactory(ParserFactory create) => bonds.Bond(Key + ":" + factory, create);
  public ParserFactory? GetFactory() => bonds.Get<ParserFactory>(Key + ":" + factory);
  public HttpMiddleware Create(params object?[] args) => (GetFactory() ?? throw new InvalidOperationException(Missing(factoryLabel + " factory")))(args);
}

public sealed class HttpParsers(Bonds bonds)
{
  public MiddlewareSlot Cookies { get; } = new(bonds, "cookie-parser", "cookie parser", "cookie parser");
  public MiddlewareSlot Json { get; } = new(bonds, "body-parser", "body parser", "JSON parser", "json-factory");
  public MiddlewareSlot Cors { get; } = new(bonds, "cors", "CORS", "CORS");
  public const int DefaultMaxFileBytes = 10 * 1024 * 1024;
  public const int DefaultMaxFields = 20;
  public const int DefaultMaxFieldBytes = 64 * 1024;
  private const string UploadKey = "middleware:body-parser:upload-factory";
  private static readonly object Files = new();
  public void SetUploadParserFactory(ParserFactory create) => bonds.Bond(UploadKey, create);
  public ParserFactory? GetUploadParserFactory() => bonds.Get<ParserFactory>(UploadKey);
  public HttpMiddleware CreateUploadParser(object options)
  {
    HttpMiddleware? handler = null;
    var gate = new Lock();
    return (context, next) =>
    {
      lock (gate)
      {
        if (handler == null)
        {
          var factory = GetUploadParserFactory();
          if (factory == null) throw new InvalidOperationException("No upload parser factory has been bonded. Install a body parser bond (e.g., @molecule/api-middleware-body-parser-express) and call setUploadParserFactory().");
          handler = factory(options);
        }
      }
      return handler(context, next);
    };
  }
  public static void SetParsedUploads<T>(HttpContext context, string field, IReadOnlyList<T> files) where T : class
  {
    if (context.Items[Files] is not Dictionary<string, IReadOnlyList<object>> fields)
      context.Items[Files] = fields = new();
    fields[field] = files;
  }
  public static IReadOnlyList<T> GetParsedUploads<T>(HttpContext? context, string? field = null) where T : class
  {
    if (context?.Items[Files] is not Dictionary<string, IReadOnlyList<object>> fields) return [];
    return (field == null ? fields.Values.SelectMany(items => items) : fields.GetValueOrDefault(field) ?? []).Cast<T>().ToArray();
  }
}

public sealed class CorsDefaults
{
  public static IReadOnlyList<string> CapacitorOrigins { get; } = Array.AsReadOnly(new[] { "capacitor://localhost", "https://localhost", "capacitor-electron://-" });
  public bool Credentials => true;
  public string ExposedHeaders => "authorization, set-authorization";
  public IReadOnlyList<string> Origins { get; }
  private readonly bool development;
  public bool Allows(string origin) => Origins.Contains(origin, StringComparer.Ordinal) ||
    (development && Regex.IsMatch(origin, @"^https?://(localhost|127\.0\.0\.1)(:[0-9]+)?\z", RegexOptions.NonBacktracking));

  public CorsDefaults(IConfiguration config)
  {
    development = config["NODE_ENV"] is "development" or "test";
    List<string> origins = [CapacitorOrigins[0], CapacitorOrigins[2]];
    if (config["CAPACITOR_ANDROID"] is "true" or "1")
    {
      var host = config["CAPACITOR_ANDROID_HOSTNAME"]?.Trim() ?? "";
      origins.Add("https://" + (Regex.IsMatch(host, @"^[a-zA-Z0-9.-]+\z") ? host : "localhost"));
    }
    foreach (var key in new[] { "APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL" })
      foreach (var raw in (config[key] ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
      {
        if (Uri.TryCreate(raw, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
          origins.Add(uri.Scheme + "://" + uri.IdnHost + (uri.IsDefaultPort ? "" : ":" + uri.Port));
        else origins.Add(raw);
      }
    if (config["APP_URL_SCHEME"] is { Length: > 0 } scheme) origins.Add(scheme + "://-");
    Origins = origins.Distinct(StringComparer.Ordinal).ToArray();
  }
}
