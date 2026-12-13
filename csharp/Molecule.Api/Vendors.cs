using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Core;
using Fields = System.Collections.Generic.IReadOnlyDictionary<string, object>;

namespace Molecule.Api;

internal static class Settings
{
  public static string Required(this IConfiguration config, string name) =>
      config[name] is { Length: > 0 } value ? value : throw new InvalidOperationException($"Missing {name}.");
}

internal static class AnalyticsProperties
{
  public static Dictionary<string, object> Merge(Fields? additional, params (string Name, object? Value)[] input)
  {
    Dictionary<string, object> fields = [];
    foreach (var (name, value) in input) if (value != null) fields[name] = value;
    if (additional != null) foreach (var pair in additional) fields[pair.Key] = pair.Value;
    return fields;
  }

  public static void WarnMissingKey(string packageName, string keyName, Secrets? secrets, ILogSink? logger)
  {
    var registry = secrets ?? new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    var message = $"[analytics] {registry.ConfigNotConfiguredError(keyName, "analytics").Message}";
    if (logger is not null) logger.Write(Severity.Warn, message);
    else Console.Error.WriteLine(message);
  }
}

public sealed record PostHogOptions(
  string? ApiKey = null,
  string? Host = null,
  int? FlushAt = null,
  int? FlushInterval = null,
  string? GroupType = null);

public sealed class PostHog : IAnalytics, IDisposable, IAsyncDisposable
{
  private const string DefaultHost = "https://us.i.posthog.com";
  private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private readonly HttpClient http;
  private readonly string apiKey;
  private readonly string host;
  private readonly int flushAt;
  private readonly int flushInterval;
  private readonly string groupType;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private readonly List<Dictionary<string, object?>> queue = [];
  private ITimer? flushTimer;
  private bool isShutdown;

  [ActivatorUtilitiesConstructor]
  public PostHog(HttpClient http, IConfiguration config, Secrets? secrets = null, ILogSink? logger = null, TimeProvider? clock = null)
    : this(
      http,
      new PostHogOptions(
        ApiKey: config["POSTHOG_API_KEY"],
        Host: config["POSTHOG_HOST"],
        FlushAt: int.TryParse(config["POSTHOG_FLUSH_AT"], out var fa) ? fa : null,
        FlushInterval: int.TryParse(config["POSTHOG_FLUSH_INTERVAL"], out var fi) ? fi : null,
        GroupType: config["POSTHOG_GROUP_TYPE"]),
      secrets,
      logger,
      clock,
      k => config[k])
  {
  }

  public PostHog(
    HttpClient http,
    PostHogOptions? options = null,
    Secrets? secrets = null,
    ILogSink? logger = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    apiKey = options?.ApiKey ?? readEnv("POSTHOG_API_KEY") ?? "";
    var rawHost = options?.Host ?? readEnv("POSTHOG_HOST");
    host = string.IsNullOrWhiteSpace(rawHost) ? DefaultHost : rawHost.Trim();
    flushAt = Math.Max(1, options?.FlushAt ?? 20);
    flushInterval = options?.FlushInterval ?? 10000;
    var rawGroup = options?.GroupType ?? readEnv("POSTHOG_GROUP_TYPE");
    groupType = string.IsNullOrWhiteSpace(rawGroup) ? "company" : rawGroup;
    this.clock = clock ?? TimeProvider.System;
    if (string.IsNullOrEmpty(apiKey))
      AnalyticsProperties.WarnMissingKey("@molecule/api-analytics-posthog", "POSTHOG_API_KEY", secrets, logger);
  }

  public string Host => host;
  public int FlushAt => flushAt;
  public int FlushInterval => flushInterval;

