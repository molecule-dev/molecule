using System.Text.Json;
using System.Text.Json.Serialization;
using System.Net.Http.Json;
using Fields = System.Collections.Generic.IReadOnlyDictionary<string, object>;
namespace Molecule.Core;

public sealed record AnalyticsUser(string UserId, string? Email = null, string? Name = null, Fields? Traits = null);
public sealed record AnalyticsEvent(string Name, Fields? Properties = null, DateTimeOffset? Timestamp = null, string? UserId = null, string? AnonymousId = null);
public sealed record AnalyticsPage(string? UserId = null, string? AnonymousId = null, string? Name = null, string? Category = null, string? Url = null, string? Path = null, string? Referrer = null, Fields? Properties = null);
public interface IAnalyticsEvents
{
  Task Identify(AnalyticsUser user);
  Task Track(AnalyticsEvent item);
  Task Page(AnalyticsPage page);
}

public sealed partial class Bonds
{
  private sealed class ForwardAnalytics(Bonds registry) : IAnalyticsEvents
  {
    private IAnalyticsEvents? Resolve() => registry.Get<object>("analytics") switch
    {
      IAnalyticsEvents events => events,
      _ => null
    };
    public Task Identify(AnalyticsUser user) => Resolve()?.Identify(user) ?? Task.CompletedTask;
    public Task Track(AnalyticsEvent item) => Resolve()?.Track(item) ?? Task.CompletedTask;
    public Task Page(AnalyticsPage page) => Resolve()?.Page(page) ?? Task.CompletedTask;
  }
  public IAnalyticsEvents GetAnalytics() => new ForwardAnalytics(this);
}

public sealed class AnalyticsApi(Bonds registry, TimeProvider? clock = null) : Delegates.ProviderFacade<IAnalytics>(registry, "analytics", "Analytics provider not configured. Call setProvider() first.", false), IAnalyticsEvents
{
  public async Task Identify(AnalyticsUser user) => await GetProvider().Identify(user);
  public async Task Track(AnalyticsEvent item) => await GetProvider().Track(item);
  public async Task Page(AnalyticsPage page) => await GetProvider().Page(page);
  public async Task Group(string groupId, Fields? traits = null) => await GetProvider().Group(groupId, traits);
  public async Task Reset() => await GetProvider().Reset();
  public async Task Flush() => await GetProvider().Flush();
  private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<Bonds, OrderedDictionary<string, long>> Throttles = new();
  private readonly OrderedDictionary<string, long> stamps = Throttles.GetOrCreateValue(registry);
  public void ResetBondFailureThrottleForTests() { lock (stamps) stamps.Clear(); }
  private bool ShouldEmit(string key)
  {
    var now = (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
    lock (stamps)
    {
      if (stamps.TryGetValue(key, out var last) && now - last < 30000) return false;
      if (stamps.Count >= 5000)
      {
        foreach (var expired in stamps.Where(pair => now - pair.Value >= 30000).Select(pair => pair.Key).ToArray()) stamps.Remove(expired);
        while (stamps.Count >= 5000) stamps.RemoveAt(0);
      }
      stamps[key] = now;
      return true;
    }
  }
  private static string Limit(string text) => text[..Math.Min(text.Length, 500)];
  public async Task TrackBondFailure(string bond, string operation, object? error = null, string? detail = null)
  {
    try
    {
      if (!HasProvider()) return;
      string errorName = "unknown";
      string? message = null;
      switch (error)
      {
        case Exception exception: errorName = exception.GetType().Name; message = exception.Message; break;
        case string text: if (text.Length != 0) errorName = "string"; message = text; break;
        case null: break;
        default:
          try
          {
            var json = JsonSerializer.SerializeToElement(error, JsonSerializerOptions.Web);
            if (json.ValueKind == JsonValueKind.Object && json.TryGetProperty("name", out var name) && name.ValueKind == JsonValueKind.String && name.GetString() is { Length: > 0 } label) errorName = label;
            message = json.GetRawText();
          }
          catch (Exception) { message = "[unserializable thrown value]"; }
          break;
      }
      if (!ShouldEmit($"{bond}|{operation}|{errorName}")) return;
      var properties = new Dictionary<string, object> { { "bond", bond }, { "operation", operation }, { "errorName", errorName } };
      if (!string.IsNullOrEmpty(message)) properties["message"] = Limit(message);
      if (!string.IsNullOrEmpty(detail)) properties["detail"] = Limit(detail);
      await Track(new("bond.failure", properties));
    }
    catch (Exception) { /* Reporting must not mask a provider's original error. */ }
  }
}

public sealed class HttpAnalytics(HttpClient client, string? url = null, string source = "unknown", Action<Exception>? onError = null, int timeoutMs = 5000) : IAnalytics
{
  private readonly string? endpoint = url ?? Environment.GetEnvironmentVariable("MOLECULE_ANALYTICS_URL");
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private async Task Emit(string kind, object item, CancellationToken cancel = default)
  {
    if (string.IsNullOrEmpty(endpoint)) return;
    try
    {
      using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      timeout.CancelAfter(Math.Max(0, timeoutMs));
      using var request = new HttpRequestMessage(HttpMethod.Post, endpoint);
      request.Content = JsonContent.Create(new { kind, source, sentAt = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture), @event = item }, options: Options);
      using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
      if (!response.IsSuccessStatusCode) onError?.Invoke(new HttpRequestException($"analytics endpoint responded {(int)response.StatusCode}"));
    }
    catch (Exception e) { onError?.Invoke(e); }
  }
  public Task Identify(AnalyticsUser user) => Emit("identify", user);
  public Task Track(AnalyticsEvent item) => Emit("track", item);
  public Task Page(AnalyticsPage page) => Emit("page", page);
  public Task Group(string groupId, Fields? traits = null) => Emit("group", new { groupId, traits });
  public Task TrackAsync(string name, string userId, Fields properties, CancellationToken cancel = default) => Emit("track", new AnalyticsEvent(name, properties, UserId: userId), cancel);
}
