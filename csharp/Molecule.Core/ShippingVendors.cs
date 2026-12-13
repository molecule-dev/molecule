using System.Globalization;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class EasyPostShipping : IShippingProvider
{
  const string DefaultApiUrl = "https://api.easypost.com/v2";
  const double CmPerIn = 2.54;
  const double OzPerLb = 16.0;
  const double GPerOz = 28.3495;

  static readonly string[] SupportedCarriers =
  [
    "usps", "ups", "fedex", "dhl_express", "dhl_ecommerce", "canada_post",
    "royal_mail", "australia_post", "aramex", "on_trac", "lasership", "amazon_mws",
  ];

  readonly HttpClient http;
  readonly Func<string?> apiKeyResolver;
  readonly Func<string> apiUrlResolver;

  public EasyPostShipping(HttpClient http, IConfiguration? config = null, string? apiKey = null, string? apiUrl = null)
  {
    this.http = http;
    apiKeyResolver = () => apiKey ?? config?["EASYPOST_API_KEY"];
    apiUrlResolver = () => (apiUrl ?? config?["EASYPOST_API_URL"] ?? DefaultApiUrl).TrimEnd('/');
  }

  public static string Sanitize(string text)
  {
    text = Regex.Replace(text, @"EZ[AT]K[A-Za-z0-9]+", "[redacted]");
    text = Regex.Replace(text, @"Basic\s+[A-Za-z0-9+/=]+", "Basic [redacted]", RegexOptions.IgnoreCase);
    text = Regex.Replace(text, @"Bearer\s+[A-Za-z0-9._-]+", "Bearer [redacted]", RegexOptions.IgnoreCase);
    return text;
  }

  static double Round4(double value) => Math.Floor(value * 1e4 + 0.5) / 1e4;

  public static double ToInches(double value, string unit) => unit switch
  {
    "in" => Round4(value),
    "cm" => Round4(value / CmPerIn),
    _ => throw new ArgumentException($"Unsupported distanceUnit \"{unit}\"; expected \"in\" or \"cm\"."),
  };

  public static double ToOunces(double value, string unit) => unit switch
  {
    "oz" => Round4(value),
    "lb" => Round4(value * OzPerLb),
    "g" => Round4(value / GPerOz),
    "kg" => Round4(value * 1000.0 / GPerOz),
    _ => throw new ArgumentException($"Unsupported massUnit \"{unit}\"; expected \"lb\", \"oz\", \"kg\", or \"g\"."),
  };

  static string MapStatus(string? status) => (status ?? "").ToLowerInvariant() switch
  {
    "pre_transit" => "pre_transit",
    "in_transit" => "in_transit",
    "out_for_delivery" => "out_for_delivery",
    "delivered" => "delivered",
    "available_for_pickup" => "available_for_pickup",
    "return_to_sender" => "return_to_sender",
    "failure" or "cancelled" or "error" => "failure",
    _ => "unknown",
  };

  static JsonObject ToAddress(JsonElement a)
  {
    var obj = new JsonObject
    {
      ["street1"] = a.GetProperty("street1").GetString()!,
      ["city"] = a.GetProperty("city").GetString()!,
      ["zip"] = a.GetProperty("postalCode").GetString()!,
      ["country"] = a.GetProperty("country").GetString()!,
    };
    if (a.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String) obj["name"] = n.GetString()!;
    if (a.TryGetProperty("company", out var c) && c.ValueKind == JsonValueKind.String) obj["company"] = c.GetString()!;
    if (a.TryGetProperty("street2", out var s2) && s2.ValueKind == JsonValueKind.String) obj["street2"] = s2.GetString()!;
    if (a.TryGetProperty("state", out var st) && st.ValueKind == JsonValueKind.String) obj["state"] = st.GetString()!;
    if (a.TryGetProperty("phone", out var ph) && ph.ValueKind == JsonValueKind.String) obj["phone"] = ph.GetString()!;
    if (a.TryGetProperty("email", out var em) && em.ValueKind == JsonValueKind.String) obj["email"] = em.GetString()!;
    return obj;
  }

  static JsonObject ToRate(JsonObject r)
  {
    var outObj = new JsonObject
    {
      ["carrier"] = (r["carrier"]?.GetValue<string>() ?? "").ToLowerInvariant(),
      ["service"] = r["service"]?.GetValue<string>() ?? "",
      ["amount"] = new JsonObject
      {
        ["amount"] = r["rate"]?.GetValue<string>() ?? "",
        ["currency"] = r["currency"]?.GetValue<string>() ?? "",
      },
      ["rateId"] = r["id"]?.GetValue<string>() ?? "",
    };
    var days = r["delivery_days"] ?? r["est_delivery_days"];
    var latest = r["delivery_date"]?.GetValue<string>();
    if (days != null || !string.IsNullOrEmpty(latest))
    {
      var est = new JsonObject();
      if (days?.GetValueKind() == JsonValueKind.Number) est["businessDays"] = days.GetValue<int>();
      if (!string.IsNullOrEmpty(latest)) est["latest"] = DateTimeOffset.Parse(latest, CultureInfo.InvariantCulture).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
      outObj["deliveryEstimate"] = est;
    }
    return outObj;
  }

  async Task<JsonObject> SendAsync(HttpMethod method, string path, JsonObject? body = null)
  {
    var key = apiKeyResolver();
    if (string.IsNullOrEmpty(key))
      throw new InvalidOperationException("EASYPOST_API_KEY is not set. Shipping label and tracking calls will fail.");
    var auth = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{key}:"));
    using var req = new HttpRequestMessage(method, $"{apiUrlResolver()}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Basic", auth);
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    if (body != null) req.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
    using var res = await http.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode)
      throw new InvalidOperationException($"EasyPost API error ({(int)res.StatusCode}): {Sanitize(string.IsNullOrEmpty(text) ? $"HTTP {(int)res.StatusCode}" : text)}");
    return string.IsNullOrEmpty(text) ? new JsonObject() : JsonNode.Parse(text)!.AsObject();
  }

  public Task<string[]> ListSupportedCarriers() => Task.FromResult(SupportedCarriers.ToArray());

  public async Task<JsonElement> CreateShipment(JsonElement shipment)
  {
    var parcels = shipment.GetProperty("parcels");
    var count = parcels.GetArrayLength();
    if (count == 0) throw new ArgumentException("createShipment requires at least one parcel.");
    if (count > 1)
      throw new ArgumentException(
        $"@molecule/api-shipping-easypost supports a single parcel per shipment; got {count}. An EasyPost shipment accepts exactly one parcel — send each parcel as its own shipment, or use @molecule/api-shipping-shippo, which quotes multi-piece shipments.");

    var p = parcels[0];
    var distUnit = p.TryGetProperty("distanceUnit", out var du) && du.ValueKind == JsonValueKind.String ? du.GetString()! : "in";
    var massUnit = p.TryGetProperty("massUnit", out var mu) && mu.ValueKind == JsonValueKind.String ? mu.GetString()! : "lb";
    var body = new JsonObject
    {
      ["shipment"] = new JsonObject
      {
        ["to_address"] = ToAddress(shipment.GetProperty("to")),
        ["from_address"] = ToAddress(shipment.GetProperty("from")),
        ["parcel"] = new JsonObject
        {
          ["length"] = ToInches(p.GetProperty("length").GetDouble(), distUnit),
          ["width"] = ToInches(p.GetProperty("width").GetDouble(), distUnit),
          ["height"] = ToInches(p.GetProperty("height").GetDouble(), distUnit),
          ["weight"] = ToOunces(p.GetProperty("weight").GetDouble(), massUnit),
        },
      },
    };
    var result = await SendAsync(HttpMethod.Post, "/shipments", body);
    var rates = new JsonArray();
    foreach (var r in result["rates"] as JsonArray ?? []) if (r is JsonObject ro) rates.Add(ToRate(ro));
    return AmadeusClient.ToElement(new JsonObject
    {
      ["shipmentId"] = result["id"]?.GetValue<string>() ?? "",
      ["rates"] = rates,
    });
  }

  public async Task<JsonElement[]> GetRates(JsonElement shipment)
  {
    var quote = await CreateShipment(shipment);
    return quote.GetProperty("rates").EnumerateArray().Select(e => e.Clone()).ToArray();
  }

  public async Task<JsonElement> CreateLabel(string shipmentId, JsonElement rate)
  {
    var rateId = rate.TryGetProperty("rateId", out var rid) ? rid.GetString() : null;
    if (string.IsNullOrEmpty(rateId))
      throw new ArgumentException("createLabel requires rate.rateId from a prior getRates() call.");
    var result = await SendAsync(HttpMethod.Post, $"/shipments/{shipmentId}/buy", new JsonObject
    {
      ["rate"] = new JsonObject { ["id"] = rateId },
    });
    var selected = result["selected_rate"] as JsonObject;
    var carrier = (selected?["carrier"]?.GetValue<string>() ?? rate.GetProperty("carrier").GetString() ?? "").ToLowerInvariant();
    var service = selected?["service"]?.GetValue<string>() ?? rate.GetProperty("service").GetString() ?? "";
    var amount = selected != null
      ? new JsonObject { ["amount"] = selected["rate"]?.GetValue<string>() ?? "", ["currency"] = selected["currency"]?.GetValue<string>() ?? "" }
      : JsonNode.Parse(rate.GetProperty("amount").GetRawText())!.AsObject();
    return AmadeusClient.ToElement(new JsonObject
    {
      ["id"] = result["id"]?.GetValue<string>() ?? "",
      ["trackingNumber"] = result["tracking_code"]?.GetValue<string>() ?? "",
      ["labelUrl"] = result["postage_label"]?["label_url"]?.GetValue<string>() ?? "",
      ["carrier"] = carrier,
      ["service"] = service,
      ["amount"] = amount,
    });
  }

  public async Task VoidLabel(string labelId) =>
    await SendAsync(HttpMethod.Post, $"/shipments/{labelId}/refund");

  public async Task<JsonElement> TrackPackage(string carrier, string trackingNumber)
  {
    var tracker = await SendAsync(HttpMethod.Post, "/trackers", new JsonObject
    {
      ["tracker"] = new JsonObject { ["carrier"] = carrier, ["tracking_code"] = trackingNumber },
    });
    var events = new JsonArray();
    foreach (var d in tracker["tracking_details"] as JsonArray ?? [])
    {
      if (d is not JsonObject det) continue;
      var loc = det["tracking_location"] as JsonObject;
      var locParts = new[] { loc?["city"]?.GetValue<string>(), loc?["state"]?.GetValue<string>(), loc?["country"]?.GetValue<string>() }
        .Where(s => !string.IsNullOrEmpty(s)).ToArray();
      var ev = new JsonObject
      {
        ["timestamp"] = det["datetime"]?.GetValue<string>() is { Length: > 0 } dt
          ? DateTimeOffset.Parse(dt, CultureInfo.InvariantCulture).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
          : "1970-01-01T00:00:00.000Z",
        ["status"] = MapStatus(det["status"]?.GetValue<string>()),
        ["description"] = det["message"]?.GetValue<string>() ?? "",
      };
      if (locParts.Length > 0) ev["location"] = string.Join(", ", locParts);
      events.Add(ev);
    }
    var outObj = new JsonObject
    {
      ["carrier"] = (tracker["carrier"]?.GetValue<string>() ?? "").ToLowerInvariant(),
      ["trackingNumber"] = tracker["tracking_code"]?.GetValue<string>() ?? "",
      ["status"] = MapStatus(tracker["status"]?.GetValue<string>()),
      ["events"] = events,
    };
    if (tracker["est_delivery_date"]?.GetValue<string>() is { Length: > 0 } eta)
      outObj["estimatedDelivery"] = new JsonObject
      {
        ["latest"] = DateTimeOffset.Parse(eta, CultureInfo.InvariantCulture).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
      };
    return AmadeusClient.ToElement(outObj);
  }
}

