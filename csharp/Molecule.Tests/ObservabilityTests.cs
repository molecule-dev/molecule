using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Tests;

public class ObservabilityTests
{
  private static async Task Compare(string script, List<object> calls)
  {
    var expected = JsonNode.Parse(await Published.Run(script))!.AsArray();
    var observed = JsonSerializer.SerializeToNode(calls, new JsonSerializerOptions(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull })!.AsArray();
    Assert.Equal(expected.Count, observed.Count);
    for (int i = 0; i < expected.Count; i++) Assert.True(JsonNode.DeepEquals(expected[i], observed[i]), $"{i}: expected {expected[i]}, got {observed[i]}");
  }
  [Fact]
  public async Task PublishedLoggerLevelsAndActivityRedaction()
  {
    List<object> calls = [];
    var registry = new Bonds([]);
    string? env = "DEBUG";
    static string Key(Severity level) => level.ToString().ToLowerInvariant();
    ConsoleLogger Sink(string kind) => new((level, args) => calls.Add(new object?[] { kind, Key(level) }.Concat(args).ToArray()));
    var console = Sink("console");
    var forward = registry.GetLogger(console, () => env);
    var logger = new MoleculeLogger(registry, console, () => env);
    var sink = new ConsoleActivity(logger, console);
    var data = new ActivityEvent("1", "email", "sent", "2026-01-01", "hidden", Payload: new { @private = true });
    calls.AddRange([Key(logger.GetLevel()), logger.HasLogger()]);
    env = "warn";
    calls.Add(Key(logger.GetLevel()));
    var levels = Enum.GetValues<Severity>();
    foreach (var level in levels[..^1]) { forward.Write(level, 1); console.Write(level, 2); logger.Write(level, 3); }
    logger.SetLogger(Sink("custom"));
    calls.Add(logger.HasLogger());
    foreach (var minimum in levels)
    {
      logger.SetLevel(minimum);
      foreach (var level in levels[..^1])
      {
        logger.Write(level, Key(minimum), 4);
        forward.Write(level, Key(minimum), 5);
      }
    }
    logger.SetLevel(Severity.Info);
    await sink.RecordAsync(data);
    logger.SetLogger(new ConsoleLogger((_, _) => throw new Exception("test")));
    await sink.RecordAsync(data);
    logger.ResetLogger();
    calls.Add(logger.HasLogger());
    logger.Info("reset"); forward.Debug("bound");
    registry.Unbond("logger"); forward.Debug("unbound");
    env = null;
    foreach (var level in levels[..^1]) forward.Write(level, "unset");
    env = "bogus-level";
    foreach (var level in levels[..^1]) forward.Write(level, "invalid");
    env = "silent";
    foreach (var level in levels) forward.Write(level, "silent");
    env = "trace";
    forward.Trace("dynamic-trace");
    forward.Debug("dynamic-trace");
    forward.Info("dynamic-trace");
    forward.Warn("dynamic-trace");
    forward.Error("dynamic-trace");
    await Compare("logging.mjs", calls);
  }

