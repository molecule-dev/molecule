using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class MonitoringTests
{
  private sealed class HttpProbe(int status) : HttpMessageHandler, IHttpClientFactory
  {
    public HttpClient CreateClient(string name) => new(this, false);
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Equal(HttpMethod.Get, req.Method);
      return Task.FromResult(new HttpResponseMessage((HttpStatusCode)status));
    }
  }
  private sealed class Database(JsonArray calls) : IDatabaseProbe
  {
    public Task Query(string sql) { calls.Add(new JsonArray(sql)); return Task.CompletedTask; }
  }
  private sealed class Cache(JsonArray calls) : ICache
  {
    public Task<T?> GetAsync<T>(string key) { calls.Add(new JsonArray(key)); return Task.FromResult<T?>(default); }
    public Task SetAsync<T>(string key, T value, int ttlSeconds = 0) { calls.Add(new JsonArray(key, JsonSerializer.SerializeToNode(value), new JsonObject { ["ttl"] = ttlSeconds })); return Task.CompletedTask; }
    public Task<bool> DeleteAsync(string key) { calls.Add(new JsonArray(key)); return Task.FromResult(true); }
    public Task<bool> HasAsync(string key) => throw new NotSupportedException();
  }
  [Fact]
  public async Task PublishedHealthChecks()
  {
    var expected = JsonNode.Parse(await Published.Run("monitoring.mjs"))!;
    using var services = new ServiceCollection().AddMolecule().AddSingleton<TimeProvider>(new TotpTests.Clock()).BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    var api = services.GetRequiredService<Monitoring>();
    var logs = new JsonArray();
    var calls = new JsonArray();
    var history = new JsonArray();
    registry.Bond("logger", new Molecule.Core.ConsoleLogger((level, args) => logs.Add(new JsonArray(level.ToString().ToLowerInvariant(), args[0]!.ToString()))));
    var initial = new JsonArray(api.HasProvider(), JsonSerializer.SerializeToNode(api.GetOptionalProvider()), Assert.Throws<InvalidOperationException>(api.GetProvider).Message);
    var provider = new DefaultMonitoring(registry, new TotpTests.Clock(), 15);
    api.SetProvider(provider);
    async Task Run()
    {
      var health = await api.RunAll();
      history.Add(JsonSerializer.SerializeToNode(new object[] { api.HasProvider(), api.GetOptionalProvider() == provider, api.GetLatest() == health, provider.GetRegisteredChecks(), health }, JsonSerializerOptions.Web));
    }
    await Run();
    provider.Register(api.CreateDatabaseCheck());
    provider.Register(api.CreateCacheCheck());
    provider.Register(api.CreateBondCheck("cache"));
    provider.Register(Monitoring.CreateCustomCheck("edge", () => Task.FromResult(new HealthResult("degraded", 5))));
    provider.Register(Monitoring.CreateCustomCheck("timeout", () => new TaskCompletionSource<HealthResult>().Task));
    provider.Register(Monitoring.CreateCustomCheck("exception", () => throw new InvalidOperationException("test failure")));
    await Run();
    await Run();
    var removed = new JsonArray(provider.Deregister("exception"), provider.Deregister("exception"), provider.Deregister("timeout"));
    registry.Bond("database", new Database(calls));
    registry.Bond("cache", new Cache(calls));
    await Run();
    provider.Register(Monitoring.CreateCustomCheck("edge", () => Task.FromResult(new HealthResult("operational"))));
    await Run();
    foreach (var (key, observed) in new Dictionary<string, JsonArray> { { "history", history }, { "initial", initial }, { "removed", removed }, { "logs", logs }, { "calls", calls } })
      Assert.True(JsonNode.DeepEquals(expected[key], observed), $"{key} expected {expected[key]} got {observed}");
    var rows = expected["http"]!.AsArray();
    Assert.Equal(18, rows.Count);
    foreach (var row in rows)
    {
      using var factory = new HttpProbe(row!["status"]!.GetValue<int>());
      var instance = new Monitoring(registry, factory, new TotpTests.Clock());
      var check = instance.CreateHttpCheck("https://probe.example/live", expectedStatus: row["expectedStatus"]?.GetValue<int>());
      Assert.Equal(row["name"]!.ToString(), check.Name);
      Assert.Equal(row["category"]!.ToString(), check.Category);
      Assert.True(JsonNode.DeepEquals(row["output"], JsonSerializer.SerializeToNode(await check.Check(), JsonSerializerOptions.Web)));
    }
  }
}
