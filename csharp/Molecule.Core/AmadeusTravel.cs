using System.Globalization;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using Molecule.Core.Delegates;

namespace Molecule.Core;

internal sealed class AmadeusClient
{
  const string TestBaseUrl = "https://test.api.amadeus.com";
  const string ProductionBaseUrl = "https://api.amadeus.com";

  readonly HttpClient http;
  readonly string? clientId;
  readonly string? clientSecret;
  readonly string baseUrl;
  readonly TimeProvider clock;
  readonly int skewSeconds;
  readonly Lock tokenGate = new();
  string? cachedToken;
  long expiresAtMs;

  public AmadeusClient(
    HttpClient http,
    IConfiguration? config = null,
    string? clientId = null,
    string? clientSecret = null,
    string? baseUrl = null,
    bool? useProduction = null,
    int skewSeconds = 30,
    TimeProvider? clock = null)
  {
    this.http = http;
    this.clientId = clientId ?? config?["AMADEUS_CLIENT_ID"];
    this.clientSecret = clientSecret ?? config?["AMADEUS_CLIENT_SECRET"];
    var prod = useProduction ?? string.Equals(config?["AMADEUS_USE_PRODUCTION"], "true", StringComparison.Ordinal);
    this.baseUrl = (baseUrl ?? config?["AMADEUS_BASE_URL"] ?? (prod ? ProductionBaseUrl : TestBaseUrl)).TrimEnd('/');
    this.skewSeconds = skewSeconds;
    this.clock = clock ?? TimeProvider.System;
  }

  public string BaseUrl => baseUrl;

  public (string Id, string Secret) RequireCredentials()
  {
    if (string.IsNullOrEmpty(clientId) || string.IsNullOrEmpty(clientSecret))
      throw new InvalidOperationException("Amadeus credentials not configured. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET.");
    return (clientId, clientSecret);
  }

  public async Task<string> GetTokenAsync()
  {
    var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
    lock (tokenGate)
    {
      if (!string.IsNullOrEmpty(cachedToken) && now < expiresAtMs) return cachedToken;
    }

    var (id, secret) = RequireCredentials();
    using var req = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/v1/security/oauth2/token")
    {
      Content = new FormUrlEncodedContent(new Dictionary<string, string>
      {
        ["grant_type"] = "client_credentials",
        ["client_id"] = id,
        ["client_secret"] = secret,
      }),
    };
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    using var res = await http.SendAsync(req);
    if ((int)res.StatusCode == 429)
      throw new InvalidOperationException("Amadeus OAuth token request rate limited (HTTP 429)");
    if (!res.IsSuccessStatusCode)
      throw new InvalidOperationException($"Amadeus token mint failed with status {(int)res.StatusCode}");

    var text = await res.Content.ReadAsStringAsync();
    var obj = JsonNode.Parse(text)?.AsObject() ?? new JsonObject();
    var accessToken = obj["access_token"]?.GetValue<string>();
    if (string.IsNullOrEmpty(accessToken))
      throw new InvalidOperationException("Amadeus token mint returned no access_token");
    var expiresIn = obj["expires_in"]?.GetValue<int>() ?? 1799;

    lock (tokenGate)
    {
      cachedToken = accessToken;
      expiresAtMs = now + Math.Max(0, (long)(expiresIn - skewSeconds) * 1000L);
    }
    return accessToken;
  }

  public async Task<JsonObject> SendJsonAsync(HttpMethod method, string pathAndQuery, string? jsonBody = null, string? tokenOverride = null)
  {
    var token = tokenOverride ?? await GetTokenAsync();
    using var req = new HttpRequestMessage(method, $"{baseUrl}{pathAndQuery}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    if (jsonBody != null)
      req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/vnd.amadeus+json");

    using var res = await http.SendAsync(req);
    if ((int)res.StatusCode == 429)
      throw new InvalidOperationException("Amadeus API rate limit exceeded (HTTP 429)");
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode)
      throw new InvalidOperationException($"Amadeus request failed with status {(int)res.StatusCode}");
    var parsed = JsonNode.Parse(text)?.AsObject() ?? new JsonObject();
    if (parsed["errors"] is JsonArray errors && errors.Count > 0)
    {
      var first = errors[0]?.AsObject();
      var detail = first?["detail"]?.GetValue<string>() ?? first?["title"]?.GetValue<string>() ?? "Unknown Amadeus error";
      throw new InvalidOperationException($"Amadeus rejected the request: {detail}");
    }
    return parsed;
  }