  private async Task Enqueue(string name, string id, Fields? properties, DateTimeOffset? timestamp = null, CancellationToken cancel = default)
  {
    if (string.IsNullOrEmpty(apiKey)) return;
    bool shouldFlush;
    lock (gate)
    {
      if (isShutdown) return;
      var item = new Dictionary<string, object?>
      {
        ["event"] = name,
        ["distinct_id"] = id,
        ["properties"] = properties ?? new Dictionary<string, object>(),
        ["timestamp"] = (timestamp ?? clock.GetUtcNow()).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
      };
      queue.Add(item);
      shouldFlush = queue.Count >= flushAt;
      if (!shouldFlush && flushInterval > 0 && flushTimer is null)
      {
        flushTimer = clock.CreateTimer(_ => _ = FlushSafe(), null, TimeSpan.FromMilliseconds(flushInterval), Timeout.InfiniteTimeSpan);
      }
    }
    if (shouldFlush) await FlushAsync(cancel);
  }

  private async Task FlushSafe()
  {
    try { await FlushAsync(CancellationToken.None); }
    catch (Exception) { /* Background timer flush must not crash the process. */ }
  }

  private async Task FlushAsync(CancellationToken cancel)
  {
    if (string.IsNullOrEmpty(apiKey)) return;
    Dictionary<string, object?>[] batch;
    lock (gate)
    {
      flushTimer?.Dispose();
      flushTimer = null;
      if (queue.Count == 0) return;
      batch = [.. queue];
      queue.Clear();
    }
    var endpoint = new Uri(new Uri(host.TrimEnd('/') + "/"), "batch/");
    using var response = await http.PostAsJsonAsync(endpoint, new
    {
      api_key = apiKey,
      batch,
      sent_at = clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
    }, Json, cancel);
    response.EnsureSuccessStatusCode();
  }

  public Task Identify(AnalyticsUser user) => Enqueue("$identify", user.UserId, new Dictionary<string, object>
  {
    ["$set"] = AnalyticsProperties.Merge(user.Traits, ("email", user.Email), ("name", user.Name))
  });

  public Task TrackAsync(string name, string userId, Fields properties, CancellationToken cancel = default) => Enqueue(name, userId, properties, cancel: cancel);
  public Task Track(AnalyticsEvent item) => Enqueue(item.Name, item.UserId ?? item.AnonymousId ?? "anonymous", item.Properties, item.Timestamp);
  public Task Page(AnalyticsPage page) => Enqueue("$pageview", page.UserId ?? page.AnonymousId ?? "anonymous", AnalyticsProperties.Merge(page.Properties,
    ("$current_url", page.Url), ("$pathname", page.Path), ("$referrer", page.Referrer), ("page_name", page.Name), ("page_category", page.Category)));
  public Task Group(string groupId, Fields? traits = null) => Enqueue("$groupidentify", $"${groupType}_{groupId}", AnalyticsProperties.Merge(null,
    ("$group_type", groupType), ("$group_key", groupId), ("$group_set", traits ?? new Dictionary<string, object>())));
  public Task Reset() => Task.CompletedTask;
  public Task Flush() => FlushAsync(CancellationToken.None);

  public async Task Shutdown()
  {
    lock (gate)
    {
      isShutdown = true;
      flushTimer?.Dispose();
      flushTimer = null;
    }
    await FlushAsync(CancellationToken.None);
  }

  public void Dispose()
  {
    lock (gate)
    {
      isShutdown = true;
      flushTimer?.Dispose();
      flushTimer = null;
    }
  }

  public async ValueTask DisposeAsync() => await Shutdown();
}

public sealed record MixpanelOptions(
  string? Token = null,
  string? Host = null,
  string? Protocol = null,
  string? GroupType = null,
  bool Debug = false);

public sealed class Mixpanel : IAnalytics
{
  private readonly HttpClient http;
  private readonly string token;
  private readonly string host;
  private readonly string protocol;
  private readonly string groupType;
  private readonly bool debug;

  [ActivatorUtilitiesConstructor]
  public Mixpanel(HttpClient http, IConfiguration config, Secrets? secrets = null, ILogSink? logger = null)
    : this(
      http,
      new MixpanelOptions(
        Token: config["MIXPANEL_TOKEN"],
        Host: config["MIXPANEL_HOST"],
        Protocol: config["MIXPANEL_PROTOCOL"],
        GroupType: config["MIXPANEL_GROUP_TYPE"],
        Debug: string.Equals(config["MIXPANEL_DEBUG"], "true", StringComparison.OrdinalIgnoreCase)),
      secrets,
      logger,
      k => config[k])
  {
  }

