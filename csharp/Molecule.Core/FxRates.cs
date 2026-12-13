using Molecule.Core.Delegates;
using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Xml.Linq;

namespace Molecule.Core;

public sealed class FxRates(HttpClient client, bool ecb, string? appId = null, string? baseUrl = null, string pivot = "USD", int cacheTtlMs = 3600000, ICache? cache = null, TimeProvider? time = null, int timeoutMs = 10000, string dailyPath = "eurofxref-daily.xml", string historicalPath = "eurofxref-hist-90d.xml") : IFxRatesProvider
{
  readonly TimeProvider clock = time ?? TimeProvider.System;
  readonly string origin = baseUrl ?? (ecb ? "https://www.ecb.europa.eu/stats/eurofxref" : "https://openexchangerates.org/api");
  readonly string prefix = ecb ? "molecule:fx-rates:ecb:" : "molecule:fx-rates:openexchange:";
  readonly ConcurrentDictionary<string, (JsonObject Value, DateTimeOffset Expires)> memory = new();
  sealed record CurrencyList(string[] Codes, DateTimeOffset Expires);
  volatile CurrencyList? currencies;
  static string DateKey(JsonObject snapshot) => snapshot["asOf"]!.ToString()[..10];
  async Task<JsonObject?> Get(string key)
  {
    if (memory.TryGetValue(key, out var hit) && hit.Expires > clock.GetUtcNow()) return hit.Value;
    if (cache != null) try
      {
        if (await cache.GetAsync<JsonObject>(prefix + key) is { } remote)
        {
          if (cacheTtlMs > 0) memory[key] = (remote, clock.GetUtcNow().AddMilliseconds(cacheTtlMs));
          return remote;
        }
      }
      catch (Exception) { }
    return null;
  }
  async Task Set(string key, JsonObject value)
  {
    if (cacheTtlMs > 0) memory[key] = (value, clock.GetUtcNow().AddMilliseconds(cacheTtlMs));
    if (cache != null) try { await cache.SetAsync(prefix + key, value, Math.Max(1, cacheTtlMs / 1000)); } catch (Exception) { }
  }
  async Task<string> Request(string path, bool codes = false)
  {
    string safe = origin + "/" + path;
    if (!ecb && !codes) safe += "?base=" + Uri.EscapeDataString(pivot);
    if (!ecb && string.IsNullOrEmpty(appId)) throw new InvalidOperationException("OpenExchangeRates provider is missing app_id (set OPENEXCHANGE_APP_ID or pass config.appId)");
    string url = ecb ? safe : safe + (codes ? "?" : "&") + "app_id=" + Uri.EscapeDataString(appId!);
    using var request = new HttpRequestMessage(HttpMethod.Get, url);
    request.Headers.Add("Accept", ecb ? "application/xml, text/xml" : "application/json");
    using var timeout = new CancellationTokenSource(timeoutMs);
    try
    {
      using var response = await client.SendAsync(request, timeout.Token);
      if (!response.IsSuccessStatusCode) throw new HttpRequestException(ecb ? $"ECB feed request failed with status {(int)response.StatusCode}" : $"OpenExchange request to {safe} failed with status {(int)response.StatusCode}");
      return await response.Content.ReadAsStringAsync(timeout.Token);
    }
    catch (Exception e) when (!ecb && e.Message.Contains("app_id=", StringComparison.Ordinal)) { throw new HttpRequestException($"OpenExchange request to {safe} failed: {e.Message.Split('?')[0]}"); }
  }
  public static JsonObject[] ParseEcbXml(string xml)
  {
    var envelope = XDocument.Parse(xml).Root;
    var cubes = envelope?.Name.LocalName == "Envelope" ? envelope.Elements().Where(c => c.Name.LocalName == "Cube").SelectMany(c => c.Elements().Where(d => d.Name.LocalName == "Cube")).ToArray() : [];
    if (cubes.Length == 0) throw new InvalidDataException("ECB XML did not contain any dated <Cube> nodes");
    return cubes.Select(c =>
    {
      JsonObject rates = new() { ["EUR"] = 1 };
      foreach (var leaf in c.Elements().Where(l => l.Name.LocalName == "Cube"))
      {
        var code = leaf.Attribute("currency")?.Value;
        if (!string.IsNullOrEmpty(code) && double.TryParse(leaf.Attribute("rate")?.Value, NumberStyles.Float, CultureInfo.InvariantCulture, out double rate) && double.IsFinite(rate)) rates[code] = rate;
      }
      var day = c.Attribute("time")?.Value ?? "undefined";
      if (!DateOnly.TryParseExact(day, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)) throw new InvalidDataException("ECB feed contained an invalid date: " + day);
      return new JsonObject { ["asOf"] = day + "T00:00:00.000Z", ["rates"] = rates };
    }).OrderByDescending(DateKey, StringComparer.Ordinal).ToArray();
  }
  public static JsonObject SnapshotFromBody(JsonObject body)
  {
    var rates = body["rates"]!.DeepClone(); string code = body["base"]!.ToString(); rates[code] = 1;
    var date = DateTimeOffset.FromUnixTimeSeconds(body["timestamp"]!.GetValue<long>());
    return new JsonObject { ["asOf"] = WireFormat.Iso(date), ["base"] = code, ["rates"] = rates };
  }
  async Task<JsonObject> Snapshot(JsonElement? options = null)
  {
    string key = options is { ValueKind: JsonValueKind.Object } o && o.TryGetProperty("asOf", out var day) && day.ValueKind == JsonValueKind.String ? day.GetDateTimeOffset().UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) : "latest";
    if (ecb && key != "latest")
    {
      var today = await Snapshot();
      if (DateKey(today) == key) return today;
    }
    if (await Get(key) is { } hit) return hit;
    JsonObject snapshot;
    if (ecb)
    {
      var list = ParseEcbXml(await Request(key == "latest" ? dailyPath : historicalPath));
      if (key != "latest")
      {
        var found = list.FirstOrDefault(x => string.CompareOrdinal(DateKey(x), key) <= 0) ?? throw new InvalidOperationException($"ECB historical feed has no snapshot at or before {key} (90-day window only)");
        foreach (var item in list) await Set(DateKey(item), item);
        return found;
      }
      snapshot = list[0];
    }
    else snapshot = SnapshotFromBody(JsonNode.Parse(await Request(key == "latest" ? "latest.json" : "historical/" + key + ".json"))!.AsObject());
    await Set(key, snapshot); if (key == "latest") await Set(DateKey(snapshot), snapshot);
    return snapshot;
  }
  public async Task<double> GetRate(string from, string to, JsonElement? options = null)
  {
    var rates = (await Snapshot(options))["rates"]!;
    if (from == to) return 1;
    double Rate(string name, string side) => rates[name]?.Deserialize<double>() ?? throw new InvalidOperationException($"{(ecb ? "ECB" : "OpenExchange")} snapshot does not include {side} currency: {name}");
    var source = Rate(from, "source"); return Rate(to, "target") / source;
  }
  public async Task<double> Convert(double amountMinor, string from, string to, JsonElement? options = null)
  {
    var value = amountMinor * await GetRate(from, to, options);
    var lower = Math.Floor(value); return value - lower >= .5 ? lower + 1 : lower;
  }
  public async Task<JsonElement> GetDailyRates(JsonElement? options = null)
  {
    var data = await Snapshot(options);
    return JsonSerializer.SerializeToElement(new { pivot = ecb ? "EUR" : data["base"]!.ToString(), asOf = data["asOf"], rates = data["rates"] });
  }
  public async Task<string[]> ListSupportedCurrencies()
  {
    if (ecb) return (await Snapshot())["rates"]!.AsObject().Select(k => k.Key).Order(StringComparer.Ordinal).ToArray();
    if (currencies is { } known && known.Expires > clock.GetUtcNow()) return known.Codes.ToArray();
    var codes = JsonNode.Parse(await Request("currencies.json", true))!.AsObject().Select(k => k.Key).Order(StringComparer.Ordinal).ToArray();
    if (cacheTtlMs > 0) currencies = new(codes.ToArray(), clock.GetUtcNow().AddMilliseconds(cacheTtlMs));
    return codes;
  }
}