  public static string SumItineraryDurations(JsonArray itineraries)
  {
    int totalMinutes = 0;
    foreach (var item in itineraries)
    {
      var dur = item?["duration"]?.GetValue<string>();
      if (string.IsNullOrEmpty(dur)) continue;
      var m = Regex.Match(dur, @"^PT(?:(\d+)H)?(?:(\d+)M)?$");
      if (!m.Success) continue;
      int h = m.Groups[1].Success ? int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) : 0;
      int min = m.Groups[2].Success ? int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) : 0;
      totalMinutes += h * 60 + min;
    }
    if (totalMinutes == 0) return "PT0M";
    int hh = totalMinutes / 60;
    int mm = totalMinutes % 60;
    if (hh == 0) return $"PT{mm}M";
    if (mm == 0) return $"PT{hh}H";
    return $"PT{hh}H{mm}M";
  }

  public static string QueryString(IEnumerable<(string Key, string Value)> pairs) =>
    string.Join('&', pairs.Select(p => $"{Uri.EscapeDataString(p.Key)}={Uri.EscapeDataString(p.Value)}"));

  public static JsonElement ToElement(JsonNode node)
  {
    using var doc = JsonDocument.Parse(node.ToJsonString());
    return doc.RootElement.Clone();
  }
}

public sealed class AmadeusFlights : IFlightsProvider
{
  static readonly Dictionary<string, string> CabinToAmadeus = new(StringComparer.Ordinal)
  {
    ["economy"] = "ECONOMY",
    ["premium-economy"] = "PREMIUM_ECONOMY",
    ["business"] = "BUSINESS",
    ["first"] = "FIRST",
  };

  static readonly Dictionary<string, string> AmadeusToCabin = new(StringComparer.Ordinal)
  {
    ["ECONOMY"] = "economy",
    ["PREMIUM_ECONOMY"] = "premium-economy",
    ["BUSINESS"] = "business",
    ["FIRST"] = "first",
  };

  static readonly Dictionary<string, string> TravelerTypeMap = new(StringComparer.Ordinal)
  {
    ["ADULT"] = "adult",
    ["CHILD"] = "child",
    ["HELD_INFANT"] = "held-infant",
    ["SEATED_INFANT"] = "seated-infant",
  };

  readonly AmadeusClient client;
  readonly int cacheCapacity;
  readonly OrderedDictionary<string, JsonObject> cache = [];
  readonly Lock cacheGate = new();
  readonly TimeProvider clock;

  public AmadeusFlights(
    HttpClient http,
    IConfiguration? config = null,
    string? clientId = null,
    string? clientSecret = null,
    string? baseUrl = null,
    bool? useProduction = null,
    int offerCacheSize = 1000,
    TimeProvider? clock = null)
  {
    client = new AmadeusClient(http, config, clientId, clientSecret, baseUrl, useProduction, clock: clock);
    cacheCapacity = Math.Max(1, offerCacheSize);
    this.clock = clock ?? TimeProvider.System;
  }

  void CachePut(string id, JsonObject offer)
  {
    lock (cacheGate)
    {
      cache.Remove(id);
      cache[id] = (JsonObject)offer.DeepClone();
      while (cache.Count > cacheCapacity) cache.RemoveAt(0);
    }
  }

  JsonObject? CacheGet(string id)
  {
    lock (cacheGate) return cache.TryGetValue(id, out var found) ? (JsonObject)found.DeepClone() : null;
  }

  static JsonObject MapSegment(JsonObject raw) => new()
  {
    ["departure"] = new JsonObject
    {
      ["airport"] = raw["departure"]?["iataCode"]?.GetValue<string>() ?? "",
      ["at"] = raw["departure"]?["at"]?.GetValue<string>() ?? "",
      ["terminal"] = raw["departure"]?["terminal"]?.DeepClone(),
    },
    ["arrival"] = new JsonObject
    {
      ["airport"] = raw["arrival"]?["iataCode"]?.GetValue<string>() ?? "",
      ["at"] = raw["arrival"]?["at"]?.GetValue<string>() ?? "",
      ["terminal"] = raw["arrival"]?["terminal"]?.DeepClone(),
    },
    ["carrier"] = raw["carrierCode"]?.GetValue<string>() ?? "",
    ["flightNumber"] = raw["number"]?.GetValue<string>() ?? "",
    ["aircraft"] = raw["aircraft"]?["code"]?.DeepClone(),
    ["duration"] = raw["duration"]?.DeepClone(),
  };

  static JsonObject MapTravelerPricing(JsonObject row)
  {
    var totalStr = row["price"]?["total"]?.GetValue<string>();
    var price = double.TryParse(totalStr, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) ? parsed : 0.0;
    var rawType = row["travelerType"]?.GetValue<string>() ?? "";
    var tType = TravelerTypeMap.GetValueOrDefault(rawType, "adult");

    string? cabin = null;
    if (row["fareDetailsBySegment"] is JsonArray fds && fds.Count > 0)
    {
      var first = fds[0]?["cabin"]?.GetValue<string>();
      if (!string.IsNullOrEmpty(first) && fds.All(f => f?["cabin"]?.GetValue<string>() == first))
        cabin = AmadeusToCabin.GetValueOrDefault(first);
    }

    return new JsonObject
    {
      ["travelerId"] = row["travelerId"]?.GetValue<string>() ?? "",
      ["travelerType"] = tType,
      ["price"] = price,
      ["cabin"] = cabin,
    };
  }