public sealed class ShippoShipping : IShippingProvider
{
  const string DefaultApiUrl = "https://api.goshippo.com";
  static readonly string[] SupportedCarriers =
  [
    "usps", "ups", "fedex", "dhl_express", "dhl_ecommerce", "canada_post",
    "royal_mail", "australia_post", "aramex", "on_trac", "lasership", "purolator",
  ];

  readonly HttpClient http;
  readonly Func<string?> apiKeyResolver;
  readonly Func<string> apiUrlResolver;

  public ShippoShipping(HttpClient http, IConfiguration? config = null, string? apiKey = null, string? apiUrl = null)
  {
    this.http = http;
    apiKeyResolver = () => apiKey ?? config?["SHIPPO_API_KEY"];
    apiUrlResolver = () => (apiUrl ?? config?["SHIPPO_API_URL"] ?? DefaultApiUrl).TrimEnd('/');
  }

  public static string Sanitize(string text)
  {
    text = Regex.Replace(text, @"shippo_(?:test|live)_[A-Za-z0-9]+", "[redacted]", RegexOptions.IgnoreCase);
    text = Regex.Replace(text, @"ShippoToken\s+[A-Za-z0-9_-]+", "ShippoToken [redacted]", RegexOptions.IgnoreCase);
    text = Regex.Replace(text, @"Bearer\s+[A-Za-z0-9._-]+", "Bearer [redacted]", RegexOptions.IgnoreCase);
    return text;
  }

