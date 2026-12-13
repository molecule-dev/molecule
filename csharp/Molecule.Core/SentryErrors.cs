using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Sentry;

namespace Molecule.Core;

public sealed class SentryErrors : IErrorTrackingProvider, IDisposable
{
  readonly Func<string, string?> get;
  readonly Lazy<SentryClient> lazy;
  readonly System.Runtime.CompilerServices.ConditionalWeakTable<SentryEvent, SentryUser> explicitUsers = new();
  readonly Lock userGate = new();
  JsonObject? currentUser;

  public SentryErrors(
    Func<string, string?>? settings = null,
    ILogSink? log = null,
    Action<SentryOptions>? configure = null,
    Func<SentryEvent, SentryEvent?>? beforeSend = null,
    Func<HttpMessageHandler>? createHttpMessageHandler = null)
  {
    get = settings ?? Environment.GetEnvironmentVariable;
    lazy = new(() =>
    {
      string? env = get("SENTRY_ENVIRONMENT");
      var options = new SentryOptions
      {
        Dsn = get("SENTRY_DSN"),
        Environment = string.IsNullOrEmpty(env) ? get("NODE_ENV") : env,
        TracesSampleRate = Rate(get("SENTRY_TRACES_SAMPLE_RATE"), log),
      };
      if (createHttpMessageHandler != null) options.CreateHttpMessageHandler = createHttpMessageHandler;
      configure?.Invoke(options);
      // The .NET SDK inserts an installation ID for anonymous events.
      options.IsEnvironmentUser = false;
      options.SetBeforeSend(e =>
      {
        if (explicitUsers.TryGetValue(e, out var value)) e.User = value;
        return beforeSend == null ? e : beforeSend(e);
      });
      return new SentryClient(options);
    });
  }

  public static double? Rate(string? raw, ILogSink? log = null)
  {
    if (string.IsNullOrEmpty(raw)) return null;
    if (raw.Trim().Length == 0) return 0;
    if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out double value) && value >= 0 && value <= 1) return value;
    log?.Write(Severity.Warn, $"error-tracking: SENTRY_TRACES_SAMPLE_RATE must be a number between 0 and 1 — got \"{raw}\"; tracing disabled.");
    return null;
  }

  SentryClient? Client => string.IsNullOrEmpty(get("SENTRY_DSN")) ? null : lazy.Value;

  public void SetUser(JsonObject? value)
  {
    if (Client == null) return;
    lock (userGate) currentUser = value?.DeepClone().AsObject();
  }

  public string? CaptureException(object? error, JsonObject? context = null) => Capture(null, error as Exception ?? new Exception(error?.ToString()), null, context);
  public string? CaptureMessage(string message, string? level = null, JsonObject? context = null) => Capture(message, null, level ?? "info", context);

  string? Capture(string? message, Exception? exception, string? level, JsonObject? context)
  {
    if (Client is not { } client) return null;
    var e = exception == null ? new SentryEvent { Message = new SentryMessage { Formatted = message }, Level = Enum.Parse<SentryLevel>(level!, true) } : new SentryEvent(exception);
    JsonObject? scopedUser;
    lock (userGate) scopedUser = currentUser;
    if ((context?["user"] as JsonObject ?? scopedUser) is JsonObject u)
      e.User = new SentryUser { Id = u["id"]?.ToString(), Username = u["username"]?.ToString(), Email = u["email"]?.ToString(), IpAddress = u["ipAddress"]?.ToString() };
    if (context?["tags"] is JsonObject tags) foreach (var (key, value) in tags) e.SetTag(key, value?.GetValueKind() == JsonValueKind.String ? value.ToString() : value?.ToJsonString() ?? "null");
    if (context?["extra"] is JsonObject extra) foreach (var (key, value) in extra) e.SetExtra(key, value?.Deserialize<JsonElement>());
    if (context?["request"] is JsonObject request) e.SetExtra("request", request.Deserialize<JsonElement>());
    explicitUsers.Add(e, new SentryUser { Id = e.User.Id, Email = e.User.Email, Username = e.User.Username, IpAddress = e.User.IpAddress });
    var id = client.CaptureEvent(e);
    return id == SentryId.Empty ? null : id.ToString();
  }

  public async Task<bool> Flush(int? timeoutMs = null)
  {
    if (!lazy.IsValueCreated) return true;
    var timeout = TimeSpan.FromMilliseconds(Math.Max(0, timeoutMs ?? 2000));
    try
    {
      await lazy.Value.FlushAsync(timeout + TimeSpan.FromSeconds(10)).WaitAsync(timeout);
      return true;
    }
    catch (TimeoutException)
    {
      return false;
    }
  }

  public void Dispose() { if (lazy.IsValueCreated) lazy.Value.Dispose(); }
}