  static JsonObject MapOffer(JsonObject raw)
  {
    var segments = new JsonArray();
    var itineraries = raw["itineraries"] as JsonArray ?? new JsonArray();
    foreach (var it in itineraries)
    {
      if (it?["segments"] is not JsonArray segs) continue;
      foreach (var s in segs) if (s is JsonObject so) segments.Add(MapSegment(so));
    }
    var priceObj = raw["price"]?.AsObject();
    var totalRaw = priceObj?["grandTotal"]?.GetValue<string>() ?? priceObj?["total"]?.GetValue<string>() ?? "0";
    var total = double.Parse(totalRaw, CultureInfo.InvariantCulture);
    return new JsonObject
    {
      ["id"] = raw["id"]?.GetValue<string>() ?? "",
      ["price"] = total,
      ["currency"] = priceObj?["currency"]?.GetValue<string>() ?? "",
      ["segments"] = segments,
      ["duration"] = AmadeusClient.SumItineraryDurations(itineraries),
    };
  }

  public async Task<JsonElement[]> SearchFlights(JsonElement options)
  {
    client.RequireCredentials();
    var cabin = options.TryGetProperty("cabin", out var cProp) && cProp.ValueKind == JsonValueKind.String ? cProp.GetString()! : "economy";
    var adults = options.TryGetProperty("adults", out var aProp) && aProp.ValueKind == JsonValueKind.Number ? aProp.GetInt32() : 1;
    var pairs = new List<(string, string)>
    {
      ("originLocationCode", options.GetProperty("origin").GetString()!),
      ("destinationLocationCode", options.GetProperty("destination").GetString()!),
      ("departureDate", options.GetProperty("departureDate").GetString()!),
      ("adults", adults.ToString(CultureInfo.InvariantCulture)),
      ("travelClass", CabinToAmadeus.GetValueOrDefault(cabin, "ECONOMY")),
      ("nonStop", "false"),
    };
    if (options.TryGetProperty("returnDate", out var ret) && ret.ValueKind == JsonValueKind.String)
      pairs.Add(("returnDate", ret.GetString()!));
    if (options.TryGetProperty("children", out var ch) && ch.ValueKind == JsonValueKind.Number && ch.GetInt32() > 0)
      pairs.Add(("children", ch.GetInt32().ToString(CultureInfo.InvariantCulture)));
    if (options.TryGetProperty("infants", out var inf) && inf.ValueKind == JsonValueKind.Number && inf.GetInt32() > 0)
      pairs.Add(("infants", inf.GetInt32().ToString(CultureInfo.InvariantCulture)));
    if (options.TryGetProperty("maxResults", out var max) && max.ValueKind == JsonValueKind.Number && max.GetInt32() > 0)
      pairs.Add(("max", max.GetInt32().ToString(CultureInfo.InvariantCulture)));

    var data = await client.SendJsonAsync(HttpMethod.Get, $"/v2/shopping/flight-offers?{AmadeusClient.QueryString(pairs)}");
    var list = new List<JsonElement>();
    foreach (var item in data["data"] as JsonArray ?? [])
    {
      if (item is not JsonObject raw) continue;
      var id = raw["id"]?.GetValue<string>();
      if (!string.IsNullOrEmpty(id)) CachePut(id, raw);
      list.Add(AmadeusClient.ToElement(MapOffer(raw)));
    }
    return [.. list];
  }

  async Task<JsonObject> FetchPricedOfferAsync(string offerId)
  {
    var cached = CacheGet(offerId) ?? throw new InvalidOperationException($"Unknown flight offer: {offerId}");
    client.RequireCredentials();
    var body = new JsonObject
    {
      ["data"] = new JsonObject
      {
        ["type"] = "flight-offers-pricing",
        ["flightOffers"] = new JsonArray(cached),
      },
    };
    var data = await client.SendJsonAsync(HttpMethod.Post, "/v1/shopping/flight-offers/pricing", body.ToJsonString());
    var priced = (data["data"]?["flightOffers"] as JsonArray)?[0]?.AsObject();
    return priced ?? throw new InvalidOperationException("Amadeus pricing response missing flight offer (502)");
  }

