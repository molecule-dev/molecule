using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class CoreTests
{
  private class ConfigReader(Dictionary<string, string> values) : IConfigProvider
  {
    public string? Get(string key, string? fallback = null) => values.TryGetValue(key, out var value) ? value : fallback;
    public string GetRequired(string key) => values[key];
    public bool Has(string key) => values.ContainsKey(key);
  }
  private sealed class ValidatingReader(Dictionary<string, string> values) : ConfigReader(values), IConfigProvider
  {
    public JsonObject Validate(JsonArray schema) => new() { ["valid"] = true, ["errors"] = new JsonArray(), ["warnings"] = new JsonArray(), ["schema"] = schema };
  }
  private sealed class Hasher : IPasswordProvider
  {
    public Task<string> HashAsync(string password, double saltRounds) => Task.FromResult(saltRounds.ToString(CultureInfo.InvariantCulture));
    public Task<bool> CompareAsync(string password, string passwordHash) => Task.FromResult(password == passwordHash);
  }
  private class Storage(List<object?> trace) : ICache
  {
    private readonly Dictionary<string, object?> entries = [];
    public Task<T?> GetAsync<T>(string key) => Task.FromResult((T?)entries.GetValueOrDefault(key));
    public Task SetAsync<T>(string key, T value, CacheOptions? options)
    {
      trace.Add(options);
      entries[key] = value;
      return Task.CompletedTask;
    }
    public Task SetAsync<T>(string key, T value, int ttlSeconds = 0) => SetAsync(key, value, new CacheOptions(ttlSeconds));
    public Task<bool> HasAsync(string key) => Task.FromResult(entries.ContainsKey(key));
    public Task<bool> DeleteAsync(string key) => Task.FromResult(entries.Remove(key));
  }
  private sealed class Atomic(List<object?> trace) : Storage(trace), IAtomicCache
  {
    public Task<T> GetOrSetAsync<T>(string key, Func<Task<T>> factory, CacheOptions? options) => Task.FromResult((T)(object)"native");
  }
  private sealed class Queues(List<object?> events) : IQueueProvider
  {
    public IQueue Queue(string name) => new Channel(name, events);
  }
  private sealed class Channel(string name, List<object?> events) : IQueue
  {
    public string Name => name;
    public Task<string> SendAsync(JsonObject message) { events.Add(new object[] { name, message }); return Task.FromResult("sent"); }
    public Task<JsonArray> ReceiveAsync(JsonObject? options = null) { events.Add(new object?[] { name, options }); return Task.FromResult(new JsonArray(new JsonObject { ["body"] = 42 })); }
    public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
    {
      events.Add(new object?[] { name, options });
      _ = handler(new JsonObject { ["body"] = 7 });
      return () => events.Add("closed");
    }
  }
  private sealed class Sink(List<string> records, bool fail = false) : IActivitySink
  {
    public Task RecordAsync(ActivityEvent activity)
    {
      if (fail) return Task.FromException(new InvalidOperationException("fixture"));
      records.Add(activity.Id);
      return Task.CompletedTask;
    }
  }
  private sealed class Log(List<string> records) : ILogger<Activity>
  {
    public bool IsEnabled(LogLevel level) => true;
    public IDisposable? BeginScope<T>(T state) where T : notnull => null;
    void ILogger.Log<T>(LogLevel level, EventId id, T state, Exception? error, Func<T, Exception?, string> format)
    {
      Assert.Equal(LogLevel.Warning, level);
      records.Add(format(state, error));
    }
  }

  private static string Failure(Action call) => Assert.Throws<InvalidOperationException>(call).Message;

  [Fact]
  public async Task PublishedStatefulCoreContracts()
  {
    var expected = JsonNode.Parse(await Published.Run("cores.mjs"))!;
    void Match(string key, List<object?> trace)
    {
      var actual = JsonSerializer.SerializeToNode(trace, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(expected[key], actual), key + " " + actual);
    }
    var registry = new Bonds([]);
    var config = new Config(registry);
    List<object?> trace = [config.HasProvider(), Failure(() => config.GetProvider())];
    Dictionary<string, string> values = new() { ["truth"] = "YeS", ["zero"] = "0", ["hex"] = "0x10", ["decimal"] = " 2.5e2 ", ["blank"] = " ", ["object"] = "{\"x\":3}", ["invalid"] = "oops" };
    var reader = new ConfigReader(values);
    config.SetProvider(reader);
    trace.AddRange([config.HasProvider(), ReferenceEquals(reader, config.GetProvider()), config.GetRequired("truth"), config.GetString("absent", "other"), config.Has("zero"), Failure(() => config.Validate([]))]);
    foreach (var key in values.Keys.Append("missing"))
      trace.Add(new object?[] { config.Get(key), config.GetNumber(key, -1), config.GetBoolean(key, true), config.GetJson(key, "fallback") });
    config.SetProvider(new ValidatingReader(values));
    trace.Add(config.Validate(new JsonArray(new JsonObject { ["key"] = "name" })));
    Match("config", trace);
    string rounds = "";
    var passwords = new Passwords(registry, () => rounds);
    trace = [passwords.HasProvider(), Failure(() => passwords.GetProvider())];
    var hasher = new Hasher();
    passwords.SetProvider(hasher);
    trace.AddRange([passwords.HasProvider(), ReferenceEquals(hasher, passwords.GetProvider()), await passwords.CompareAsync("a", "a"), await passwords.CompareAsync("a", "b")]);
    foreach (var value in new[] { "0", "6", "11", "22", "bad" })
    {
      rounds = value;
      trace.Add(await passwords.HashAsync("example"));
    }
    trace.Add(await passwords.HashAsync("example", 7));
    Match("password", trace);
    var cache = new Cache(registry);
    trace = [cache.HasProvider(), Failure(() => cache.GetProvider())];
    var storage = new Storage(trace);
    cache.SetProvider(storage);
    trace.AddRange([cache.HasProvider(), ReferenceEquals(storage, cache.GetProvider())]);
    var options = new CacheOptions(90, ["test"]);
    await cache.SetAsync("x", "value", options);
    trace.AddRange([await cache.GetAsync<string>("x"), await cache.HasAsync("x"), await cache.DeleteAsync("x"), await cache.DeleteAsync("x")]);
    var calls = 0;
    for (var i = 0; i < 2; i++) trace.Add(await cache.GetOrSetAsync("x", () => Task.FromResult((++calls).ToString()), options));
    cache.SetProvider(new Atomic(trace));
    trace.AddRange([calls, await cache.GetOrSetAsync("x", () => Task.FromResult("wrong"))]);
    Match("cache", trace);
    var queue = new QueueApi(registry);
    trace = [queue.HasProvider(), Failure(() => queue.GetProvider())];
    List<object?> events = [];
    var queues = new Queues(events);
    queue.SetProvider(queues);
    trace.AddRange([queue.HasProvider(), ReferenceEquals(queues, queue.GetProvider()), queue.Queue("alpha").Name, await queue.SendAsync("alpha", new() { ["body"] = 1 }), await queue.ReceiveAsync("beta", new() { ["maxMessages"] = 2 })]);
    queue.Subscribe("gamma", message => { events.Add(message); return Task.CompletedTask; })();
    trace.Add(events);
    Match("queue", trace);
    List<string> records = [];
    var activity = new Activity(registry, new Log(records));
    var row = new ActivityEvent("1", "email", "sent", "2026-01-01T00:00:00Z");
    trace = [activity.HasSink(), activity.GetSink()];
    await activity.RecordAsync(row);
    var sink = new Sink(records);
    activity.SetSink(sink);
    await activity.RecordAsync(row);
    trace.AddRange([activity.HasSink(), ReferenceEquals(sink, activity.GetSink())]);
    activity.SetSink(new Sink(records, true));
    await activity.RecordAsync(row);
    trace.Add(records);
    Match("activity", trace);
  }
}
