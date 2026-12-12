using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed record OpenGeoConfig(string? BaseUrl = null, string? Language = null, string? Email = null, string UserAgent = "molecule-app", int Limit = 10, string[]? CountryCodes = null, int Timeout = 10000);

public sealed class OpenGeocoding(HttpClient client, bool photon, OpenGeoConfig config) : IGeolocationProvider
{
  static string Number(double n) => n.ToString("R", CultureInfo.InvariantCulture);
  public double Distance(JsonElement from, JsonElement to, JsonElement? unit = null) => Hosted.GeoDistance(from, to, unit);
  static string? Text(JsonNode? n)
  {
    if (n is JsonArray a) n = a.FirstOrDefault(value => value?.GetValueKind() == JsonValueKind.String && value.ToString() != "");
    return n?.GetValueKind() == JsonValueKind.String && n.ToString() != "" ? n.ToString() : null;
  }
  static string Join(string delimiter, params string?[] fields) => string.Join(delimiter, fields.Where(s => !string.IsNullOrEmpty(s)));
  JsonObject? Map(JsonNode row, bool suggest, string[]? countries)
  {
    var p = (photon ? row["properties"] : row["address"]) as JsonObject ?? new();
    string? Field(string key) => photon ? Text(p[key]) : p[key]?.ToString();
    var country = Field("country");
    var code = Field(photon ? "countrycode" : "country_code")?.ToUpperInvariant();
    if (photon && countries is { Length: > 0 } && !countries.Contains(code, StringComparer.OrdinalIgnoreCase)) return null;
    var city = photon ? Field("city") : Field("city") ?? Field("town") ?? Field("village") ?? Field("municipality");
    var street = Field(photon ? "street" : "road");
    var streetNumber = Field(photon ? "housenumber" : "house_number");
    var state = Field("state");
    var stateCode = photon ? null : Field("ISO3166-2-lvl4")?.Split('-').ElementAtOrDefault(1);
    var neighborhood = photon ? Field("district") : Field("neighbourhood") ?? Field("suburb");
    var components = new JsonObject { ["streetNumber"] = streetNumber, ["street"] = street, ["city"] = city, ["state"] = state, ["stateCode"] = stateCode, ["country"] = country, ["countryCode"] = code, ["postalCode"] = Field("postcode"), ["county"] = Field("county"), ["neighborhood"] = neighborhood };
    foreach (var key in components.Where(pair => pair.Value == null).Select(x => x.Key).ToArray()) components.Remove(key);
    double lat, lng;
    string formattedAddress;
    string? placeId = null;
    JsonNode? bounds = null;
    if (photon)
    {
      if (row["geometry"]?["coordinates"] is not JsonArray { Count: >= 2 } coords) return null;
      lat = ValidationMiddleware.Number(coords[1]); lng = ValidationMiddleware.Number(coords[0]);
      if (!double.IsFinite(lat) || !double.IsFinite(lng)) return null;
      var line = Join(" ", streetNumber, street);
      var name = Field("name");
      formattedAddress = Join(", ", name == line ? null : name, line, city, state, country);
      if (p.ContainsKey("osm_id") && Field("osm_type") is { } type && ValidationMiddleware.Number(p["osm_id"]) is double osmId && double.IsFinite(osmId)) placeId = "photon:" + type.ToLowerInvariant() + Number(osmId);
      if (p["extent"] is JsonArray { Count: 4 } extent)
      {
        var b = extent.Select(ValidationMiddleware.Number).ToArray();
        if (b.All(double.IsFinite)) bounds = JsonSerializer.SerializeToNode(new { northeast = new { lat = b[1], lng = b[2] }, southwest = new { lat = b[3], lng = b[0] } });
      }
    }
    else
    {
      lat = ValidationMiddleware.Number(row["lat"]); lng = ValidationMiddleware.Number(row["lon"]);
      formattedAddress = row["display_name"]!.ToString();
      placeId = row["place_id"]!.ToString();
      if (row["boundingbox"] is JsonArray { Count: 4 } box)
      {
        var b = box.Select(ValidationMiddleware.Number).ToArray();
        bounds = JsonSerializer.SerializeToNode(new { northeast = new { lat = b[1], lng = b[3] }, southwest = new { lat = b[0], lng = b[2] } });
      }
    }
    if (suggest)
    {
      string mainText = (photon ? null : row["name"]?.ToString()) ?? street ?? formattedAddress.Split(',')[0];
      var secondaryText = Join(", ", city, state ?? stateCode, country);
      return JsonSerializer.SerializeToNode(new { placeId = placeId ?? $"photon:{Number(lat)},{Number(lng)}", mainText, secondaryText, description = formattedAddress, location = new { lat, lng } })!.AsObject();
    }
    var result = new JsonObject { ["lat"] = lat, ["lng"] = lng, ["formattedAddress"] = formattedAddress, ["components"] = components };
    if (placeId != null) result["placeId"] = placeId;
    if (bounds != null) result["bounds"] = bounds;
    return result;
  }
  public Task<JsonElement[]> Geocode(string address) => Fetch(address, null);
  public Task<JsonElement[]> ReverseGeocode(double lat, double lng) => Fetch(null, null, lat, lng);
  public Task<JsonElement[]> Autocomplete(string query, JsonElement? options = null) => Fetch(query, options?.Deserialize<JsonObject>() ?? new());
  async Task<JsonElement[]> Fetch(string? query, JsonObject? suggest, double lat = 0, double lng = 0)
  {
    var url = photon ? (config.BaseUrl ?? "https://photon.komoot.io").TrimEnd('/') : config.BaseUrl ?? "https://nominatim.openstreetmap.org";
    var fields = new Dictionary<string, string>();
    if (!photon) { fields["format"] = "jsonv2"; fields["addressdetails"] = "1"; }
    var lang = photon ? "lang" : "accept-language";
    if (!string.IsNullOrEmpty(config.Language)) fields[lang] = config.Language;
    if (!photon && !string.IsNullOrEmpty(config.Email)) fields["email"] = config.Email;
    string[]? countries = null;
    if (query == null)
    {
      url += "/reverse";
      fields["lat"] = Number(lat); fields["lon"] = Number(lng);
      if (photon) fields["limit"] = "1";
    }
    else
    {
      url += photon ? "/api" : "/search";
      fields["q"] = query;
      int limit = photon ? Math.Clamp(config.Limit, 1, 50) : config.Limit;
      if (suggest != null) limit = suggest["limit"]?.GetValue<int>() ?? (photon ? limit : Math.Min(10, limit));
      fields["limit"] = Number(photon ? Math.Min(limit, 50) : limit);
      if (suggest?["language"]?.ToString() is { Length: > 0 } language) fields[lang] = language;
      countries = suggest?["countries"]?.Deserialize<string[]>() ?? config.CountryCodes;
      if (!photon)
      {
        if (countries is { Length: 0 }) countries = config.CountryCodes;
        if (countries is { Length: > 0 }) fields["countrycodes"] = string.Join(",", countries).ToLowerInvariant();
      }
      if (suggest?["location"] is JsonObject location)
      {
        lat = location["lat"]!.GetValue<double>(); lng = location["lng"]!.GetValue<double>();
        var radius = suggest["radius"]?.GetValue<double>();
        if (photon)
        {
          fields["lat"] = Number(lat); fields["lon"] = Number(lng);
          if (radius > 0) fields["zoom"] = Number(Math.Clamp(Math.Floor(Math.Log2(40075016 / radius.Value) + 0.5), 1, 16));
        }
        else
        {
          double dy = (radius ?? 50000) / 111320, dx = (radius ?? 50000) / (111320 * Math.Cos(lat * Math.PI / 180));
          fields["viewbox"] = string.Join(",", new[] { lng - dx, lat - dy, lng + dx, lat + dy }.Select(Number)); fields["bounded"] = "0";
        }
      }
    }
    using var req = new HttpRequestMessage(HttpMethod.Get, url + "?" + string.Join("&", fields.Select(p => p.Key + "=" + WebUtility.UrlEncode(p.Value))));
    req.Headers.Add("Accept", "application/json");
    if (!photon) req.Headers.Add("User-Agent", config.UserAgent);
    using var timeout = new CancellationTokenSource(config.Timeout);
    using var response = await client.SendAsync(req, timeout.Token);
    if (!response.IsSuccessStatusCode) throw new HttpRequestException((photon ? "Photon" : "Nominatim") + " API request failed with status " + (int)response.StatusCode);
    var data = await response.Content.ReadFromJsonAsync<JsonNode>(timeout.Token);
    if (!photon && query == null && data is JsonObject obj && obj.ContainsKey("error")) return [];
    var rows = photon ? data?["features"] as JsonArray ?? [] : query == null ? new JsonArray(data) : data!.AsArray();
    return rows.Select(row => Map(row!, suggest != null, countries)).OfType<JsonObject>().Select(row => JsonSerializer.SerializeToElement(row)).ToArray();
  }
}
