using Molecule.Core.Delegates;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class PriceFeedError(string name, string message, int? status = null, double? retryAfterSeconds = null) : Exception(message)
{
  public string Name => name;
  public int? Status => status;
  public double? RetryAfterSeconds => retryAfterSeconds;
  public string? Code => name.EndsWith("RateLimitedError", StringComparison.Ordinal) ? "RATE_LIMITED" : null;
}
public sealed class CoinPrices(HttpClient client, bool cmc, string? apiKey = null, string? baseUrl = null, TimeProvider? time = null, int timeoutMs = 10000) : ICryptoPricesProvider
{
  readonly TimeProvider clock = time ?? TimeProvider.System;
  readonly string origin = !string.IsNullOrEmpty(baseUrl) ? baseUrl : cmc ? "https://pro-api.coinmarketcap.com/v1" : string.IsNullOrEmpty(apiKey) ? "https://api.coingecko.com/api/v3" : "https://pro-api.coingecko.com/api/v3";
  string Name => cmc ? "CoinMarketCap" : "CoinGecko";
  static string Encode(string value) => Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");
  static string Lookup(string id) => (id.Trim() is { Length: > 0 } name && name.All(char.IsAsciiDigit) ? "id=" : "symbol=") + Encode(id);
  static string Currency(string value) => Encode(value.ToUpperInvariant());
  static JsonNode? Number(JsonNode? n) => n?.GetValueKind() == JsonValueKind.Number ? n : null;
  static string Iso(DateTimeOffset dt) => WireFormat.Iso(dt);
  string? Stamp(JsonNode? text)
  {
    if (text == null) return Iso(clock.GetUtcNow());
    return DateTimeOffset.TryParse(text.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var stamp) ? Iso(stamp) : null;
  }
  double? Retry(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return null;
    if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out double seconds) && double.IsFinite(seconds) && seconds >= 0) return Math.Floor(seconds);
    return DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date) ? Math.Max(0, Math.Ceiling((date - clock.GetUtcNow()).TotalSeconds)) : null;
  }
  async Task<JsonNode> Get(string path)
  {
    using var request = new HttpRequestMessage(HttpMethod.Get, origin + path);
    request.Headers.Add("Accept", "application/json");
    if (!string.IsNullOrEmpty(apiKey)) request.Headers.Add(cmc ? "X-CMC_PRO_API_KEY" : "x-cg-pro-api-key", apiKey);
    using var deadline = new CancellationTokenSource(timeoutMs);
    using var response = await client.SendAsync(request, deadline.Token);
    int status = (int)response.StatusCode;
    if (status == 429) throw new PriceFeedError(Name + "RateLimitedError", Name + " API rate limit exceeded (HTTP 429)", retryAfterSeconds: Retry(response.Headers.TryGetValues("retry-after", out var values) ? values.FirstOrDefault() : null));
    if (!response.IsSuccessStatusCode) throw new PriceFeedError(Name + "HttpError", $"{Name} API request failed with status {status}", status);
    var data = JsonNode.Parse(await response.Content.ReadAsStringAsync(deadline.Token))!;
    return cmc ? data["data"]! : data;
  }
  static JsonNode? First(JsonNode data, string id)
  {
    var row = data[id] ?? data[id.ToUpperInvariant()];
    return row is JsonArray array ? array.FirstOrDefault() : row;
  }
  static JsonNode? Quote(JsonNode? row, string vs) => row?["quote"]?[vs.ToUpperInvariant()] ?? row?["quote"]?[vs];
  static string Listings(int start, int limit, string vs, bool asc) => $"/cryptocurrency/listings/latest?start={start}&limit={limit}&convert={Currency(vs)}&sort=market_cap&sort_dir={(asc ? "asc" : "desc")}";
  public async Task<JsonElement[]> ListCoins(JsonElement? options = null)
  {
    var o = options?.Deserialize<JsonObject>();
    string vsCurrency = o?["vsCurrency"]?.ToString() ?? "usd";
    int page = o?["page"]?.GetValue<int>() ?? 1, limit = o?["limit"]?.GetValue<int>() ?? 100;
    bool asc = o?["order"]?.ToString() == "market-cap-asc";
    var data = await Get(cmc ? Listings((page - 1) * limit + 1, limit, vsCurrency, asc) : $"/coins/markets?vs_currency={Encode(vsCurrency)}&order=market_cap_{(asc ? "asc" : "desc")}&per_page={limit}&page={page}&sparkline=false&price_change_percentage=24h");
    return data.AsArray().Select(n =>
    {
      var row = n!; var quote = Quote(row, vsCurrency);
      return JsonSerializer.SerializeToElement(new { id = row["id"]!.ToString(), symbol = row["symbol"], name = row["name"], vsCurrency, price = cmc ? quote?["price"] ?? 0 : row["current_price"], rank = cmc ? Number(row["cmc_rank"]) : row["market_cap_rank"], change24h = cmc ? Number(quote?["percent_change_24h"]) : row["price_change_percentage_24h"], asOf = Stamp(quote?["last_updated"] ?? row["last_updated"]) });
    }).ToArray();
  }
  public Task<JsonElement> GetPrice(string id, string? vsCurrency = null) => Latest(id, vsCurrency ?? "usd", false);
  public Task<JsonElement> GetMarketStats(string id, string? vsCurrency = null) => Latest(id, vsCurrency ?? "usd", true);
  async Task<JsonElement> Latest(string id, string vsCurrency, bool stats)
  {
    var data = await Get(cmc ? $"/cryptocurrency/quotes/latest?{Lookup(id)}&convert={Currency(vsCurrency)}" : stats ? $"/coins/{WireFormat.Encode(id)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false" : $"/simple/price?ids={Encode(id)}&vs_currencies={Encode(vsCurrency)}&include_24hr_change=true&include_last_updated_at=true");
    var row = cmc ? First(data, id) : stats ? data : data[id];
    if (row == null) throw new InvalidOperationException($"{Name} returned no {(stats ? "market" : "price")} data for coin '{id}'");
    var quote = cmc ? Quote(row, vsCurrency) : stats ? row["market_data"] : row;
    var price = Number(cmc ? quote?["price"] : stats ? quote?["current_price"]?[vsCurrency] : quote?[vsCurrency]) ?? throw new InvalidOperationException($"{Name} returned no '{vsCurrency}' price{(stats ? " in market_data" : "")} for coin '{id}'");
    var change24h = Number(quote?[cmc ? "percent_change_24h" : stats ? "price_change_percentage_24h" : vsCurrency + "_24h_change"]);
    var asOf = cmc || stats ? Stamp(quote?["last_updated"] ?? row["last_updated"]) : Iso(Number(row["last_updated_at"]) is { } t ? DateTimeOffset.FromUnixTimeMilliseconds((long)(t.GetValue<double>() * 1000)) : clock.GetUtcNow());
    if (!stats) return JsonSerializer.SerializeToElement(new { id, vsCurrency, price, change24h, asOf });
    var supplies = cmc ? row : quote;
    return JsonSerializer.SerializeToElement(new { id, vsCurrency, price, marketCap = Number(cmc ? quote?["market_cap"] : quote?["market_cap"]?[vsCurrency]), volume24h = Number(cmc ? quote?["volume_24h"] : quote?["total_volume"]?[vsCurrency]), circulatingSupply = Number(supplies?["circulating_supply"]), totalSupply = Number(supplies?["total_supply"]), change24h, asOf });
  }
  public async Task<JsonElement[]> GetHistorical(string id, JsonElement days, string? vsCurrency = null)
  {
    var vs = vsCurrency ?? "usd";
    if (!cmc)
    {
      var result = await Get($"/coins/{WireFormat.Encode(id)}/market_chart?vs_currency={Encode(vs)}&days={Encode(days.ToString())}");
      return result["prices"]!.AsArray().Select(n => JsonSerializer.SerializeToElement(new { ts = Iso(DateTimeOffset.FromUnixTimeMilliseconds(n![0]!.GetValue<long>())), price = n[1] })).ToArray();
    }
    double count = days.ValueKind == JsonValueKind.Number && days.GetDouble() > 0 ? days.GetDouble() : 1;
    var end = clock.GetUtcNow(); var start = end.AddDays(-count);
    var data = await Get($"/cryptocurrency/quotes/historical?{Lookup(id)}&time_start={Encode(Iso(start))}&time_end={Encode(Iso(end))}&convert={Currency(vs)}");
    var row = First(data, id);
    List<JsonElement> points = [];
    foreach (var sample in row?["quotes"]?.AsArray() ?? []) if (Number(Quote(sample, vs)?["price"]) is { } price) points.Add(JsonSerializer.SerializeToElement(new { ts = Stamp(sample!["timestamp"]), price }));
    return points.ToArray();
  }
  public async Task<string[]> ListSupportedSymbols()
  {
    List<string> ids = [];
    do
    {
      var rows = (await Get(cmc ? Listings(ids.Count + 1, 5000, "usd", false) : "/coins/list")).AsArray();
      ids.AddRange(rows.Select(n => n!["id"]!.ToString()));
      if (!cmc || rows.Count < 5000) return ids.ToArray();
    } while (true);
  }
}
