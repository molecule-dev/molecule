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