  static string MapStatus(string? status) => (status ?? "").ToUpperInvariant() switch
  {
    "PRE_TRANSIT" => "pre_transit",
    "TRANSIT" => "in_transit",
    "OUT_FOR_DELIVERY" => "out_for_delivery",
    "DELIVERED" => "delivered",
    "AVAILABLE_FOR_PICKUP" => "available_for_pickup",
    "RETURNED" => "return_to_sender",
    "FAILURE" or "CANCELLED" or "ERROR" => "failure",
    _ => "unknown",
  };

  static JsonObject ToAddress(JsonElement a)
  {
    var obj = new JsonObject
    {
      ["street1"] = a.GetProperty("street1").GetString()!,
      ["city"] = a.GetProperty("city").GetString()!,
      ["zip"] = a.GetProperty("postalCode").GetString()!,
      ["country"] = a.GetProperty("country").GetString()!,
    };
    if (a.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String) obj["name"] = n.GetString()!;
    if (a.TryGetProperty("company", out var c) && c.ValueKind == JsonValueKind.String) obj["company"] = c.GetString()!;
    if (a.TryGetProperty("street2", out var s2) && s2.ValueKind == JsonValueKind.String) obj["street2"] = s2.GetString()!;
    if (a.TryGetProperty("state", out var st) && st.ValueKind == JsonValueKind.String) obj["state"] = st.GetString()!;
    if (a.TryGetProperty("phone", out var ph) && ph.ValueKind == JsonValueKind.String) obj["phone"] = ph.GetString()!;
    if (a.TryGetProperty("email", out var em) && em.ValueKind == JsonValueKind.String) obj["email"] = em.GetString()!;
    return obj;
  }