  public async Task<JsonElement> GetOffer(string offerId)
  {
    var priced = await FetchPricedOfferAsync(offerId);
    var detail = MapOffer(priced);
    if (priced["travelerPricings"] is JsonArray tps)
    {
      var mapped = new JsonArray();
      foreach (var row in tps) if (row is JsonObject o) mapped.Add(MapTravelerPricing(o));
      detail["travelerPricings"] = mapped;
    }
    else detail["travelerPricings"] = null;
    return AmadeusClient.ToElement(detail);
  }

  public async Task<JsonElement> PriceOffer(string offerId)
  {
    var priced = await FetchPricedOfferAsync(offerId);
    var priceObj = priced["price"]?.AsObject();
    var totalRaw = priceObj?["grandTotal"]?.GetValue<string>() ?? priceObj?["total"]?.GetValue<string>() ?? "0";
    JsonArray? mapped = null;
    if (priced["travelerPricings"] is JsonArray tps)
    {
      mapped = new JsonArray();
      foreach (var row in tps) if (row is JsonObject o) mapped.Add(MapTravelerPricing(o));
    }
    var result = new JsonObject
    {
      ["offerId"] = offerId,
      ["price"] = double.Parse(totalRaw, CultureInfo.InvariantCulture),
      ["currency"] = priceObj?["currency"]?.GetValue<string>() ?? "",
      ["travelerPricings"] = mapped,
      ["pricedAt"] = clock.GetUtcNow().ToString("O"),
    };
    return AmadeusClient.ToElement(result);
  }
}

public sealed class AmadeusHotels : IHotelsProvider
{
  static readonly Regex IsoDateRe = new(@"^\d{4}-\d{2}-\d{2}$", RegexOptions.CultureInvariant);
  readonly AmadeusClient client;

  public AmadeusHotels(
    HttpClient http,
    IConfiguration? config = null,
    string? clientId = null,
    string? clientSecret = null,
    string? baseUrl = null,
    bool? useProduction = null,
    TimeProvider? clock = null)
  {
    client = new AmadeusClient(http, config, clientId, clientSecret, baseUrl, useProduction, clock: clock);
  }

  static bool IsIsoDate(string? value) => !string.IsNullOrEmpty(value) && IsoDateRe.IsMatch(value);

  static JsonObject? MapAddress(JsonObject? raw)
  {
    if (raw == null) return null;
    var outObj = new JsonObject();
    if (raw["countryCode"]?.GetValue<string>() is { Length: > 0 } cc) outObj["countryCode"] = cc;
    if (raw["cityName"]?.GetValue<string>() is { Length: > 0 } cn) outObj["cityName"] = cn;
    if (raw["lines"] is JsonArray lines)
    {
      var joined = string.Join(", ", lines.Select(l => l?.GetValue<string>()).Where(s => !string.IsNullOrEmpty(s)));
      if (joined.Length > 0) outObj["line"] = joined;
    }
    if (raw["postalCode"]?.GetValue<string>() is { Length: > 0 } pc) outObj["postalCode"] = pc;
    return outObj.Count == 0 ? null : outObj;
  }

  internal static JsonObject? MapHotelOffer(string hotelId, JsonObject offer)
  {
    var id = offer["id"]?.GetValue<string>();
    var checkIn = offer["checkInDate"]?.GetValue<string>();
    var checkOut = offer["checkOutDate"]?.GetValue<string>();
    var totalStr = offer["price"]?["total"]?.GetValue<string>();
    var currency = offer["price"]?["currency"]?.GetValue<string>();
    if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(checkIn) || string.IsNullOrEmpty(checkOut) ||
        string.IsNullOrEmpty(totalStr) || string.IsNullOrEmpty(currency))
      return null;
    if (!double.TryParse(totalStr, NumberStyles.Float, CultureInfo.InvariantCulture, out var total) || !double.IsFinite(total))
      return null;

