using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class CorsMiddleware(MiddlewareFlavor flavor, IConfiguration config)
{
  public HttpMiddleware Default()
  {
    var defaults = new CorsDefaults(flavor == MiddlewareFlavor.Hono ? new ConfigurationBuilder().Build() : config);
    return Create(new JsonObject { ["origin"] = JsonSerializer.SerializeToNode(defaults.Origins), ["credentials"] = true, ["exposedHeaders"] = defaults.ExposedHeaders }, defaults.Allows);
  }
  public HttpMiddleware Create(JsonObject options, Func<string, bool>? allow = null)
  {
    var origin = options.ContainsKey("origin") ? options["origin"] : JsonValue.Create("*");
    var credentials = options["credentials"]?.GetValueKind() == JsonValueKind.True;
    var reflect = origin?.GetValueKind() == JsonValueKind.True;
    var fixedOrigin = origin?.GetValueKind() == JsonValueKind.String ? origin.ToString() : null;
    if (flavor != MiddlewareFlavor.Express && credentials && (reflect || fixedOrigin == "*")) throw new ArgumentException("Credentialed CORS requires an explicit origin allowlist.");
    static string? Join(JsonNode? n) => n is JsonArray values ? string.Join(',', values.Select(item => item?.ToString())) : n?.ToString();
    var methods = Join(options["methods"]) ?? "GET,HEAD,PUT,PATCH,POST,DELETE";
    var exposed = Join(options["exposedHeaders"]);
    var headers = Join(options["allowedHeaders"] ?? options["headers"]);
    var maxAge = Join(options["maxAge"]);
    return async (ctx, next) =>
    {
      var request = ctx.Request;
      var response = ctx.Response;
      var current = request.Headers.Origin.FirstOrDefault();
      if (origin == null || origin.GetValueKind() == JsonValueKind.False || fixedOrigin == "") { await next(ctx); return; }
      void Vary(string name)
      {
        var value = response.Headers.Vary.ToString();
        var items = value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        if (items.Contains("*") || items.Contains(name, StringComparer.OrdinalIgnoreCase)) return;
        response.Headers.Vary = value.Length == 0 ? name : value + ", " + name;
      }
      var allowed = fixedOrigin;
      if (current != null && fixedOrigin == null && (allow?.Invoke(current) ?? (reflect || origin is JsonArray origins && origins.Any(o => o?.ToString() == current)))) allowed = current;
      if (!string.IsNullOrEmpty(allowed)) response.Headers.AccessControlAllowOrigin = allowed;
      if (fixedOrigin != "*") Vary("Origin");
      if (credentials) response.Headers.AccessControlAllowCredentials = "true";
      if (!string.IsNullOrEmpty(exposed)) response.Headers.AccessControlExposeHeaders = exposed;
      if (HttpMethods.IsOptions(request.Method))
      {
        if (methods.Length != 0) response.Headers.AccessControlAllowMethods = methods;
        var requested = headers;
        if (requested == null) { requested = request.Headers.AccessControlRequestHeaders.ToString(); Vary("Access-Control-Request-Headers"); }
        if (requested.Length != 0) response.Headers.AccessControlAllowHeaders = requested;
        if (!string.IsNullOrEmpty(maxAge)) response.Headers.AccessControlMaxAge = maxAge;
        if (options["preflightContinue"]?.GetValueKind() != JsonValueKind.True)
        {
          response.StatusCode = options["optionsSuccessStatus"]?.GetValue<int>() ?? 204;
          response.ContentLength = 0;
          await response.CompleteAsync();
          return;
        }
      }
      await next(ctx);
    };
  }
}
