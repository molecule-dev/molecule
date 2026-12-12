using Fields = System.Collections.Generic.IReadOnlyDictionary<string, object>;
using System.Text.Json;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Api;

internal static class Settings
{
  public static string Required(this IConfiguration config, string name) =>
      config[name] is { Length: > 0 } value ? value : throw new InvalidOperationException($"Missing {name}.");
}

internal static class AnalyticsProperties
{
  public static Dictionary<string, object> Merge(Fields? additional, params (string Name, object? Value)[] input)
  {
    Dictionary<string, object> fields = [];
    foreach (var (name, value) in input) if (value != null) fields[name] = value;
    if (additional != null) foreach (var pair in additional) fields[pair.Key] = pair.Value;
    return fields;
  }
}
public sealed class PostHog(HttpClient http, IConfiguration config) : IAnalytics
{
  private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private async Task Capture(string name, string id, Fields? properties, DateTimeOffset? timestamp = null, CancellationToken cancel = default)
  {
    var host = config["POSTHOG_HOST"] ?? "https://us.i.posthog.com";
    using var response = await http.PostAsJsonAsync(new Uri(new Uri(host), "/capture/"), new
    {
      api_key = config.Required("POSTHOG_API_KEY"),
      @event = name,
      distinct_id = id,
      properties,
      timestamp = timestamp?.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture)
    }, Json, cancel);
    response.EnsureSuccessStatusCode();
  }
  public Task Identify(AnalyticsUser user) => Capture("$identify", user.UserId, new Dictionary<string, object>
  {
    ["$set"] = AnalyticsProperties.Merge(user.Traits, ("email", user.Email), ("name", user.Name))
  });
  public Task TrackAsync(string name, string userId, Fields properties, CancellationToken cancel = default) => Capture(name, userId, properties, cancel: cancel);
  public Task Track(AnalyticsEvent item) => Capture(item.Name, item.UserId ?? item.AnonymousId ?? "anonymous", item.Properties, item.Timestamp);
  public Task Page(AnalyticsPage page) => Capture("$pageview", page.UserId ?? page.AnonymousId ?? "anonymous", AnalyticsProperties.Merge(page.Properties,
    ("$current_url", page.Url), ("$pathname", page.Path), ("$referrer", page.Referrer), ("page_name", page.Name), ("page_category", page.Category)));
  public Task Group(string groupId, Fields? traits = null)
  {
    var type = config["POSTHOG_GROUP_TYPE"] ?? "company";
    return Capture("$groupidentify", $"${type}_{groupId}", AnalyticsProperties.Merge(null, ("$group_type", type), ("$group_key", groupId), ("$group_set", traits)));
  }
}

public sealed class Mixpanel(HttpClient http, IConfiguration config) : IAnalytics
{
  private async Task Send(string route, object data, CancellationToken cancel = default)
  {
    if (string.IsNullOrEmpty(config["MIXPANEL_TOKEN"])) return;
    var host = config["MIXPANEL_HOST"] ?? "api.mixpanel.com";
    using var response = await http.PostAsJsonAsync(new UriBuilder("https", host) { Path = route, Query = "strict=1" }.Uri, new[] { data }, cancel);
    response.EnsureSuccessStatusCode();
  }
  public Task Identify(AnalyticsUser user) => Send("engage", new Dictionary<string, object?>
  {
    ["$token"] = config["MIXPANEL_TOKEN"],
    ["$distinct_id"] = user.UserId,
    ["$set"] = AnalyticsProperties.Merge(user.Traits, ("$email", user.Email), ("$name", user.Name))
  });
  public Task Group(string groupId, Fields? traits = null) => Send("groups", new Dictionary<string, object?>
  {
    ["$token"] = config["MIXPANEL_TOKEN"],
    ["$group_key"] = config["MIXPANEL_GROUP_TYPE"] ?? "company",
    ["$group_id"] = groupId,
    ["$set"] = traits ?? new Dictionary<string, object>()
  });
  private Task Event(AnalyticsEvent item, CancellationToken cancel = default)
  {
    var properties = AnalyticsProperties.Merge(item.Properties, ("distinct_id", item.UserId ?? item.AnonymousId), ("time", item.Timestamp?.ToUnixTimeSeconds()));
    properties["token"] = config["MIXPANEL_TOKEN"] ?? "";
    return Send("track", new { @event = item.Name, properties }, cancel);
  }
  public Task TrackAsync(string name, string userId, Fields properties, CancellationToken cancel = default) => Event(new(name, properties, UserId: userId), cancel);
  public Task Track(AnalyticsEvent item) => Event(item);
  public Task Page(AnalyticsPage page) => Event(new("Page View", AnalyticsProperties.Merge(page.Properties,
    ("page_name", page.Name), ("page_category", page.Category), ("page_url", page.Url), ("page_path", page.Path), ("page_referrer", page.Referrer)), UserId: page.UserId, AnonymousId: page.AnonymousId));
}