    var outObj = new JsonObject
    {
      ["offerId"] = id,
      ["hotelId"] = hotelId,
      ["checkInDate"] = checkIn,
      ["checkOutDate"] = checkOut,
      ["price"] = new JsonObject { ["total"] = total, ["currency"] = currency },
    };
    if (offer["room"]?["description"]?["text"]?.GetValue<string>() is { Length: > 0 } desc)
      outObj["roomDescription"] = desc;
    if (offer["guests"]?["adults"]?.GetValueKind() == JsonValueKind.Number)
      outObj["adults"] = offer["guests"]!["adults"]!.GetValue<int>();
    if (offer["rateCode"]?.GetValue<string>() is { Length: > 0 } rc)
      outObj["rateCode"] = rc;
    if (offer["policies"]?["cancellations"] is JsonArray canc)
    {
      if (canc.Count == 0 || canc.All(c => (c?["numberOfNights"]?.GetValue<int>() ?? 0) == 0))
        outObj["refundable"] = true;
      else if (canc.Any(c => (c?["numberOfNights"]?.GetValue<int>() ?? 0) > 0))
        outObj["refundable"] = false;
    }
    return outObj;
  }

  public async Task<JsonElement[]> SearchHotels(JsonElement criteria)
  {
    var checkIn = criteria.TryGetProperty("checkInDate", out var ci) ? ci.GetString() : null;
    var checkOut = criteria.TryGetProperty("checkOutDate", out var co) ? co.GetString() : null;
    if (!IsIsoDate(checkIn) || !IsIsoDate(checkOut))
      throw new ArgumentException("checkInDate and checkOutDate must be ISO YYYY-MM-DD strings");

    var hasCity = criteria.TryGetProperty("cityCode", out var cityProp) && cityProp.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(cityProp.GetString());
    var hasLoc = criteria.TryGetProperty("location", out var locProp) && locProp.ValueKind == JsonValueKind.Object;
    if (!hasCity && !hasLoc)
      throw new ArgumentException("searchHotels requires either cityCode or location");

    var token = await client.GetTokenAsync();
    var pairs = new List<(string, string)>();
    string path;
    if (hasLoc)
    {
      path = "/v1/reference-data/locations/hotels/by-geocode";
      pairs.Add(("latitude", locProp.GetProperty("lat").GetDouble().ToString("G15", CultureInfo.InvariantCulture)));
      pairs.Add(("longitude", locProp.GetProperty("lon").GetDouble().ToString("G15", CultureInfo.InvariantCulture)));
      if (locProp.TryGetProperty("radius", out var rad) && rad.ValueKind == JsonValueKind.Number)
        pairs.Add(("radius", rad.GetDouble().ToString("G15", CultureInfo.InvariantCulture)));
    }
    else
    {
      path = "/v1/reference-data/locations/hotels/by-city";
      pairs.Add(("cityCode", cityProp.GetString()!));
    }
    if (criteria.TryGetProperty("ratings", out var rats) && rats.ValueKind == JsonValueKind.Array && rats.GetArrayLength() > 0)
      pairs.Add(("ratings", string.Join(',', rats.EnumerateArray().Select(r => r.ToString()))));

    var locations = await client.SendJsonAsync(HttpMethod.Get, $"{path}?{AmadeusClient.QueryString(pairs)}", tokenOverride: token);
    var hits = new List<JsonObject>();
    var byId = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
    foreach (var item in locations["data"] as JsonArray ?? [])
    {
      if (item is not JsonObject row) continue;
      var hotelId = row["hotelId"]?.GetValue<string>();
      if (string.IsNullOrEmpty(hotelId)) continue;
      var hit = new JsonObject
      {
        ["hotelId"] = hotelId,
        ["name"] = row["name"]?.GetValue<string>() ?? hotelId,
      };
      if (row["iataCode"]?.GetValue<string>() is { Length: > 0 } iata) hit["cityCode"] = iata;
      if (row["rating"] is { } rNode)
      {
        if (rNode.GetValueKind() == JsonValueKind.Number) hit["rating"] = rNode.GetValue<double>();
        else if (rNode.GetValueKind() == JsonValueKind.String && double.TryParse(rNode.GetValue<string>(), NumberStyles.Float, CultureInfo.InvariantCulture, out var rn)) hit["rating"] = rn;
      }
      if (row["geoCode"] is JsonObject geo)
      {
        if (geo["latitude"]?.GetValueKind() == JsonValueKind.Number) hit["latitude"] = geo["latitude"]!.GetValue<double>();
        if (geo["longitude"]?.GetValueKind() == JsonValueKind.Number) hit["longitude"] = geo["longitude"]!.GetValue<double>();
      }
      if (MapAddress(row["address"] as JsonObject) is { } addr) hit["address"] = addr;
      if (row["distance"]?["value"]?.GetValueKind() == JsonValueKind.Number) hit["distance"] = row["distance"]!["value"]!.GetValue<double>();
      hits.Add(hit);
      byId[hotelId] = hit;
    }

    if (hits.Count == 0) return [];

    var adults = criteria.TryGetProperty("adults", out var aProp) && aProp.ValueKind == JsonValueKind.Number ? aProp.GetInt32() : 1;
    var rooms = criteria.TryGetProperty("rooms", out var rmProp) && rmProp.ValueKind == JsonValueKind.Number ? rmProp.GetInt32() : 1;

    foreach (var batch in hits.Select(h => h["hotelId"]!.GetValue<string>()).Chunk(20))
    {
      var offerParams = AmadeusClient.QueryString([
        ("hotelIds", string.Join(',', batch)),
        ("checkInDate", checkIn!),
        ("checkOutDate", checkOut!),
        ("adults", adults.ToString(CultureInfo.InvariantCulture)),
        ("roomQuantity", rooms.ToString(CultureInfo.InvariantCulture)),
      ]);
      try
      {
        var offers = await client.SendJsonAsync(HttpMethod.Get, $"/v3/shopping/hotel-offers?{offerParams}", tokenOverride: token);
        foreach (var h in offers["data"] as JsonArray ?? [])
        {
          var id = h?["hotel"]?["hotelId"]?.GetValue<string>();
          if (string.IsNullOrEmpty(id) || !byId.TryGetValue(id, out var target)) continue;
          var cheapest = (h?["offers"] as JsonArray ?? [])
            .OfType<JsonObject>()
            .Select(o => MapHotelOffer(id, o))
            .Where(o => o != null)
            .OrderBy(o => o!["price"]!["total"]!.GetValue<double>())
            .FirstOrDefault();
          if (cheapest != null)
            target["fromPrice"] = cheapest["price"]!.DeepClone();
        }
      }
      catch
      {
        // Per-batch enrichment failures are non-fatal.
      }
    }

    return hits.Select(AmadeusClient.ToElement).ToArray();
  }

  public async Task<JsonElement[]> GetHotelOffers(JsonElement hotelId, JsonElement criteria)
  {
    var id = hotelId.GetString()!;
    var checkIn = criteria.TryGetProperty("checkInDate", out var ci) ? ci.GetString() : null;
    var checkOut = criteria.TryGetProperty("checkOutDate", out var co) ? co.GetString() : null;
    if (!IsIsoDate(checkIn) || !IsIsoDate(checkOut))
      throw new ArgumentException("checkInDate and checkOutDate must be ISO YYYY-MM-DD strings");
    var adults = criteria.TryGetProperty("adults", out var aProp) && aProp.ValueKind == JsonValueKind.Number ? aProp.GetInt32() : 1;

    var q = AmadeusClient.QueryString([
      ("hotelIds", id),
      ("checkInDate", checkIn!),
      ("checkOutDate", checkOut!),
      ("adults", adults.ToString(CultureInfo.InvariantCulture)),
    ]);
    var body = await client.SendJsonAsync(HttpMethod.Get, $"/v3/shopping/hotel-offers?{q}");
    var results = new List<JsonElement>();
    foreach (var hit in body["data"] as JsonArray ?? [])
    {
      var hid = hit?["hotel"]?["hotelId"]?.GetValue<string>() ?? id;
      foreach (var raw in hit?["offers"] as JsonArray ?? [])
      {
        if (raw is JsonObject o && MapHotelOffer(hid, o) is { } mapped)
          results.Add(AmadeusClient.ToElement(mapped));
      }
    }
    return [.. results];
  }

  public Task<JsonElement> BookHotel(JsonElement offerId, JsonElement guestInfo) =>
    Task.FromException<JsonElement>(new NotSupportedException(
      "Amadeus hotels bond does not support direct booking. Use the provider-hosted checkout flow."));
}

