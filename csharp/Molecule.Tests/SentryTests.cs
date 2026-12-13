using System.IO.Compression;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using Sentry;

namespace Molecule.Tests;

public class SentryTests
{
  private sealed class RecordingSink : ILogSink
  {
    public List<(Severity Level, string Message)> Entries { get; } = [];
    public void Write(Severity level, object?[] args) =>
      Entries.Add((level, string.Join(' ', args.Select(a => a?.ToString() ?? ""))));
  }

  private sealed class StubSentryHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
  {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
      respond(request, cancellationToken);
  }

  [Fact]
  public async Task PublishedContexts()
  {
    var data = JsonNode.Parse(await Published.Run("sentry.mjs"))!;
    var calls = data["calls"]!.AsArray(); Assert.Equal(53, calls.Count);
    var config = new Dictionary<string, string> { { "SENTRY_ENVIRONMENT", "unit" }, { "SENTRY_TRACES_SAMPLE_RATE", ".125" } };
    List<SentryEvent> events = [];
    int init = 0;
    using var provider = new SentryErrors(k => config.GetValueOrDefault(k), null, options =>
    {
      init++;
      var expected = calls[0]![1]!;
      Assert.Equal(expected["environment"]!.ToString(), options.Environment);
      Assert.Equal(expected["tracesSampleRate"]!.GetValue<double>(), options.TracesSampleRate);
      Assert.Equal(expected["dsn"]!.ToString(), options.Dsn);
    }, e => { events.Add(e); return null; });
    JsonArray disabled = [provider.CaptureMessage("ignored"), provider.CaptureException("ignored"), null, await provider.Flush(12)];
    provider.SetUser(new() { ["id"] = "ignored" });
    Assert.True(JsonNode.DeepEquals(data["disabled"], disabled)); Assert.Equal(0, init);
    config["SENTRY_DSN"] = "https://public@example.invalid/1";
    // SetUser inside an async helper must persist to caller scope (instance state, not AsyncLocal)
    async Task ApplyUserAsync()
    {
      await Task.Yield();
      provider.SetUser(data["user"]!.AsObject());
    }
    await ApplyUserAsync();
    provider.CaptureMessage("scoped");
    Assert.Equal(calls[1]![1]!["ip_address"]!.ToString(), events.Single().User.IpAddress);
    Assert.Equal(calls[1]![1]!["id"]!.ToString(), events.Single().User.Id);
    // context.user overrides scoped SetUser
    events.Clear();
    provider.CaptureMessage("override", "info", new JsonObject { ["user"] = new JsonObject { ["id"] = "override-id", ["email"] = "override@example.invalid" } });
    Assert.Equal("override-id", events.Single().User.Id);
    Assert.Equal("override@example.invalid", events.Single().User.Email);
    // SetUser(null) clears scoped user
    events.Clear();
    provider.SetUser(null);
    provider.CaptureMessage("cleared");
    Assert.Null(events.Single().User.Id);
    events.Clear();
    foreach (var context in data["contexts"]!.AsArray())
    {
      foreach (var level in new string?[] { null, "info", "debug", "warning", "error", "fatal" }) provider.CaptureMessage("hello", level, context?.AsObject());
      provider.CaptureException("boom", context?.AsObject());
    }
    Assert.True(await provider.Flush(calls[^1]![1]!.GetValue<int>()));
    Assert.Equal(1, init); Assert.Equal(49, events.Count);
    for (int i = 0; i < events.Count; i++)
    {
      var expected = calls[i + 3]!; var ctx = expected[2]; var actual = events[i];
      if (expected[0]!.ToString() == "message")
      {
        Assert.Equal(expected[1]!.ToString(), actual.Message!.Formatted);
        Assert.Equal(ctx!["level"]!.ToString(), actual.Level.ToString()!.ToLowerInvariant());
      }
      else Assert.Equal(expected[1]!.ToString(), actual.Exception!.Message);
      Assert.Equal(ctx?["user"]?["id"]?.ToString(), actual.User.Id);
      Assert.Equal(ctx?["user"]?["ip_address"]?.ToString(), actual.User.IpAddress);
      Assert.Equal(ctx?["user"]?["email"]?.ToString(), actual.User.Email);
      Assert.Equal(ctx?["user"]?["username"]?.ToString(), actual.User.Username);
      foreach (var (key, value) in ctx?["tags"]?.AsObject() ?? new JsonObject()) Assert.Equal(value!.ToString(), actual.Tags[key]);
      foreach (var (key, value) in ctx?["extra"]?.AsObject() ?? new JsonObject()) Assert.True(JsonNode.DeepEquals(value, JsonSerializer.SerializeToNode(actual.Extra[key])));
    }

    // Clearing SENTRY_DSN returns to no-op mode
    config.Remove("SENTRY_DSN");
    JsonArray afterClear = [provider.CaptureMessage("noop-after-clear"), provider.CaptureException(new InvalidOperationException("noop"))];
    Assert.True(JsonNode.DeepEquals(data["afterClear"], afterClear));

    foreach (var bad in new[] { "", "-1", "1.1", "NaN", "Infinity", "foo" }) Assert.Null(SentryErrors.Rate(bad));
    Assert.Equal(0, SentryErrors.Rate("0")); Assert.Equal(1, SentryErrors.Rate("1"));

    // SENTRY_ENVIRONMENT fallback to NODE_ENV + invalid SENTRY_TRACES_SAMPLE_RATE warn log
    var fallbackProbe = data["fallbackProbe"]!;
    var logSink = new RecordingSink();
    var fallbackConfig = new Dictionary<string, string?>
    {
      ["SENTRY_DSN"] = "https://public@example.invalid/2",
      ["SENTRY_ENVIRONMENT"] = "",
      ["NODE_ENV"] = "staging",
      ["SENTRY_TRACES_SAMPLE_RATE"] = "1.5",
    };
    string? seenEnv = null;
    double? seenRate = -1;
    using (var fallbackProvider = new SentryErrors(k => fallbackConfig.GetValueOrDefault(k), logSink, o => { seenEnv = o.Environment; seenRate = o.TracesSampleRate; }, _ => null))
    {
      fallbackProvider.CaptureMessage("probe");
    }
    Assert.Equal(fallbackProbe["init"]!["environment"]!.GetValue<string>(), seenEnv);
    Assert.Null(seenRate);
    Assert.Equal(fallbackProbe["warns"]![0]!.GetValue<string>(), Assert.Single(logSink.Entries, e => e.Level == Severity.Warn).Message);

    // Real envelope delivery via injectable HttpMessageHandler: non-empty event ID + Flush true
    var delivered = new List<string>();
    var liveConfig = new Dictionary<string, string?> { ["SENTRY_DSN"] = "http://public@127.0.0.1/42" };
    using (var liveProvider = new SentryErrors(
      k => liveConfig.GetValueOrDefault(k),
      createHttpMessageHandler: () => new StubSentryHandler(async (req, ct) =>
      {
        string body;
        if (req.Content!.Headers.ContentEncoding.Contains("gzip"))
        {
          await using var raw = await req.Content.ReadAsStreamAsync(ct);
          await using var gz = new GZipStream(raw, CompressionMode.Decompress);
          using var reader = new StreamReader(gz);
          body = await reader.ReadToEndAsync(ct);
        }
        else
        {
          body = await req.Content.ReadAsStringAsync(ct);
        }
        delivered.Add(body);
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"id\":\"ok\"}") };
      })))
    {
      var eventId = liveProvider.CaptureMessage("real-envelope");
      Assert.False(string.IsNullOrWhiteSpace(eventId));
      Assert.True(await liveProvider.Flush(2000));
      Assert.NotEmpty(delivered);
      Assert.Contains("real-envelope", delivered[0]);
    }

    // Flush returns false on timeout when transport stalls
    var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    using (var slowProvider = new SentryErrors(
      k => liveConfig.GetValueOrDefault(k),
      createHttpMessageHandler: () => new StubSentryHandler(async (_, ct) =>
      {
        await release.Task.WaitAsync(ct);
        return new HttpResponseMessage(HttpStatusCode.OK);
      })))
    {
      try
      {
        var eventId = slowProvider.CaptureException(new InvalidOperationException("slow-boom"));
        Assert.False(string.IsNullOrWhiteSpace(eventId));
        Assert.False(await slowProvider.Flush(50));
      }
      finally { release.TrySetResult(); }
      Assert.True(await slowProvider.Flush(2000));
    }

    // Secrets definitions parity
    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-error-tracking-sentry"]));
    foreach (var def in data["secrets"]!.AsArray())
    {
      var actual = secrets.GetSecretDefinition(def!["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
    }
  }
}
