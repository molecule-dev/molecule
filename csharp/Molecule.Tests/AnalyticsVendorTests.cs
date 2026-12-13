using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class AnalyticsVendorTests
{
  private sealed class RecordingSink : ILogSink
  {
    public List<(Severity Level, string Message)> Entries { get; } = [];
    public void Write(Severity level, object?[] args) =>
      Entries.Add((level, string.Join(' ', args.Select(a => a?.ToString() ?? ""))));
  }

  [Fact]
  public async Task PublishedEventProperties()
  {
    var expected = JsonNode.Parse(await Published.Run("analytics-vendors.mjs"))!;

    var received = new ConcurrentQueue<(string Path, string Query, JsonNode Payload)>();
    var replyBody = "1";
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      using var reader = new StreamReader(http.Request.Body);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      received.Enqueue((http.Request.Path.Value ?? "", http.Request.QueryString.Value ?? "", JsonNode.Parse(body)!));
      http.Response.ContentType = "application/json";
      await http.Response.WriteAsync(replyBody, http.RequestAborted);
    });
    await server.StartAsync();
    var serverUri = new Uri(server.Urls.Single());
    var hostPort = $"{serverUri.Host}:{serverUri.Port}";

    using var client = new HttpClient();
    static void Same(JsonNode? a, JsonNode? b) => Assert.True(JsonNode.DeepEquals(a, b), $"{a} versus {b}");

    // Missing credentials: log ONE actionable warning and no-op (never throw, zero HTTP calls)
    var mpWarnSink = new RecordingSink();
    var disabledMp = new Mixpanel(client, new MixpanelOptions(Token: "", Host: hostPort, Protocol: "http"), logger: mpWarnSink, env: _ => null);
    Assert.Equal(expected["mpMissingWarn"]!.GetValue<string>(), Assert.Single(mpWarnSink.Entries, e => e.Level == Severity.Warn).Message);
    await disabledMp.Track(new("no"));
    await disabledMp.Identify(new("u"));
    await disabledMp.Page(new(Name: "p"));
    await disabledMp.Group("g");
    await ((IAnalytics)disabledMp).Flush();

    var phWarnSink = new RecordingSink();
    using var disabledPh = new PostHog(client, new PostHogOptions(ApiKey: "", Host: serverUri.ToString().TrimEnd('/')), logger: phWarnSink, env: _ => null);
    Assert.Equal(expected["phMissingWarn"]!.GetValue<string>(), Assert.Single(phWarnSink.Entries, e => e.Level == Severity.Warn).Message);
    await disabledPh.Track(new("no"));
    await disabledPh.Identify(new("u"));
    await disabledPh.Page(new(Name: "p"));
    await disabledPh.Group("g");
    await disabledPh.Flush();
    await disabledPh.Shutdown();
    Assert.Empty(received);

    // Defaults + empty POSTHOG_HOST fallback
    var mpDefaults = new Mixpanel(client, new MixpanelOptions(Token: "tok"), env: _ => null);
    Assert.Equal("api.mixpanel.com", mpDefaults.Host);
    Assert.Equal("https", mpDefaults.Protocol);
    Assert.False(mpDefaults.Debug);

    using var phDefaults = new PostHog(client, new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["POSTHOG_API_KEY"] = "tok",
      ["POSTHOG_HOST"] = "",
    }).Build());
    Assert.Equal("https://us.i.posthog.com", phDefaults.Host);
    Assert.Equal(20, phDefaults.FlushAt);
    Assert.Equal(10000, phDefaults.FlushInterval);

    // Real loopback HTTP delivery: Mixpanel (including host:port)
    IAnalytics mp = new Mixpanel(client, new MixpanelOptions(Token: "fixture", Host: hostPort, Protocol: "http", GroupType: "team"));
    await mp.Identify(new("abc", "a@example.invalid", "Alice", new Dictionary<string, object> { { "tier", 1 } }));
    await mp.Track(new("test", new Dictionary<string, object> { { "x", true } }, DateTimeOffset.FromUnixTimeMilliseconds(1234567890123), AnonymousId: "anon"));
    await mp.Track(new("test2", new Dictionary<string, object> { { "x", false } }, UserId: "abc", AnonymousId: "ignore"));
    await mp.Track(new("empty"));
    await mp.Page(new(null, "anon", "home", "test", "https://example.invalid/", "/", "source", new Dictionary<string, object> { { "page_name", "custom" } }));
    await mp.Group("org", new Dictionary<string, object> { { "plan", "free" } });
    await mp.Group("none");
    await mp.Flush();

    var mpExpected = expected["mixpanelWire"]!.AsArray();
    Assert.Equal(mpExpected.Count, received.Count);
    for (int i = 0; i < mpExpected.Count; i++)
    {
      Assert.True(received.TryDequeue(out var req));
      Assert.Equal(mpExpected[i]!["path"]!.GetValue<string>(), req.Path);
      Assert.Equal("?strict=1", req.Query);
      var item = Assert.Single(req.Payload.AsArray())!;
      Same(mpExpected[i]!["data"], item);
    }

    // Mixpanel HTTP 200 body "0" and { status: 0, error } error checks
    replyBody = "0";
    Assert.Equal(expected["mpErrZero"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => mp.Track(new("fail0")))).Message);
    replyBody = "{\"status\":0,\"error\":\"bad token\"}";
    Assert.Equal(expected["mpErrJson"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => mp.Track(new("failJson")))).Message);
    replyBody = "1";
    while (received.TryDequeue(out _)) { }

    // Real loopback HTTP delivery: PostHog (/batch/, batching, Flush, Shutdown)
    await using (var ph = new PostHog(client, new PostHogOptions(ApiKey: "fixture", Host: serverUri.ToString().TrimEnd('/'), GroupType: "team", FlushAt: 20, FlushInterval: 10000)))
    {
      await ph.Identify(new("abc", "a@example.invalid", "Alice", new Dictionary<string, object> { { "tier", 1 } }));
      await ph.Track(new("test", new Dictionary<string, object> { { "x", true } }, DateTimeOffset.FromUnixTimeMilliseconds(1234567890123), AnonymousId: "anon"));
      await ph.Track(new("test2", new Dictionary<string, object> { { "x", false } }, UserId: "abc", AnonymousId: "ignore"));
      await ph.Track(new("empty"));
      await ph.Page(new(null, "anon", "home", "test", "https://example.invalid/", "/", "source", new Dictionary<string, object> { { "page_name", "custom" } }));
      await ph.Group("org", new Dictionary<string, object> { { "plan", "free" } });
      await ph.Group("none");
      await ph.Reset();
      Assert.Equal(expected["phRequestsBeforeFlush"]!.GetValue<int>(), received.Count);
      await ph.Flush();
    }

    Assert.True(received.TryDequeue(out var phReq));
    Assert.Empty(received);
    Assert.Equal(expected["posthogPath"]!.GetValue<string>(), phReq.Path);
    Assert.Equal(expected["posthogApiKey"]!.GetValue<string>(), phReq.Payload["api_key"]!.GetValue<string>());
    Assert.False(string.IsNullOrEmpty(phReq.Payload["sent_at"]?.GetValue<string>()));
    var actualBatch = phReq.Payload["batch"]!.AsArray();
    var expectedBatch = expected["posthogBatch"]!.AsArray();
    Assert.Equal(expectedBatch.Count, actualBatch.Count);
    for (int i = 0; i < expectedBatch.Count; i++)
    {
      var expItem = expectedBatch[i]!;
      var actItem = actualBatch[i]!;
      Assert.Equal(expItem["event"]!.GetValue<string>(), actItem["event"]!.GetValue<string>());
      Assert.Equal(expItem["distinct_id"]!.GetValue<string>(), actItem["distinct_id"]!.GetValue<string>());
      Same(expItem["properties"], actItem["properties"]);
      if (expItem["hasExplicitTimestamp"] is JsonNode ts)
        Assert.Equal(ts.GetValue<string>(), actItem["timestamp"]!.GetValue<string>());
    }

    // PostHog FlushAt threshold auto-flush + Shutdown draining remaining events
    using (var phAuto = new PostHog(client, new PostHogOptions(ApiKey: "fixture", Host: serverUri.ToString().TrimEnd('/'), FlushAt: 2, FlushInterval: 60000)))
    {
      await phAuto.Track(new("b1", UserId: "u1"));
      Assert.Empty(received);
      await phAuto.Track(new("b2", UserId: "u2"));
      Assert.True(received.TryDequeue(out var autoReq));
      var autoEvents = autoReq.Payload["batch"]!.AsArray().Select(e => e!["event"]!.GetValue<string>()).ToArray();
      Assert.Equal(expected["phAutoEvents"]!.AsArray().Select(e => e!.GetValue<string>()).ToArray(), autoEvents);

      await phAuto.Track(new("b3", UserId: "u3"));
      Assert.Empty(received);
      await phAuto.Shutdown();
      Assert.True(received.TryDequeue(out var shutdownReq));
      Assert.Equal("b3", Assert.Single(shutdownReq.Payload["batch"]!.AsArray())!["event"]!.GetValue<string>());
      await phAuto.Track(new("ignored-after-shutdown", UserId: "u4"));
      await phAuto.Flush();
      Assert.Empty(received);
    }

    // Secrets definitions parity for both Mixpanel and PostHog
    foreach (var (pkg, keyName) in new[] { ("@molecule/api-analytics-mixpanel", "mixpanel"), ("@molecule/api-analytics-posthog", "posthog") })
    {
      var secrets = new Secrets(new Bonds([]), new InstalledBonds([pkg]));
      foreach (var def in expected["secrets"]![keyName]!.AsArray())
      {
        var actual = secrets.GetSecretDefinition(def!["key"]!.GetValue<string>());
        Assert.NotNull(actual);
        Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
        Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
        Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
        Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
        Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
      }
    }
  }
}