  public Mixpanel(
    HttpClient http,
    MixpanelOptions? options = null,
    Secrets? secrets = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    token = options?.Token ?? readEnv("MIXPANEL_TOKEN") ?? "";
    var rawHost = options?.Host ?? readEnv("MIXPANEL_HOST");
    host = string.IsNullOrWhiteSpace(rawHost) ? "api.mixpanel.com" : rawHost.Trim();
    var rawProtocol = options?.Protocol ?? readEnv("MIXPANEL_PROTOCOL");
    protocol = string.IsNullOrWhiteSpace(rawProtocol) ? "https" : rawProtocol.Trim().TrimEnd(':');
    var rawGroup = options?.GroupType ?? readEnv("MIXPANEL_GROUP_TYPE");
    groupType = string.IsNullOrWhiteSpace(rawGroup) ? "company" : rawGroup;
    debug = options?.Debug ?? false;
    if (string.IsNullOrEmpty(token))
      AnalyticsProperties.WarnMissingKey("@molecule/api-analytics-mixpanel", "MIXPANEL_TOKEN", secrets, logger);
  }

  public string Host => host;
  public string Protocol => protocol;
  public bool Debug => debug;

  private Uri BuildEndpoint(string route)
  {
    var trimmedHost = host.TrimEnd('/');
    var baseUri = trimmedHost.Contains("://", StringComparison.Ordinal)
      ? trimmedHost
      : $"{protocol}://{trimmedHost}";
    return new Uri($"{baseUri}/{route.TrimStart('/')}?strict=1");
  }

  private async Task Send(string route, object data, CancellationToken cancel = default)
  {
    if (string.IsNullOrEmpty(token)) return;
    using var response = await http.PostAsJsonAsync(BuildEndpoint(route), new[] { data }, cancel);
    response.EnsureSuccessStatusCode();
    var body = (await response.Content.ReadAsStringAsync(cancel)).Trim();
    if (body == "0")
      throw new InvalidOperationException("Mixpanel Server Error: 0");
    if (body.StartsWith('{'))
    {
      try
      {
        var doc = JsonNode.Parse(body) as JsonObject;
        if (doc?["status"] is JsonValue val && val.TryGetValue<int>(out var status) && status == 0)
          throw new InvalidOperationException($"Mixpanel Server Error: {body}");
      }
      catch (JsonException) { /* non-JSON body ignored */ }
    }
  }

  public Task Identify(AnalyticsUser user) => Send("engage", new Dictionary<string, object?>
  {
    ["$token"] = token,
    ["$distinct_id"] = user.UserId,
    ["$set"] = AnalyticsProperties.Merge(user.Traits, ("$email", user.Email), ("$name", user.Name))
  });

  public Task Group(string groupId, Fields? traits = null) => Send("groups", new Dictionary<string, object?>
  {
    ["$token"] = token,
    ["$group_key"] = groupType,
    ["$group_id"] = groupId,
    ["$set"] = traits ?? new Dictionary<string, object>()
  });

  private Task Event(AnalyticsEvent item, CancellationToken cancel = default)
  {
    var properties = AnalyticsProperties.Merge(item.Properties, ("distinct_id", item.UserId ?? item.AnonymousId), ("time", item.Timestamp?.ToUnixTimeSeconds()));
    properties["token"] = token;
    return Send("track", new { @event = item.Name, properties }, cancel);
  }

  public Task TrackAsync(string name, string userId, Fields properties, CancellationToken cancel = default) => Event(new(name, properties, UserId: userId), cancel);
  public Task Track(AnalyticsEvent item) => Event(item);
  public Task Page(AnalyticsPage page) => Event(new("Page View", AnalyticsProperties.Merge(page.Properties,
    ("page_name", page.Name), ("page_category", page.Category), ("page_url", page.Url), ("page_path", page.Path), ("page_referrer", page.Referrer)), UserId: page.UserId, AnonymousId: page.AnonymousId));
}
