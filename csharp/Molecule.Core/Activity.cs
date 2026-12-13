using Microsoft.Extensions.Logging;

namespace Molecule.Core;

public sealed record ActivityEvent(string Id, string Type, string Status, string Timestamp, object? Recipient = null, string? Summary = null, object? Payload = null, object? Result = null);
public interface IActivitySink
{
  Task RecordAsync(ActivityEvent activity);
}
public sealed class Activity(Bonds bonds, ILogger<Activity> logger)
{
  private const string Category = "activity-sink";
  public void SetSink(IActivitySink sink) => bonds.Bond(Category, sink);
  public IActivitySink? GetSink() => bonds.Get<IActivitySink>(Category);
  public bool HasSink() => bonds.IsBonded(Category);
  public async Task RecordAsync(ActivityEvent activity)
  {
    if (GetSink() is not { } sink) return;
    try { await sink.RecordAsync(activity); }
    catch (Exception error)
    {
      using var scope = logger.BeginScope("Activity {EventId} {EventType}", activity.Id, activity.Type);
      logger.LogWarning(error, "Activity sink failed to record event; continuing (best-effort)");
    }
  }
}

public sealed record HttpActivitySinkOptions(string? Url = null, string? Token = null, string? AppId = null);

public sealed class HttpActivity(HttpClient client, MoleculeLogger logger, Func<string, string?>? settings = null, HttpActivitySinkOptions? options = null) : IActivitySink
{
  public HttpActivity(HttpClient client, MoleculeLogger logger, HttpActivitySinkOptions options, Func<string, string?>? settings = null)
    : this(client, logger, settings, options) { }
  private string? Read(string key) => settings == null ? Environment.GetEnvironmentVariable(key) : settings(key);
  private static readonly System.Text.Json.JsonSerializerOptions Options = new(System.Text.Json.JsonSerializerDefaults.Web)
  { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
  public async Task RecordAsync(ActivityEvent activity)
  {
    var url = options?.Url ?? Read("MOLECULE_ACTIVITY_URL");
    if (string.IsNullOrEmpty(url))
    {
      logger.Debug("[activity] no activity URL configured (MOLECULE_ACTIVITY_URL); skipping POST");
      return;
    }
    try
    {
      using var request = new HttpRequestMessage(HttpMethod.Post, url);
      var token = options?.Token ?? Read("MOLECULE_VAULT_TOKEN");
      var appId = options?.AppId ?? Read("MOLECULE_APP_ID");
      if (!string.IsNullOrEmpty(token)) request.Headers.Authorization = new("Bearer", token);
      if (!string.IsNullOrEmpty(appId)) request.Headers.Add("X-Molecule-App-Id", appId);
      request.Content = System.Net.Http.Json.JsonContent.Create(activity, new System.Net.Http.Headers.MediaTypeHeaderValue("application/json"), Options);
      using var response = await client.SendAsync(request);
      if (!response.IsSuccessStatusCode) logger.Warn($"[activity] POST {url} failed: {(int)response.StatusCode} {response.ReasonPhrase}");
    }
    catch (Exception e) { logger.Warn("[activity] failed to POST activity event:", e); }
  }
}
