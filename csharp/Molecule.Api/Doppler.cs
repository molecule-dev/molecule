using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Api;

public sealed class Doppler(HttpClient http, IConfiguration config, ILogger<Doppler> logger, AnalyticsApi? analytics = null, TimeProvider? clock = null) : ISecrets
{
  private const string Endpoint = "https://api.doppler.com/v3/configs/config/secrets";
  private readonly Lock gate = new();
  private long generation;
  private long cachedAt;
  private Dictionary<string, string>? cache;
  private HttpRequestException? denial;
  private bool denied;
  private readonly int ttl = config.GetValue("DOPPLER_CACHE_TTL_MS", 60000);
  private readonly bool fallback = config["DOPPLER_FALLBACK_TO_ENV"]?.ToLowerInvariant() is not ("false" or "0" or "off" or "no");
  public string Name => "doppler";
  private long Now => (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();

  private HttpRequestException Failure(string operation, string message, HttpStatusCode? status = null)
  {
    _ = analytics?.TrackBondFailure("secrets-doppler", operation, new { name = "Error" }, message);
    return new HttpRequestException(message, null, status);
  }
  private async Task<Dictionary<string, string>> Request(string operation, CancellationToken cancel, Dictionary<string, string>? updates = null)
  {
    HttpRequestException? previous;
    long version;
    lock (gate)
    {
      if (updates == null && operation != "isAvailable" && cache != null && Now - cachedAt < ttl) return cache;
      version = generation;
      previous = denial;
    }
    if (config["DOPPLER_TOKEN"] is not { Length: > 0 } token)
      throw Failure(operation, "Doppler token not configured. Set DOPPLER_TOKEN or pass token option.");
    var project = config["DOPPLER_PROJECT"];
    var environment = config["DOPPLER_CONFIG"];
    string url = Endpoint;
    if (updates == null)
    {
      url += "/download?format=json";
      if (!string.IsNullOrEmpty(project)) url += "&project=" + WebUtility.UrlEncode(project);
      if (!string.IsNullOrEmpty(environment)) url += "&config=" + WebUtility.UrlEncode(environment);
    }
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(10000);
    using var request = new HttpRequestMessage(updates == null ? HttpMethod.Get : HttpMethod.Post, url);
    HttpResponseMessage response;
    try
    {
      request.Headers.Authorization = new("Bearer", token);
      if (updates != null) request.Content = JsonContent.Create(new { project, config = environment, secrets = updates }, options: new JsonSerializerOptions { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull });
      response = await http.SendAsync(request, timeout.Token);
    }
    catch (Exception) when (!cancel.IsCancellationRequested)
    {
      var failure = Failure(operation, "Doppler network request failed.");
      lock (gate) throw denied || previous != denial ? denial! : failure;
    }
    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        var failure = Failure(operation, $"Doppler API error: {(int)response.StatusCode}", response.StatusCode);
        lock (gate)
        {
          if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
          {
            denied = true; denial = failure; cache = null; generation++;
          }
          throw denied || previous != denial ? denial! : failure;
        }
      }
      lock (gate)
      {
        if (previous != denial) throw denial!;
        denied = false;
        if (updates != null) { cache = null; generation++; return []; }
      }
      Dictionary<string, string>? data;
      try
      {
        data = await response.Content.ReadFromJsonAsync<Dictionary<string, string>>(timeout.Token);
        if (data == null || data.Values.Any(v => v == null)) throw new JsonException();
      }
      catch (Exception) when (!cancel.IsCancellationRequested)
      {
        var failure = Failure(operation, "Doppler returned an invalid secret map.");
        lock (gate) throw previous != denial ? denial! : failure;
      }
      lock (gate)
      {
        if (previous != denial) throw denial!;
        if (version == generation) { cache = data; cachedAt = Now; }
        return data;
      }
    }
  }
  private async Task<Dictionary<string, string?>> Read(string operation, string[] keys, CancellationToken cancel)
  {
    try
    {
      var values = await Request(operation, cancel);
      return keys.Distinct().ToDictionary(k => k, k => values.GetValueOrDefault(k));
    }
    catch (HttpRequestException e) when (e.StatusCode is not (HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized))
    {
      if (!fallback) { logger.LogError("Doppler {Operation}() failed and fallbackToEnv is disabled.", operation); throw; }
      logger.LogError("Doppler {Operation}() failed; falling back to process.env (values may be stale or wrong).", operation);
      return keys.Distinct().ToDictionary(k => k, Environment.GetEnvironmentVariable);
    }
  }
  public async Task<string?> GetAsync(string name, CancellationToken cancel = default) => (await Read("get", [name], cancel))[name];
  public Task<Dictionary<string, string?>> GetManyAsync(string[] keys, CancellationToken cancel = default) => Read("getMany", keys, cancel);
  public async Task SetAsync(string key, string value, CancellationToken cancel = default) => await Request("set", cancel, new() { { key, value } });
  public async Task DeleteAsync(string key, CancellationToken cancel = default) => await Request("delete", cancel, new() { { key, "" } });
  public async Task<bool> IsAvailable(CancellationToken cancel = default)
  {
    try { await Request("isAvailable", cancel); return true; }
    catch (HttpRequestException) { return false; }
  }
  public async Task SyncToEnv(string[] keys, CancellationToken cancel = default)
  {
    try
    {
      var values = await Request("syncToEnv", cancel);
      foreach (var key in keys) if (values.TryGetValue(key, out var value)) Environment.SetEnvironmentVariable(key, value);
    }
    catch (HttpRequestException) { logger.LogWarning("Failed to sync secrets from Doppler."); }
  }
}