  static JsonObject ToParcel(JsonElement p) => new()
  {
    ["length"] = p.GetProperty("length").GetDouble().ToString("G15", CultureInfo.InvariantCulture),
    ["width"] = p.GetProperty("width").GetDouble().ToString("G15", CultureInfo.InvariantCulture),
    ["height"] = p.GetProperty("height").GetDouble().ToString("G15", CultureInfo.InvariantCulture),
    ["distance_unit"] = p.TryGetProperty("distanceUnit", out var du) && du.ValueKind == JsonValueKind.String ? du.GetString()! : "in",
    ["weight"] = p.GetProperty("weight").GetDouble().ToString("G15", CultureInfo.InvariantCulture),
    ["mass_unit"] = p.TryGetProperty("massUnit", out var mu) && mu.ValueKind == JsonValueKind.String ? mu.GetString()! : "lb",
  };

  static JsonObject ToRate(JsonObject r)
  {
    var outObj = new JsonObject
    {
      ["carrier"] = (r["provider"]?.GetValue<string>() ?? "").ToLowerInvariant(),
      ["service"] = r["servicelevel"]?["name"]?.GetValue<string>() ?? r["servicelevel"]?["token"]?.GetValue<string>() ?? "",
      ["amount"] = new JsonObject
      {
        ["amount"] = r["amount"]?.GetValue<string>() ?? "",
        ["currency"] = r["currency"]?.GetValue<string>() ?? "",
      },
      ["rateId"] = r["object_id"]?.GetValue<string>() ?? "",
    };
    if (r["estimated_days"]?.GetValueKind() == JsonValueKind.Number)
      outObj["deliveryEstimate"] = new JsonObject { ["businessDays"] = r["estimated_days"]!.GetValue<int>() };
    return outObj;
  }

