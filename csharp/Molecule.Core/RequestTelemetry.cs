using Microsoft.AspNetCore.Http;

namespace Molecule.Core;

public interface IRequestLog
{
  void Write(string level, string message, IReadOnlyDictionary<string, object> fields);
}

public sealed record RequestLogOptions(
  IReadOnlyList<string>? ExcludePaths = null,
  IReadOnlyDictionary<string, object>? BaseFields = null,
  Func<HttpContext, IReadOnlyDictionary<string, object>>? ResolveFields = null);

public sealed class RequestTelemetry(Bonds bonds, TimeProvider clock)
{
  private void Write(string level, string message, IReadOnlyDictionary<string, object> fields)
  {
    if (bonds.Get<IRequestLog>("logger") is { } sink) sink.Write(level, message, fields);
    else if (level != "debug") Console.Error.WriteLine(System.Text.Json.JsonSerializer.Serialize(fields));
  }
  public HttpMiddleware CreateRequestLoggingMiddleware(RequestLogOptions? options = null) => Create(options ?? new(), false);
  public HttpMiddleware CreateAnalyticsMiddleware(IReadOnlyList<string>? excludePaths = null) => Create(new(excludePaths), true);

  private HttpMiddleware Create(RequestLogOptions options, bool analytics)
  {
    var excluded = options.ExcludePaths ?? ["/health"];
    return (context, next) =>
    {
      var path = context.Request.Path.Value ?? "";
      if (excluded.Contains(path)) return next(context);
      var start = clock.GetUtcNow();
      context.Response.OnCompleted(async () =>
      {
        var status = context.Response.StatusCode;
        var method = context.Request.Method;
        Dictionary<string, object> fields = new()
        {
          ["method"] = string.IsNullOrEmpty(method) ? "UNKNOWN" : method,
          ["path"] = path,
          ["status"] = status,
          ["duration_ms"] = clock.GetUtcNow().ToUnixTimeMilliseconds() - start.ToUnixTimeMilliseconds()
        };
        if (analytics)
        {
          try
          {
            if (bonds.Get<IAnalytics>("analytics") is { } sink) await sink.TrackAsync("api.request", "", fields);
          }
          catch (Exception error)
          {
            Write("debug", "api.request analytics track failed", new Dictionary<string, object> { ["error"] = error, ["method"] = method, ["path"] = path });
          }
          return;
        }
        fields["event"] = "http.request";
        if (options.BaseFields != null) foreach (var pair in options.BaseFields) fields[pair.Key] = pair.Value;
        if (options.ResolveFields != null)
        {
          try { foreach (var pair in options.ResolveFields(context)) fields[pair.Key] = pair.Value; }
          catch (Exception) { /* Optional logging enrichment cannot fail a response. */ }
        }
        Write(status >= 500 ? "error" : status >= 400 ? "warn" : "info", "http.request", fields);
      });
      return next(context);
    };
  }
}