public sealed class AmadeusTravel : ITravelProvider
{
  readonly AmadeusClient client;

  public AmadeusTravel(
    HttpClient http,
    IConfiguration? config = null,
    string? clientId = null,
    string? clientSecret = null,
    string? baseUrl = null,
    bool? useProduction = null,
    TimeProvider? clock = null)
  {
    client = new AmadeusClient(http, config, clientId, clientSecret, baseUrl, useProduction, clock: clock);
  }

  static JsonObject MapFlight(JsonObject raw)
  {
    var segments = new JsonArray();
    var itineraries = raw["itineraries"] as JsonArray ?? new JsonArray();
    foreach (var it in itineraries)
    {
      foreach (var seg in it?["segments"] as JsonArray ?? [])
      {
        if (seg is not JsonObject s) continue;
        segments.Add(new JsonObject
        {
          ["departure"] = new JsonObject
          {
            ["airport"] = s["departure"]?["iataCode"]?.GetValue<string>() ?? "",
            ["at"] = s["departure"]?["at"]?.GetValue<string>() ?? "",
            ["terminal"] = s["departure"]?["terminal"]?.DeepClone(),
          },
          ["arrival"] = new JsonObject
          {
            ["airport"] = s["arrival"]?["iataCode"]?.GetValue<string>() ?? "",
            ["at"] = s["arrival"]?["at"]?.GetValue<string>() ?? "",
            ["terminal"] = s["arrival"]?["terminal"]?.DeepClone(),
          },
          ["carrier"] = s["carrierCode"]?.GetValue<string>() ?? "",
          ["flightNumber"] = s["number"]?.GetValue<string>() ?? "",
          ["duration"] = s["duration"]?.DeepClone(),
        });
      }
    }
    var priceObj = raw["price"]?.AsObject();
    var totalRaw = priceObj?["grandTotal"]?.GetValue<string>() ?? priceObj?["total"]?.GetValue<string>() ?? "0";
    return new JsonObject
    {
      ["id"] = raw["id"]?.GetValue<string>() ?? "",
      ["price"] = new JsonObject
      {
        ["total"] = double.Parse(totalRaw, CultureInfo.InvariantCulture),
        ["currency"] = priceObj?["currency"]?.GetValue<string>() ?? "",
      },
      ["segments"] = segments,
      ["duration"] = AmadeusClient.SumItineraryDurations(itineraries),
    };
  }

