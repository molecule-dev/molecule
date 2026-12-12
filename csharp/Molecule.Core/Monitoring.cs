using System.Text.Json.Serialization;
namespace Molecule.Core;

public sealed record HealthResult(string Status, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? LatencyMs = null, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Message = null);
public sealed record HealthCheck(string Name, string Category, Func<Task<HealthResult>> Check);
public sealed record CheckEntry(string Name, string Category, string CheckedAt, string Status, long LatencyMs, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Message = null);
public sealed record SystemHealth(string Status, IReadOnlyDictionary<string, CheckEntry> Checks, string Timestamp);
public interface IMonitoringProvider
{
  void Register(HealthCheck check);
  bool Deregister(string name);
  Task<SystemHealth> RunAll();
  SystemHealth? GetLatest();
  string[] GetRegisteredChecks();
}
public interface IDatabaseProbe
{
  Task Query(string sql);
}
public sealed class Monitoring(Bonds registry, IHttpClientFactory clients, TimeProvider? clock = null)
{
  private readonly ProviderAccess<IMonitoringProvider> access = new(registry, "monitoring", "Monitoring provider not configured. Call setProvider() first.");
  private long Now => (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  public void SetProvider(IMonitoringProvider provider) => access.SetProvider(provider);
  public IMonitoringProvider? GetOptionalProvider() => access.GetProvider();
  public IMonitoringProvider GetProvider() => access.RequireProvider();
  public bool HasProvider() => access.HasProvider();
  public Task<SystemHealth> RunAll() => GetProvider().RunAll();
  public SystemHealth? GetLatest() => GetProvider().GetLatest();
  public static HealthCheck CreateCustomCheck(string name, Func<Task<HealthResult>> fn, string category = "custom") => new(name, category, fn);
  public HealthCheck CreateBondCheck(string type, string? name = null, string category = "bonds") => new(name ?? "bond:" + type, category, () => Task.FromResult(registry.IsBonded(type) ? new HealthResult("operational") : new HealthResult("down", Message: $"Bond '{type}' is not registered.")));
  private async Task<HealthResult> Probe<T>(string type, string unavailable, Func<T, Task> run) where T : class
  {
    if (!registry.IsBonded(type)) return new("down", Message: $"{char.ToUpperInvariant(type[0])}{type[1..]} bond not configured.");
    if (registry.Get<T>(type) is not { } provider) return new("down", Message: unavailable);
    var start = Now;
    try { await run(provider); return new("operational", Now - start); }
    catch (Exception e) { return new("down", Now - start, e.Message); }
  }
  public HealthCheck CreateDatabaseCheck(string name = "database", string category = "infrastructure") => new(name, category, () => Probe<IDatabaseProbe>("database", "Database pool unavailable.", p => p.Query("SELECT 1")));
  public HealthCheck CreateCacheCheck(string name = "cache", string category = "infrastructure") => new(name, category, () => Probe<ICache>("cache", "Cache provider unavailable.", async cache =>
  {
    const string key = "__molecule_health_check__";
    await cache.SetAsync(key, 1, 5);
    await cache.GetAsync<int>(key);
    await cache.DeleteAsync(key);
  }));
  public HealthCheck CreateHttpCheck(string url, string? name = null, string category = "external", int timeoutMs = 5000, int? expectedStatus = null, int? degradedThresholdMs = null)
  {
    var uri = new Uri(url);
    return new(name ?? uri.IdnHost, category, async () =>
    {
      using var client = clients.CreateClient("molecule-http");
      using var deadline = new CancellationTokenSource(timeoutMs);
      var start = Now;
      try
      {
        using var response = await client.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
        var latency = Now - start;
        var status = (int)response.StatusCode;
        if (expectedStatus is not (null or 0) ? expectedStatus != status : !response.IsSuccessStatusCode) return new("down", latency, $"HTTP {status} response.");
        if (degradedThresholdMs is not (null or 0) && latency > degradedThresholdMs) return new("degraded", latency, $"Response time {latency}ms exceeded threshold {degradedThresholdMs}ms.");
        return new("operational", latency);
      }
      catch (OperationCanceledException) { return new("down", Now - start, "Request timed out."); }
      catch (Exception e) { return new("down", Now - start, e.Message + (e.InnerException == null ? "" : ": " + e.InnerException.Message)); }
    });
  }
}
public sealed class DefaultMonitoring(Bonds registry, TimeProvider? clock = null, int checkTimeoutMs = 10000) : IMonitoringProvider
{
  private readonly ILogSink logger = registry.GetLogger();
  private readonly OrderedDictionary<string, HealthCheck> checks = [];
  private readonly object gate = new();
  private SystemHealth? latest;
  public void Register(HealthCheck check) { lock (gate) checks[check.Name] = check; }
  public bool Deregister(string name) { lock (gate) return checks.Remove(name); }
  public string[] GetRegisteredChecks() { lock (gate) return checks.Keys.ToArray(); }
  public SystemHealth? GetLatest() { lock (gate) return latest; }
  private DateTimeOffset Now => (clock ?? TimeProvider.System).GetUtcNow();
  private static string Timestamp(DateTimeOffset now) => now.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
  private async Task<CheckEntry> Run(HealthCheck check)
  {
    var start = Now;
    HealthResult result;
    try
    {
      var pending = check.Check();
      using var timeout = new CancellationTokenSource();
      var timer = Task.Delay(Math.Max(0, checkTimeoutMs), timeout.Token);
      if (await Task.WhenAny(pending, timer) == pending)
      {
        await timeout.CancelAsync();
        result = await pending;
      }
      else
      {
        _ = pending.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
        result = new("down", Message: $"Check timed out after {checkTimeoutMs}ms.");
      }
    }
    catch (Exception e) { result = new("down", Message: e.Message); }
    return new(check.Name, check.Category, Timestamp(start), result.Status, result.LatencyMs ?? Now.ToUnixTimeMilliseconds() - start.ToUnixTimeMilliseconds(), result.Message);
  }
  public async Task<SystemHealth> RunAll()
  {
    HealthCheck[] snapshot;
    lock (gate) snapshot = checks.Values.ToArray();
    var now = Timestamp(Now);
    var entries = await Task.WhenAll(snapshot.Select(Run));
    var overall = entries.Any(e => e.Status == "down") ? "down" : entries.Any(e => e.Status == "degraded") ? "degraded" : "operational";
    lock (gate)
    {
      foreach (var entry in entries)
      {
        var previous = latest?.Checks.GetValueOrDefault(entry.Name)?.Status;
        if (entry.Status is "down" or "degraded")
          logger.Write(previous == entry.Status ? Severity.Debug : Severity.Warn, $"Health check '{entry.Name}' is {entry.Status}: {entry.Message ?? "no details"}");
        else if (previous != null && previous != entry.Status) logger.Write(Severity.Info, $"Health check '{entry.Name}' recovered (was {previous}, now operational)");
      }
      latest = new(overall, entries.ToDictionary(e => e.Name), now);
      logger.Write(Severity.Debug, $"Health checks completed: {overall} ({entries.Length} checks)");
      return latest;
    }
  }
}
