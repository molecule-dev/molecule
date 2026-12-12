using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed record MapOptions(string? ApiKey = null, string? AccessToken = null, string? BaseUrl = null, string? Language = null, string? Region = null, string? Country = null, int Timeout = 10000);
public sealed class MapServices(HttpClient client, bool google, MapOptions config, TimeProvider? time = null) : IGeolocationProvider
{
  static string Number(double n) => n.ToString("R", System.Globalization.CultureInfo.InvariantCulture);
  public double Distance(JsonElement from, JsonElement to, JsonElement? unit = null) => Hosted.GeoDistance(from, to, unit);
  static JsonElement Compact(JsonObject obj)
  {
    foreach (var key in obj.Where(pair => pair.Value == null).Select(x => x.Key).ToArray()) obj.Remove(key);
    return JsonSerializer.SerializeToElement(obj);
  }
  static JsonElement GooglePlace(JsonNode row)
  {
    var components = row["address_components"]!.AsArray();
    string? Field(string key, bool shortName = false) => components.FirstOrDefault(c => c!["types"]!.AsArray().Any(t => t!.ToString() == key))?[shortName ? "short_name" : "long_name"]?.ToString();
    var address = Compact(new JsonObject
    {
      ["streetNumber"] = Field("street_number"),
      ["street"] = Field("route"),
      ["city"] = Field("locality") ?? Field("sublocality_level_1"),
      ["state"] = Field("administrative_area_level_1"),
      ["stateCode"] = Field("administrative_area_level_1", true),
      ["country"] = Field("country"),
      ["countryCode"] = Field("country", true),
      ["postalCode"] = Field("postal_code"),
      ["county"] = Field("administrative_area_level_2"),
      ["neighborhood"] = Field("neighborhood")
    });
    var geo = row["geometry"]!;
    var bounds = geo["bounds"] ?? geo["viewport"];
    JsonNode? Point(string key) => bounds == null ? null : new JsonObject { ["lat"] = bounds[key]!["lat"]!.DeepClone(), ["lng"] = bounds[key]!["lng"]!.DeepClone() };
    return Compact(new JsonObject { ["lat"] = geo["location"]!["lat"]!.DeepClone(), ["lng"] = geo["location"]!["lng"]!.DeepClone(), ["formattedAddress"] = row["formatted_address"]?.DeepClone(), ["components"] = address.Deserialize<JsonObject>(), ["placeId"] = row["place_id"]?.DeepClone(), ["bounds"] = bounds == null ? null : new JsonObject { ["northeast"] = Point("northeast"), ["southwest"] = Point("southwest") } });
  }
  static JsonElement MapboxPlace(JsonNode row)
  {
    var props = row["properties"]!;
    var ctx = props["context"];
    string? Field(string kind, string key = "name") => ctx?[kind]?[key]?.ToString();
    var address = Compact(new JsonObject
    {
      ["streetNumber"] = Field("address", "address_number") ?? Field("address", "street_number"),
      ["street"] = Field("street") ?? Field("address"),
      ["city"] = Field("place"),
      ["state"] = Field("region"),
      ["stateCode"] = Field("region", "region_code"),
      ["country"] = Field("country"),
      ["countryCode"] = Field("country", "country_code")?.ToUpperInvariant(),
      ["postalCode"] = Field("postcode"),
      ["county"] = Field("district"),
      ["neighborhood"] = Field("neighborhood")
    });
    var geo = row["geometry"]!["coordinates"]!;
    var box = row["bbox"];
    var bounds = box == null ? null : JsonSerializer.SerializeToNode(new { northeast = new { lat = box[3], lng = box[2] }, southwest = new { lat = box[1], lng = box[0] } });
    return Compact(new JsonObject { ["lat"] = geo[1]!.DeepClone(), ["lng"] = geo[0]!.DeepClone(), ["formattedAddress"] = (props["full_address"] ?? props["place_formatted"] ?? props["name"])?.DeepClone(), ["components"] = address.Deserialize<JsonObject>(), ["placeId"] = props["mapbox_id"]?.DeepClone(), ["bounds"] = bounds });
  }
  Dictionary<string, string> Fields()
  {
    Dictionary<string, string> fields = [];
    if (google)
    {
      fields["key"] = config.ApiKey ?? "";
      if (!string.IsNullOrEmpty(config.Language)) fields["language"] = config.Language;
      if (!string.IsNullOrEmpty(config.Region)) fields["region"] = config.Region;
    }
    return fields;
  }
  async Task<JsonObject> Request(string path, Dictionary<string, string> fields, string? feature = null)
  {
    var root = google ? new Uri(config.BaseUrl ?? "https://maps.googleapis.com").GetLeftPart(UriPartial.Authority) : config.BaseUrl ?? "https://api.mapbox.com";
    var url = root + path + "?" + string.Join("&", fields.Where(p => !google || p.Value != "").Select(p => p.Key + "=" + WebUtility.UrlEncode(p.Value)));
    using var timeout = new CancellationTokenSource(config.Timeout);
    using var response = await client.GetAsync(url, timeout.Token);
    if (!response.IsSuccessStatusCode) throw new HttpRequestException((google ? "Google Maps" : "Mapbox") + " API request failed with status " + (int)response.StatusCode);
    var data = (await response.Content.ReadFromJsonAsync<JsonObject>(timeout.Token))!;
    if (google && data["status"]?.ToString() != "OK" && (feature == "Timezone" || data["status"]?.ToString() != "ZERO_RESULTS")) throw new HttpRequestException($"Google {feature} API error: {data["status"]?.ToString() ?? "undefined"} — {data["error_message"]?.ToString() ?? "Unknown error"}");
    return data;
  }
  public Task<JsonElement[]> Geocode(string address) => Find(address, 0, 0);
  public Task<JsonElement[]> ReverseGeocode(double lat, double lng) => Find(null, lat, lng);
  async Task<JsonElement[]> Find(string? address, double lat, double lng)
  {
    var fields = Fields();
    if (google)
    {
      if (address == null) fields["latlng"] = Number(lat) + "," + Number(lng);
      else fields["address"] = address;
      var response = await Request("/maps/api/geocode/json", fields, "Geocoding");
      return (response["results"] as JsonArray ?? []).OfType<JsonNode>().Select(GooglePlace).ToArray();
    }
    if (address == null) { fields["longitude"] = Number(lng); fields["latitude"] = Number(lat); }
    else fields["q"] = address;
    fields["access_token"] = config.AccessToken ?? "";
    if (!string.IsNullOrEmpty(config.Language)) fields["language"] = config.Language;
    if (address != null && !string.IsNullOrEmpty(config.Country)) fields["country"] = config.Country;
    var data = await Request("/search/geocode/v6/" + (address == null ? "reverse" : "forward"), fields);
    return (data["features"] as JsonArray ?? []).OfType<JsonNode>().Select(MapboxPlace).ToArray();
  }
  public async Task<JsonElement[]> Autocomplete(string query, JsonElement? options = null)
  {
    var opts = options?.Deserialize<JsonObject>();
    var fields = Fields();
    var countries = opts?["countries"]?.Deserialize<string[]>() ?? [];
    var language = opts?["language"]?.ToString();
    var token = opts?["sessionToken"]?.ToString();
    var location = opts?["location"];
    var limit = opts?["limit"]?.GetValue<int>();
    if (google)
    {
      fields["input"] = query;
      if (location != null) fields["location"] = $"{location["lat"]},{location["lng"]}";
      if (opts?["radius"] is { } radius) fields["radius"] = radius.ToString();
      if (countries.Length > 0) fields["components"] = string.Join("|", countries.Select(c => "country:" + c));
      if (!string.IsNullOrEmpty(language)) fields["language"] = language;
      if (!string.IsNullOrEmpty(token)) fields["sessiontoken"] = token;
      var data = await Request("/maps/api/place/autocomplete/json", fields, "Places Autocomplete");
      var matches = data["predictions"] as JsonArray ?? [];
      var count = limit switch { null or 0 => matches.Count, < 0 => matches.Count + limit.Value, _ => limit.Value };
      return matches.OfType<JsonNode>().Take(count).Select(row => Compact(new JsonObject { ["placeId"] = row["place_id"]?.DeepClone(), ["mainText"] = row["structured_formatting"]!["main_text"]?.DeepClone(), ["secondaryText"] = row["structured_formatting"]!["secondary_text"]?.DeepClone(), ["description"] = row["description"]?.DeepClone() })).ToArray();
    }
    fields["q"] = query; fields["access_token"] = config.AccessToken ?? "";
    if ((language ?? config.Language) is { Length: > 0 } lang) fields["language"] = lang;
    if (countries.Length > 0) fields["country"] = string.Join(",", countries);
    else if (!string.IsNullOrEmpty(config.Country)) fields["country"] = config.Country;
    if (location != null) fields["proximity"] = $"{location["lng"]},{location["lat"]}";
    if (limit != null) fields["limit"] = Number(Math.Min(limit.Value, 10));
    if (!string.IsNullOrEmpty(token)) fields["session_token"] = token;
    var result = await Request("/search/searchbox/v1/suggest", fields);
    return (result["suggestions"] as JsonArray ?? []).OfType<JsonNode>().Select(s => JsonSerializer.SerializeToElement(new { placeId = s["mapbox_id"], mainText = s["name"], secondaryText = (s["place_formatted"] ?? s["full_address"])?.ToString() ?? "", description = s["full_address"] ?? s["place_formatted"] ?? s["name"] })).ToArray();
  }
  public async Task<JsonElement> GetTimezone(double lat, double lng)
  {
    if (!google) throw new NotSupportedException("The bonded geolocation provider does not support timezone lookups.");
    var fields = Fields();
    fields["location"] = Number(lat) + "," + Number(lng);
    fields["timestamp"] = (time ?? TimeProvider.System).GetUtcNow().ToUnixTimeSeconds().ToString();
    var data = await Request("/maps/api/timezone/json", fields, "Timezone");
    var result = new JsonObject();
    foreach (var key in new[] { "timeZoneId", "timeZoneName", "rawOffset", "dstOffset" }) if (data.ContainsKey(key)) result[key] = data[key]?.DeepClone();
    return JsonSerializer.SerializeToElement(result);
  }
}
