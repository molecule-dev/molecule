using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class DopplerTests
{
  private const string Key = "CS_DOPPLER_SAMPLE";

  private sealed class FakeClock(DateTimeOffset now) : TimeProvider
  {
    public DateTimeOffset Now { get; set; } = now;
    public override DateTimeOffset GetUtcNow() => Now;
  }

  private sealed class RecordingLogger<T> : ILogger<T>
  {
    public List<(LogLevel Level, string Message)> Entries { get; } = [];
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => true;
    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
      Entries.Add((logLevel, formatter(state, exception)));
  }

  private sealed class RecordingAnalytics : IAnalytics
  {
    public List<AnalyticsEvent> Events { get; } = [];
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Track(AnalyticsEvent item) { Events.Add(item); return Task.CompletedTask; }
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
  }

  private sealed class Endpoint : HttpMessageHandler
  {
    public List<object?[]> Requests { get; } = [];
    public int Status = 200;
    public object Body = new { CS_DOPPLER_SAMPLE = "initial", CS_DOPPLER_OTHER = "second" };
    public Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>>? Custom;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      if (Custom is not null) return await Custom(request, cancel);
      Assert.Equal("Bearer fixture", request.Headers.Authorization?.ToString());
      Requests.Add([request.Method.Method, request.RequestUri!.AbsoluteUri, request.Content == null ? null : JsonNode.Parse(await request.Content.ReadAsStringAsync(cancel))]);
      return new HttpResponseMessage((HttpStatusCode)Status) { Content = JsonContent.Create(Body, options: JsonSerializerOptions.Default) };
    }
  }

  [Fact]
  public async Task PublishedDopplerCacheInvalidationAndDenials()
  {
    var previous = Environment.GetEnvironmentVariable(Key);
    try
    {
      Environment.SetEnvironmentVariable(Key, "fallback");
      var handler = new Endpoint();
      using var client = new HttpClient(handler);
      var bonds = new Bonds([]);
      var analyticsSink = new RecordingAnalytics();
      bonds.Bond("analytics", analyticsSink);
      var analytics = new AnalyticsApi(bonds);

      Doppler Create(bool fallback = true) => new(client, new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        ["DOPPLER_PROJECT"] = "local",
        ["DOPPLER_CONFIG"] = "test",
        ["DOPPLER_TOKEN"] = "fixture",
        ["DOPPLER_FALLBACK_TO_ENV"] = fallback.ToString()
      }).Build(), NullLogger<Doppler>.Instance, analytics);

      ISecrets provider = Create();
      List<object?> values = [provider.Name, await provider.GetAsync(Key), await provider.GetManyAsync([Key, "CS_DOPPLER_OTHER"])];
      await provider.SetAsync(Key, "change");
      handler.Body = new { CS_DOPPLER_SAMPLE = "updated" };
      values.Add(await provider.GetAsync(Key));
      await provider.DeleteAsync(Key);
      handler.Body = new { CS_DOPPLER_SAMPLE = "after" };
      await provider.SyncToEnv([Key]);
      values.Add(Environment.GetEnvironmentVariable(Key));
      handler.Status = 403;
      values.Add(await provider.IsAvailable());
      async Task Reject(ISecrets d) => values.Add((await Assert.ThrowsAsync<HttpRequestException>(() => d.GetAsync(Key))).Message);
      foreach (var code in new[] { 503, 401, 503 }) { handler.Status = code; await Reject(provider); }
      handler.Status = 200;
      values.Add(await provider.IsAvailable());
      handler.Status = 502;
      values.Add(await Create().GetAsync(Key));
      var strict = Create(false);
      await Reject(strict);
      handler.Status = 200;
      handler.Body = new { bad = 1 };
      await Reject(strict);

      var expected = JsonNode.Parse(await Published.Run("doppler.mjs"))!;
      var observed = JsonSerializer.SerializeToNode(new { values, requests = handler.Requests })!;
      Assert.True(JsonNode.DeepEquals(expected["values"], observed["values"]), $"values expected {expected["values"]}, got {observed["values"]}");
      Assert.True(JsonNode.DeepEquals(expected["requests"], observed["requests"]), $"requests expected {expected["requests"]}, got {observed["requests"]}");

      var ext = expected["extended"]!;

      // Unset DOPPLER_TOKEN with fallbackToEnv true vs false (using DopplerProviderOptions)
      Environment.SetEnvironmentVariable(Key, "env-val");
      var noTokFallback = new Doppler(client, new DopplerProviderOptions(FallbackToEnv: true), env: _ => null);
      Assert.Equal(ext["noTokFallback"]!.GetValue<string>(), await noTokFallback.GetAsync(Key));
      var noTokStrict = new Doppler(client, new DopplerProviderOptions(FallbackToEnv: false), env: _ => null);
      Assert.Equal(ext["noTokStrictErr"]!.GetValue<string>(), (await Assert.ThrowsAsync<HttpRequestException>(() => noTokStrict.GetAsync(Key))).Message);

      // Cache TTL expiry with FakeClock
      var clock = new FakeClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
      var ttlFetches = 0;
      handler.Custom = (_, _) =>
      {
        ttlFetches++;
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = JsonContent.Create(new Dictionary<string, string> { [Key] = $"v{ttlFetches}" }),
        });
      };
      var cached = new Doppler(client, new DopplerProviderOptions(Token: "fixture", CacheTtl: 1000), clock: clock);
      Assert.Equal("v1", await cached.GetAsync(Key));
      clock.Now = clock.Now.AddMilliseconds(999);
      Assert.Equal("v1", await cached.GetAsync(Key));
      Assert.Equal(1, ttlFetches);
      clock.Now = clock.Now.AddMilliseconds(1);
      Assert.Equal("v2", await cached.GetAsync(Key));
      Assert.Equal(2, ttlFetches);

      // GetManyAsync fallback vs strict
      handler.Custom = (_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.BadGateway));
      var manyFallback = await new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: true), analytics: analytics).GetManyAsync([Key, "MISSING_KEY_XYZ"]);
      Assert.Equal(ext["getManyFallback"]![Key]!.GetValue<string>(), manyFallback[Key]);
      Assert.Null(manyFallback["MISSING_KEY_XYZ"]);
      var manyStrictErr = await Assert.ThrowsAsync<HttpRequestException>(() => new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: false)).GetManyAsync([Key]));
      Assert.Equal(ext["getManyStrictErr"]!.GetValue<string>(), manyStrictErr.Message);

      // HttpRequestException AND 3xx redirect -> "Doppler network request failed."
      handler.Custom = (_, _) => throw new HttpRequestException("connect ECONNREFUSED");
      var netErr = await Assert.ThrowsAsync<HttpRequestException>(() => new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: false)).GetAsync(Key));
      Assert.Equal(ext["networkErr"]!.GetValue<string>(), netErr.Message);

      handler.Custom = (_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.Found));
      var redirectErr = await Assert.ThrowsAsync<HttpRequestException>(() => new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: false)).GetAsync(Key));
      Assert.Equal(ext["networkErr"]!.GetValue<string>(), redirectErr.Message);

      // SyncToEnv error swallow + warning log + TrackBondFailure
      var recLogger = new RecordingLogger<Doppler>();
      var syncDoppler = new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: false), recLogger, analytics);
      await syncDoppler.SyncToEnv([Key]);
      Assert.Equal(ext["syncWarnCount"]!.GetValue<int>(), recLogger.Entries.Count(e => e.Level == LogLevel.Warning));

      // Concurrent read + 401 denial race
      var releaseFirst = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var firstStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var raceCalls = 0;
      handler.Custom = async (_, ct) =>
      {
        var n = Interlocked.Increment(ref raceCalls);
        if (n == 1)
        {
          firstStarted.TrySetResult();
          await releaseFirst.Task.WaitAsync(ct);
          return new HttpResponseMessage(HttpStatusCode.OK)
          {
            Content = JsonContent.Create(new Dictionary<string, string> { [Key] = "stale-ok" }),
          };
        }
        return new HttpResponseMessage(HttpStatusCode.Unauthorized);
      };
      var raceProvider = new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: true));
      var inFlight = raceProvider.GetAsync(Key);
      await firstStarted.Task;
      var denialErr = await Assert.ThrowsAsync<HttpRequestException>(() => raceProvider.GetAsync(Key));
      releaseFirst.TrySetResult();
      var raceErr = await Assert.ThrowsAsync<HttpRequestException>(() => inFlight);
      Assert.Equal(ext["denialErr"]!.GetValue<string>(), denialErr.Message);
      Assert.Equal(ext["raceErr"]!.GetValue<string>(), raceErr.Message);

      // DOPPLER_FALLBACK_TO_ENV env parsing (0, no, off, FALSE, true)
      handler.Custom = (_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.BadGateway));
      var envMap = ext["fallbackEnvResults"]!.AsObject();
      foreach (var (raw, expectedResult) in envMap)
      {
        var envDoppler = new Doppler(
          client,
          new DopplerProviderOptions(Token: "fixture"),
          env: k => k == "DOPPLER_FALLBACK_TO_ENV" ? raw : null);
        var expVal = expectedResult!.GetValue<string>();
        if (expVal.StartsWith("ERR:", StringComparison.Ordinal))
        {
          var ex = await Assert.ThrowsAsync<HttpRequestException>(() => envDoppler.GetAsync(Key));
          Assert.Equal(expVal[4..], ex.Message);
        }
        else
        {
          Assert.Equal(expVal, await envDoppler.GetAsync(Key));
        }
      }

      // TrackBondFailure assertions (bond, operation, message, NO detail)
      Assert.Equal(ext["trackedCount"]!.GetValue<int>(), analyticsSink.Events.Count);
      var expectedTracked = ext["trackedSample"]!.AsArray();
      for (int i = 0; i < expectedTracked.Count; i++)
      {
        var ev = analyticsSink.Events[i];
        var expEv = expectedTracked[i]!;
        Assert.Equal(expEv["name"]!.GetValue<string>(), ev.Name);
        Assert.Equal(expEv["bond"]!.GetValue<string>(), ev.Properties!["bond"]);
        Assert.Equal(expEv["operation"]!.GetValue<string>(), ev.Properties["operation"]);
        Assert.Equal(expEv["message"]!.GetValue<string>(), ev.Properties["message"]);
        Assert.Equal(expEv["hasDetail"]!.GetValue<bool>(), ev.Properties.ContainsKey("detail"));
      }

      // Optional i18n translator support for secrets.doppler.error.*
      var translator = new SimpleTranslator();
      translator.AddTranslations("en", new JsonObject
      {
        ["secrets"] = new JsonObject
        {
          ["doppler"] = new JsonObject
          {
            ["error"] = new JsonObject
            {
              ["tokenNotConfigured"] = "CUSTOM_NO_TOKEN",
              ["apiError"] = "CUSTOM_STATUS_{{status}}",
            },
          },
        },
      });
      var i18nNoTok = new Doppler(client, new DopplerProviderOptions(FallbackToEnv: false), translator: translator, env: _ => null);
      Assert.Equal("CUSTOM_NO_TOKEN", (await Assert.ThrowsAsync<HttpRequestException>(() => i18nNoTok.GetAsync(Key))).Message);
      var i18nErr = new Doppler(client, new DopplerProviderOptions(Token: "fixture", FallbackToEnv: false), translator: translator);
      Assert.Equal("CUSTOM_STATUS_502", (await Assert.ThrowsAsync<HttpRequestException>(() => i18nErr.GetAsync(Key))).Message);

      // DOPPLER_TOKEN secret definition parity
      var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-secrets-doppler"]));
      foreach (var def in ext["secrets"]!.AsArray())
      {
        var actual = secrets.GetSecretDefinition(def!["key"]!.GetValue<string>());
        Assert.NotNull(actual);
        Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
        Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
        Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
        Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      }
    }
    finally { Environment.SetEnvironmentVariable(Key, previous); }
  }
}
