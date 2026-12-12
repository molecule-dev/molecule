using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Molecule.Core;

namespace Molecule.Api;

internal static class Settings
{
  public static string Required(this IConfiguration config, string name) =>
      config[name] is { Length: > 0 } value ? value : throw new InvalidOperationException($"Missing {name}.");
}

public sealed class PostHog(HttpClient http, IConfiguration config) : IAnalytics
{
  public async Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
  {
    var host = config["POSTHOG_HOST"] ?? "https://us.i.posthog.com";
    using var response = await http.PostAsJsonAsync(new Uri(new Uri(host), "/capture/"), new
    {
      api_key = config.Required("POSTHOG_API_KEY"),
      @event = name,
      distinct_id = userId,
      properties
    }, cancel);
    response.EnsureSuccessStatusCode();
  }
}

public sealed class Mixpanel(HttpClient http, IConfiguration config) : IAnalytics
{
  public async Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
  {
    var fields = new Dictionary<string, object>(properties) { ["distinct_id"] = userId, ["token"] = config.Required("MIXPANEL_TOKEN") };
    using var response = await http.PostAsJsonAsync("https://api.mixpanel.com/track?strict=1", new[] { new { @event = name, properties = fields } }, cancel);
    response.EnsureSuccessStatusCode();
  }
}

public sealed class EnvironmentSecrets : ISecrets
{
  public Task<string?> GetAsync(string name, CancellationToken cancel = default) => Task.FromResult(Environment.GetEnvironmentVariable(name));
}

public sealed class Doppler(HttpClient http, IConfiguration config, ILogger<Doppler> logger) : ISecrets
{
  private volatile bool denied;
  public async Task<string?> GetAsync(string name, CancellationToken cancel = default)
  {
    var fallback = config["DOPPLER_FALLBACK_TO_ENV"]?.ToLowerInvariant() is not ("false" or "0" or "off" or "no");
    try
    {
      var url = "https://api.doppler.com/v3/configs/config/secrets/download?format=json";
      if (config["DOPPLER_PROJECT"] is string project) url += "&project=" + Uri.EscapeDataString(project);
      if (config["DOPPLER_CONFIG"] is string environment) url += "&config=" + Uri.EscapeDataString(environment);
      using var request = new HttpRequestMessage(HttpMethod.Get, url);
      request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", config.Required("DOPPLER_TOKEN"));
      using var response = await http.SendAsync(request, cancel);
      if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) denied = true;
      response.EnsureSuccessStatusCode();
      denied = false;
      var values = await response.Content.ReadFromJsonAsync<Dictionary<string, string>>(cancel);
      return values?.GetValueOrDefault(name);
    }
    catch (Exception e) when (!denied && fallback && !cancel.IsCancellationRequested && e is HttpRequestException or InvalidOperationException or TaskCanceledException or JsonException)
    {
      logger.LogError("Doppler request failed. Falling back to the environment.");
      return Environment.GetEnvironmentVariable(name);
    }
  }
}