  async Task<JsonObject> SendAsync(HttpMethod method, string path, JsonObject? body = null)
  {
    var key = apiKeyResolver();
    if (string.IsNullOrEmpty(key))
      throw new InvalidOperationException("SHIPPO_API_KEY is not set. Shipping label and tracking calls will fail.");
    using var req = new HttpRequestMessage(method, $"{apiUrlResolver()}{path}");
    req.Headers.TryAddWithoutValidation("Authorization", $"ShippoToken {key}");
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    if (body != null) req.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
    using var res = await http.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode)
      throw new InvalidOperationException($"Shippo API error ({(int)res.StatusCode}): {Sanitize(string.IsNullOrEmpty(text) ? $"HTTP {(int)res.StatusCode}" : text)}");
    return string.IsNullOrEmpty(text) ? new JsonObject() : JsonNode.Parse(text)!.AsObject();
  }

  public Task<string[]> ListSupportedCarriers() => Task.FromResult(SupportedCarriers.ToArray());

  public async Task<JsonElement> CreateShipment(JsonElement shipment)
  {
    var parcels = shipment.GetProperty("parcels");
    if (parcels.GetArrayLength() == 0) throw new ArgumentException("createShipment requires at least one parcel.");
    var arr = new JsonArray();
    foreach (var p in parcels.EnumerateArray()) arr.Add(ToParcel(p));

    var result = await SendAsync(HttpMethod.Post, "/shipments/", new JsonObject
    {
      ["address_from"] = ToAddress(shipment.GetProperty("from")),
      ["address_to"] = ToAddress(shipment.GetProperty("to")),
      ["parcels"] = arr,
      ["async"] = false,
    });
    var rates = new JsonArray();
    foreach (var r in result["rates"] as JsonArray ?? []) if (r is JsonObject ro) rates.Add(ToRate(ro));
    return AmadeusClient.ToElement(new JsonObject
    {
      ["shipmentId"] = result["object_id"]?.GetValue<string>() ?? "",
      ["rates"] = rates,
    });
  }

  public async Task<JsonElement[]> GetRates(JsonElement shipment)
  {
    var quote = await CreateShipment(shipment);
    return quote.GetProperty("rates").EnumerateArray().Select(e => e.Clone()).ToArray();
  }

  public async Task<JsonElement> CreateLabel(string shipmentId, JsonElement rate)
  {
    var rateId = rate.TryGetProperty("rateId", out var rid) ? rid.GetString() : null;
    if (string.IsNullOrEmpty(rateId))
      throw new ArgumentException("createLabel requires rate.rateId from a prior getRates() call.");
    var result = await SendAsync(HttpMethod.Post, "/transactions/", new JsonObject
    {
      ["rate"] = rateId,
      ["label_file_type"] = "PDF",
      ["async"] = false,
    });
    var status = result["status"]?.GetValue<string>();
    if (!string.IsNullOrEmpty(status) && !string.Equals(status, "SUCCESS", StringComparison.OrdinalIgnoreCase))
    {
      var msgs = string.Join("; ", (result["messages"] as JsonArray ?? [])
        .Select(m => m?["text"]?.GetValue<string>())
        .Where(s => !string.IsNullOrEmpty(s)));
      throw new InvalidOperationException($"Shippo transaction failed: {Sanitize(msgs.Length > 0 ? msgs : status)}");
    }
    return AmadeusClient.ToElement(new JsonObject
    {
      ["id"] = result["object_id"]?.GetValue<string>() ?? "",
      ["trackingNumber"] = result["tracking_number"]?.GetValue<string>() ?? "",
      ["labelUrl"] = result["label_url"]?.GetValue<string>() ?? "",
      ["carrier"] = (rate.GetProperty("carrier").GetString() ?? "").ToLowerInvariant(),
      ["service"] = rate.GetProperty("service").GetString() ?? "",
      ["amount"] = JsonNode.Parse(rate.GetProperty("amount").GetRawText())!.AsObject(),
    });
  }

  public async Task VoidLabel(string labelId) =>
    await SendAsync(HttpMethod.Post, "/refunds/", new JsonObject { ["transaction"] = labelId, ["async"] = false });

  public async Task<JsonElement> TrackPackage(string carrier, string trackingNumber)
  {
    var track = await SendAsync(HttpMethod.Get, $"/tracks/{Uri.EscapeDataString(carrier.ToLowerInvariant())}/{Uri.EscapeDataString(trackingNumber)}");
    var events = new JsonArray();
    foreach (var e in track["tracking_history"] as JsonArray ?? [])
    {
      if (e is not JsonObject entry) continue;
      var loc = entry["location"] as JsonObject;
      var locParts = new[] { loc?["city"]?.GetValue<string>(), loc?["state"]?.GetValue<string>(), loc?["country"]?.GetValue<string>() }
        .Where(s => !string.IsNullOrEmpty(s)).ToArray();
      var ev = new JsonObject
      {
        ["timestamp"] = entry["status_date"]?.GetValue<string>() is { Length: > 0 } dt
          ? DateTimeOffset.Parse(dt, CultureInfo.InvariantCulture).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
          : "1970-01-01T00:00:00.000Z",
        ["status"] = MapStatus(entry["status"]?.GetValue<string>()),
        ["description"] = entry["status_details"]?.GetValue<string>() ?? "",
      };
      if (locParts.Length > 0) ev["location"] = string.Join(", ", locParts);
      events.Add(ev);
    }
    var outObj = new JsonObject
    {
      ["carrier"] = (track["carrier"]?.GetValue<string>() ?? "").ToLowerInvariant(),
      ["trackingNumber"] = track["tracking_number"]?.GetValue<string>() ?? "",
      ["status"] = MapStatus(track["tracking_status"]?["status"]?.GetValue<string>()),
      ["events"] = events,
    };
    if (track["eta"]?.GetValue<string>() is { Length: > 0 } eta)
      outObj["estimatedDelivery"] = new JsonObject
      {
        ["latest"] = DateTimeOffset.Parse(eta, CultureInfo.InvariantCulture).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
      };
    return AmadeusClient.ToElement(outObj);
  }
}