  private sealed class MinimalEvents(List<object> calls) : IAnalyticsEvents
  {
    public Task Identify(AnalyticsUser item) { calls.Add(new object[] { "minimal-identify", item }); return Task.CompletedTask; }
    public Task Track(AnalyticsEvent item) { calls.Add(new object[] { "minimal-track", item }); return Task.CompletedTask; }
    public Task Page(AnalyticsPage item) { calls.Add(new object[] { "minimal-page", item }); return Task.CompletedTask; }
  }
  private class Basic(List<object> calls) : IAnalytics
  {
    protected List<object> Events => calls;
    public Task Identify(AnalyticsUser item) { calls.Add(new object[] { "identify", item }); return Task.CompletedTask; }
    public Task Track(AnalyticsEvent item) { calls.Add(new object[] { "track", item }); return Task.CompletedTask; }
    public Task Page(AnalyticsPage item) { calls.Add(new object[] { "page", item }); return Task.CompletedTask; }
    public Task TrackAsync(string name, string id, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default) => throw new InvalidOperationException();
  }
  private sealed class Extended(List<object> calls) : Basic(calls), IAnalytics
  {
    public Task Reset() { Events.Add("reset"); return Task.CompletedTask; }
    public Task Flush() { Events.Add("flush"); return Task.CompletedTask; }
    public Task Group(string id, IReadOnlyDictionary<string, object>? traits = null) { Events.Add(new object?[] { id, traits }); return Task.CompletedTask; }
  }
  private sealed class Endpoint(List<object> calls) : HttpMessageHandler
  {
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      Assert.Equal(HttpMethod.Post, request.Method);
      var item = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancel))!.AsObject();
      Assert.EndsWith("Z", item["sentAt"]!.ToString());
      item.Remove("sentAt"); calls.Add(item);
      return new HttpResponseMessage(item["kind"]!.ToString() == "group" ? HttpStatusCode.ServiceUnavailable : HttpStatusCode.OK);
    }
  }
  [Fact]
  public async Task PublishedAnalyticsRoutingAndThrottle()
  {
    List<object> calls = [];
    var registry = new Bonds([]);
    var api = new AnalyticsApi(registry);
    var forward = registry.GetAnalytics();
    static async Task Run(IAnalyticsEvents target)
    {
      await target.Identify(new("id", "dev@example.invalid"));
      await target.Track(new("play", AnonymousId: "anon"));
      await target.Page(new(Path: "/"));
    }
    await Run(forward);
    calls.Add(api.HasProvider());
    calls.Add(Assert.Throws<InvalidOperationException>(() => api.GetProvider()).Message);
    registry.Bond("analytics", new MinimalEvents(calls));
    await Run(forward);
    registry.Unbond("analytics");
    var basic = new Basic(calls);
    api.SetProvider(basic);
    Assert.Same(basic, api.GetProvider());
    calls.Add(api.HasProvider());
    await Run(api); await Run(forward); await api.Reset(); await api.Flush();
    calls.Add((await Assert.ThrowsAsync<InvalidOperationException>(() => api.Group("a"))).Message);
    api.SetProvider(new Extended(calls));
    await api.Reset(); await api.Flush(); await api.Group("group", new Dictionary<string, object> { { "key", 1 } });
    Task Report(object? error) => api.TrackBondFailure("demo", "call", error, new string('x', 503));
    foreach (var error in new object?[] { "a", "b", new { name = "Bad" }, null, new string('z', 600) }) await Report(error);
    api.ResetBondFailureThrottleForTests(); await Report(new string('z', 600));
    using var client = new HttpClient(new Endpoint(calls));
    api.SetProvider(new HttpAnalytics(client, "http://127.0.0.1", onError: e => calls.Add(e.Message)));
    await Run(api); await api.Group("g"); await Run(new HttpAnalytics(client, ""));
    registry.Unbond("analytics"); await Run(forward); calls.Add(api.HasProvider());
    await Compare("analytics.mjs", calls);
  }

  private sealed class ActivityEndpoint(List<object> calls) : HttpMessageHandler
  {
    public HttpStatusCode StatusCode = HttpStatusCode.ServiceUnavailable;
    public bool FailTransport;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      if (FailTransport) throw new HttpRequestException("connection refused");
      Assert.Equal(HttpMethod.Post, request.Method);
      Assert.Equal("application/json", request.Content!.Headers.ContentType?.ToString());
      var appId = request.Headers.TryGetValues("X-Molecule-App-Id", out var values) ? values.Single() : null;
      calls.Add(new object?[] { request.Headers.Authorization?.ToString(), appId, JsonNode.Parse(await request.Content.ReadAsStringAsync(cancel)) });
      return new HttpResponseMessage(StatusCode);
    }
  }
  [Fact]
  public async Task PublishedActivityPost()
  {
    var registry = new Bonds([]);
    var logger = new MoleculeLogger(registry);
    List<object> calls = [];
    logger.SetLevel(Severity.Debug);
    logger.SetLogger(new ConsoleLogger((level, args) => calls.Add(args.Length > 1 ? new object?[] { args[0], args[1] is Exception ? "error" : args[1]?.ToString() } : args[0]!)));
    var endpoint = new ActivityEndpoint(calls);
    using var client = new HttpClient(endpoint);
    var env = new Dictionary<string, string?>
    {
      ["MOLECULE_ACTIVITY_URL"] = "http://127.0.0.1",
      ["MOLECULE_VAULT_TOKEN"] = "env-token",
      ["MOLECULE_APP_ID"] = "env-app"
    };
    string? ReadEnv(string key) => env.GetValueOrDefault(key);
    var item = new ActivityEvent("123", "sms", "captured", "2026-01-01", Payload: new { n = 2 });
    // 1. Explicit url: "" suppresses env URL
    await new HttpActivity(client, logger, new HttpActivitySinkOptions(Url: ""), ReadEnv).RecordAsync(item);
    // 2. Options override env (503 logs warn)
    endpoint.StatusCode = HttpStatusCode.ServiceUnavailable;
    await new HttpActivity(client, logger, new HttpActivitySinkOptions("http://127.0.0.1", "fixture", "test"), ReadEnv).RecordAsync(item);
    // 3. 2xx success logs no warn; explicit empty token/appId omit headers
    endpoint.StatusCode = HttpStatusCode.OK;
    await new HttpActivity(client, logger, new HttpActivitySinkOptions("http://127.0.0.1", "", ""), ReadEnv).RecordAsync(item);
    // 4. Env fallback when options omitted
    await new HttpActivity(client, logger, ReadEnv).RecordAsync(item);
    // 5. Env fallback with missing token/appId omits headers
    env.Remove("MOLECULE_VAULT_TOKEN");
    env.Remove("MOLECULE_APP_ID");
    await new HttpActivity(client, logger, ReadEnv).RecordAsync(item);
    // 6. Transport failure logs warn and never throws
    endpoint.FailTransport = true;
    await new HttpActivity(client, logger, new HttpActivitySinkOptions(Url: "http://127.0.0.1"), ReadEnv).RecordAsync(item);
    var secrets = new Secrets(registry, new InstalledBonds(["@molecule/api-activity-http"]));
    var definition = secrets.GetSecretDefinition("MOLECULE_ACTIVITY_URL")!;
    Assert.Null(secrets.GetSecretDefinition("DOPPLER_TOKEN"));
    calls.Add(new { key = definition.Key, description = definition.Description, required = definition.Required });
    var expected = JsonNode.Parse(await Published.Run("activity-http.mjs"));
    var observed = JsonSerializer.SerializeToNode(calls);
    Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }
}