  static JsonObject? MapActivity(JsonObject raw)
  {
    var id = raw["id"]?.GetValue<string>();
    var name = raw["name"]?.GetValue<string>();
    var amountStr = raw["price"]?["amount"]?.GetValue<string>();
    var currency = raw["price"]?["currencyCode"]?.GetValue<string>();
    if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(name) || string.IsNullOrEmpty(amountStr) || string.IsNullOrEmpty(currency))
      return null;
    if (!double.TryParse(amountStr, NumberStyles.Float, CultureInfo.InvariantCulture, out var total) || !double.IsFinite(total))
      return null;

    var outObj = new JsonObject
    {
      ["id"] = id,
      ["name"] = name,
      ["price"] = new JsonObject { ["total"] = total, ["currency"] = currency },
    };
    var desc = raw["shortDescription"]?.GetValue<string>() ?? raw["description"]?.GetValue<string>();
    if (!string.IsNullOrEmpty(desc)) outObj["description"] = desc;
    if (raw["geoCode"]?["latitude"]?.GetValueKind() == JsonValueKind.Number &&
        raw["geoCode"]?["longitude"]?.GetValueKind() == JsonValueKind.Number)
      outObj["location"] = new JsonObject
      {
        ["lat"] = raw["geoCode"]!["latitude"]!.GetValue<double>(),
        ["lon"] = raw["geoCode"]!["longitude"]!.GetValue<double>(),
      };
    if (raw["pictures"] is JsonArray pics && pics.Count > 0 && pics[0]?.GetValue<string>() is { Length: > 0 } pic)
      outObj["pictureUrl"] = pic;
    if (raw["bookingLink"]?.GetValue<string>() is { Length: > 0 } link) outObj["bookingUrl"] = link;
    if (raw["minimumDuration"]?.GetValue<string>() is { Length: > 0 } md) outObj["minimumDuration"] = md;
    return outObj;
  }

  async Task<JsonArray> FetchActivitiesAtPointAsync(double lat, double lon, int? maxResults, string token)
  {
    var q = AmadeusClient.QueryString([
      ("latitude", lat.ToString("G15", CultureInfo.InvariantCulture)),
      ("longitude", lon.ToString("G15", CultureInfo.InvariantCulture)),
    ]);
    var body = await client.SendJsonAsync(HttpMethod.Get, $"/v1/shopping/activities?{q}", tokenOverride: token);
    var list = new JsonArray();
    foreach (var row in body["data"] as JsonArray ?? [])
    {
      if (row is JsonObject o && MapActivity(o) is { } mapped) list.Add(mapped);
      if (maxResults is > 0 && list.Count >= maxResults) break;
    }
    return list;
  }

  async Task<JsonArray> FetchActivitiesForCityAsync(string cityCode, int? maxResults, string token)
  {
    var q = AmadeusClient.QueryString([("keyword", cityCode), ("max", "1")]);
    var cities = await client.SendJsonAsync(HttpMethod.Get, $"/v1/reference-data/locations/cities?{q}", tokenOverride: token);
    foreach (var row in cities["data"] as JsonArray ?? [])
    {
      if (row?["geoCode"]?["latitude"]?.GetValueKind() == JsonValueKind.Number &&
          row?["geoCode"]?["longitude"]?.GetValueKind() == JsonValueKind.Number)
        return await FetchActivitiesAtPointAsync(
          row["geoCode"]!["latitude"]!.GetValue<double>(),
          row["geoCode"]!["longitude"]!.GetValue<double>(),
          maxResults,
          token);
    }
    return [];
  }

  public async Task<JsonElement> SearchTripOptions(JsonElement options)
  {
    var token = await client.GetTokenAsync();
    var includeFlights = !options.TryGetProperty("includeFlights", out var ifp) || ifp.GetBoolean();
    var includeHotels = !options.TryGetProperty("includeHotels", out var ihp) || ihp.GetBoolean();
    var includeActivities = options.TryGetProperty("includeActivities", out var iap) && iap.GetBoolean();
    var maxPerCat = options.TryGetProperty("maxResultsPerCategory", out var mp) && mp.ValueKind == JsonValueKind.Number ? (int?)mp.GetInt32() : null;
    var adults = options.TryGetProperty("travelers", out var tv) && tv.TryGetProperty("adults", out var ad) ? ad.GetInt32() : 1;
    var dest = options.GetProperty("destination").GetString()!;

    var flights = new JsonArray();
    var hotels = new JsonArray();
    var activities = new JsonArray();

    if (includeFlights)
    {
      var pairs = new List<(string, string)>
      {
        ("originLocationCode", options.GetProperty("origin").GetString()!),
        ("destinationLocationCode", dest),
        ("departureDate", options.GetProperty("departureDate").GetString()!),
        ("adults", adults.ToString(CultureInfo.InvariantCulture)),
      };
      if (options.TryGetProperty("returnDate", out var rd) && rd.ValueKind == JsonValueKind.String) pairs.Add(("returnDate", rd.GetString()!));
      if (maxPerCat is > 0) pairs.Add(("max", maxPerCat.Value.ToString(CultureInfo.InvariantCulture)));
      var body = await client.SendJsonAsync(HttpMethod.Get, $"/v2/shopping/flight-offers?{AmadeusClient.QueryString(pairs)}", tokenOverride: token);
      foreach (var item in body["data"] as JsonArray ?? [])
        if (item is JsonObject o) flights.Add(MapFlight(o));
    }

    if (includeHotels && options.TryGetProperty("returnDate", out var retDate) && retDate.ValueKind == JsonValueKind.String)
    {
      var maxHotels = maxPerCat is > 0 ? maxPerCat.Value : 20;
      var locBody = await client.SendJsonAsync(HttpMethod.Get, $"/v1/reference-data/locations/hotels/by-city?{AmadeusClient.QueryString([("cityCode", dest)])}", tokenOverride: token);
      var ids = (locBody["data"] as JsonArray ?? [])
        .Select(r => r?["hotelId"]?.GetValue<string>())
        .Where(id => !string.IsNullOrEmpty(id))
        .Take(maxHotels)
        .Cast<string>()
        .ToArray();
      if (ids.Length > 0)
      {
        var q = AmadeusClient.QueryString([
          ("hotelIds", string.Join(',', ids)),
          ("checkInDate", options.GetProperty("departureDate").GetString()!),
          ("checkOutDate", retDate.GetString()!),
          ("adults", adults.ToString(CultureInfo.InvariantCulture)),
        ]);
        var offersBody = await client.SendJsonAsync(HttpMethod.Get, $"/v3/shopping/hotel-offers?{q}", tokenOverride: token);
        foreach (var hit in offersBody["data"] as JsonArray ?? [])
        {
          var hid = hit?["hotel"]?["hotelId"]?.GetValue<string>();
          var hname = hit?["hotel"]?["name"]?.GetValue<string>();
          if (string.IsNullOrEmpty(hid) || hname == null) continue;
          foreach (var raw in hit?["offers"] as JsonArray ?? [])
          {
            if (raw is not JsonObject ro || AmadeusHotels.MapHotelOffer(hid, ro) is not { } baseOffer) continue;
            var mapped = new JsonObject
            {
              ["id"] = baseOffer["offerId"]!.GetValue<string>(),
              ["hotelId"] = hid,
              ["name"] = hname,
              ["price"] = baseOffer["price"]!.DeepClone(),
              ["checkInDate"] = baseOffer["checkInDate"]!.GetValue<string>(),
              ["checkOutDate"] = baseOffer["checkOutDate"]!.GetValue<string>(),
            };
            if (baseOffer["roomDescription"] != null) mapped["roomDescription"] = baseOffer["roomDescription"]!.DeepClone();
            if (baseOffer["refundable"] != null) mapped["refundable"] = baseOffer["refundable"]!.DeepClone();
            hotels.Add(mapped);
            if (hotels.Count >= maxHotels) break;
          }
          if (hotels.Count >= maxHotels) break;
        }
      }
    }

    if (includeActivities)
      activities = await FetchActivitiesForCityAsync(dest, maxPerCat, token);

    return AmadeusClient.ToElement(new JsonObject
    {
      ["flights"] = flights,
      ["hotels"] = hotels,
      ["cars"] = new JsonArray(),
      ["activities"] = activities,
    });
  }

  public async Task<JsonElement[]> SearchActivities(JsonElement options)
  {
    var token = await client.GetTokenAsync();
    var maxResults = options.TryGetProperty("maxResults", out var mp) && mp.ValueKind == JsonValueKind.Number ? (int?)mp.GetInt32() : null;
    var dest = options.GetProperty("destination");
    var list = dest.ValueKind == JsonValueKind.String
      ? await FetchActivitiesForCityAsync(dest.GetString()!, maxResults, token)
      : await FetchActivitiesAtPointAsync(dest.GetProperty("lat").GetDouble(), dest.GetProperty("lon").GetDouble(), maxResults, token);
    return list.Select(n => AmadeusClient.ToElement(n!)).ToArray();
  }

  public Task<JsonElement[]> SearchCars(JsonElement options) => Task.FromResult(Array.Empty<JsonElement>());
}
