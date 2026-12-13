using Molecule.Core.Delegates;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class EquityError(string message, string code = "UPSTREAM_ERROR", double? retry = null) : Exception(message)
{
  public string Code => code;
  public double? RetryAfterSeconds => retry;
}
public sealed class EquityPrices(HttpClient http, string kind, string? apiKey = null, string? baseUrl = null, TimeProvider? time = null, int timeoutMs = 10000) : IEquityPricesProvider
{
  readonly TimeProvider clock = time ?? TimeProvider.System;
  readonly string origin = (baseUrl ?? kind switch { "iex" => "https://cloud.iexapis.com/stable", "alpha" => "https://www.alphavantage.co", "polygon" => "https://api.polygon.io", _ => throw new ArgumentException("Unknown equity feed") }).TrimEnd('/');
  bool Iex => kind == "iex";
  bool Alpha => kind == "alpha";
  string Label => Iex ? "IEX Cloud" : Alpha ? "Alpha Vantage" : "Polygon.io";
  string Provider => Alpha ? "Alpha Vantage" : "Polygon";
  static string Query(string value) => Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");
  static string Path(string value) => WireFormat.Encode(value);
  static string Iso(DateTimeOffset date) => WireFormat.Iso(date);
  static double? Number(JsonNode? n, bool parse = false)
  {
    if (n == null) return null;
    if (n.GetValueKind() == JsonValueKind.Number) return n.GetValue<double>();
    if (!parse) return null;
    return double.TryParse(n.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out double d) && double.IsFinite(d) ? d : null;
  }
  static string? Text(JsonNode? n) => n?.ToString() is { Length: > 0 } text ? text : null;
  static string? Date(string input) => DateTimeOffset.TryParse(input, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var stamp) ? Iso(stamp) : null;
  static string? Millis(double value) => value >= -62135596800000 && value <= 253402300799999 ? Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)value)) : null;
  static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value);
  static void Set(JsonObject record, string key, JsonNode? value) { if (value != null) record[key] = value; }
  double? Retry(string? text)
  {
    if (string.IsNullOrWhiteSpace(text)) return null;
    if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds) && seconds >= 0 && double.IsFinite(seconds)) return Math.Ceiling(seconds);
    return DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date) ? Math.Max(0, Math.Ceiling((date - clock.GetUtcNow()).TotalSeconds)) : null;
  }
  async Task<JsonNode> Get(string path, string? parameters = null)
  {
    if (string.IsNullOrEmpty(apiKey))
    {
      var env = Iex ? "IEX" : Alpha ? "ALPHA_VANTAGE" : "POLYGON";
      throw new EquityError($"{Label} API key not configured. Set {env}_API_KEY or pass apiKey to createProvider().", "MISSING_API_KEY");
    }
    var key = Query(apiKey);
    var url = origin + (Iex ? $"{path}?token={key}" : Alpha ? $"/query?function={path}&apikey={key}&{parameters}" : path + "?" + (parameters == null ? "" : parameters + "&") + "apiKey=" + key);
    using var request = new HttpRequestMessage(HttpMethod.Get, url);
    request.Headers.Add("Accept", "application/json");
    using var timeout = new CancellationTokenSource(timeoutMs);
    HttpResponseMessage response;
    try { response = await http.SendAsync(request, timeout.Token); }
    catch (Exception e) when (e is HttpRequestException or TaskCanceledException) { throw new EquityError($"{(Iex ? Label : Provider)} request failed."); }
    using (response)
    {
      int status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode)
      {
        if (Iex)
        {
          string safe = origin + path + "?token=REDACTED";
          if (status == 402) throw new EquityError($"IEX Cloud quota exhausted or payment required for {safe} (status 402)", "RATE_LIMITED");
          throw new EquityError($"IEX Cloud request to {safe} failed with status {status}");
        }
        if (!Alpha && status == 429) throw new EquityError("Polygon.io rate limit reached. Try again shortly.", "RATE_LIMITED", Retry(response.Headers.TryGetValues("Retry-After", out var values) ? values.FirstOrDefault() : null));
        throw new EquityError($"{Label} request failed with status {status}", status == 429 ? "RATE_LIMITED" : "UPSTREAM_ERROR");
      }
      JsonNode? data;
      try { data = JsonNode.Parse(await response.Content.ReadAsStringAsync(timeout.Token)); } catch (JsonException) { data = null; }
      if (Iex) return data ?? new JsonObject();
      if (data is not JsonObject) throw new EquityError($"{Provider} returned an invalid response.");
      if (Alpha)
      {
        if ((data["Note"] ?? data["Information"])?.ToString().Contains("thank you for using alpha vantage", StringComparison.OrdinalIgnoreCase) == true) throw new EquityError("Alpha Vantage rate limit reached. Try again shortly.", "RATE_LIMITED");
        if (Text(data["Error Message"]) != null) throw new EquityError("Alpha Vantage rejected the request.");
      }
      else if (data["status"]?.GetValueKind() == JsonValueKind.String && data["status"]!.ToString() is not ("OK" or "DELAYED")) throw new EquityError("Polygon rejected the request.");
      return data;
    }
  }
  public async Task<JsonElement> GetQuote(JsonElement symbol)
  {
    string id = symbol.GetString()!;
    if (Iex)
    {
      var doc = await Get($"/stock/{Path(id)}/quote");
      var ticker = doc["symbol"]?.ToString() ?? id;
      var price = Number(doc["latestPrice"]) ?? Number(doc["close"]) ?? throw new EquityError("IEX Cloud returned no price for symbol " + ticker);
      var result = new JsonObject { ["symbol"] = ticker, ["price"] = price, ["currency"] = doc["currency"]?.ToString() ?? "USD", ["ts"] = Number(doc["latestUpdate"]) is { } t ? Millis(t) : Iso(clock.GetUtcNow()) };
      Set(result, "exchange", Text(doc["primaryExchange"]));
      return Json(result);
    }
    if (Alpha)
    {
      var quote = (await Get("GLOBAL_QUOTE", "symbol=" + Query(id)))["Global Quote"];
      if (Text(quote?["05. price"]) == null) throw new EquityError("Alpha Vantage returned no quote for symbol " + id);
      var ticker = Text(quote!["01. symbol"]) ?? id;
      var price = Number(quote["05. price"], true) ?? throw new EquityError("Alpha Vantage returned no price for symbol " + ticker);
      var ts = Text(quote["07. latest trading day"]) is { } day ? Date(day + "T00:00:00Z") ?? throw new EquityError("Alpha Vantage returned an invalid quote timestamp.") : Iso(clock.GetUtcNow());
      return Json(new { symbol = ticker, price, currency = "USD", ts });
    }
    var body = await Get("/v2/last/trade/" + Path(id));
    var item = body["results"];
    var last = Number(item?["p"]) ?? throw new EquityError("Polygon.io returned no quote for symbol " + id);
    var stamp = Number(item?["t"]) is { } nanos ? Millis(Math.Floor(nanos / 1000000)) ?? throw new EquityError("Polygon returned an invalid quote timestamp.") : Iso(clock.GetUtcNow());
    return Json(new { symbol = Text(body["ticker"]) ?? id, price = last, currency = "USD", ts = stamp });
  }
  static readonly string[] Ranges = ["1d", "5d", "1m", "3m", "6m", "1y", "5y", "max"];
  public async Task<JsonElement[]> GetHistorical(JsonElement symbol, JsonElement range)
  {
    var id = symbol.GetString()!; var span = range.GetString()!;
    int n = Array.IndexOf(Ranges, span);
    if (n < 0) throw new ArgumentOutOfRangeException(nameof(range));
    List<JsonElement> bars = [];
    void Add(string? ts, double? close) { if (ts != null && close != null) bars.Add(Json(new { ts, close })); }
    if (Iex)
    {
      if (await Get($"/stock/{Path(id)}/chart/{span}") is JsonArray values)
        foreach (var bar in values) if (Text(bar?["date"]) is { } date) Add(Date(date + "T" + (Text(bar!["minute"]) ?? "00:00") + ":00Z"), Number(bar["close"]));
      return bars.ToArray();
    }
    if (Alpha)
    {
      int[] limits = [8, 40, 22, 66, 132, 264, 1320, int.MaxValue];
      var args = "symbol=" + Query(id) + "&outputsize=" + (n >= 5 ? "full" : "compact") + (n < 2 ? "&interval=60min" : "");
      var body = await Get(n < 2 ? "TIME_SERIES_INTRADAY" : "TIME_SERIES_DAILY", args);
      if (body[n < 2 ? "Time Series (60min)" : "Time Series (Daily)"] is JsonObject series)
        foreach (var (date, record) in series.OrderBy(k => k.Key, StringComparer.Ordinal).TakeLast(limits[n])) Add(Date(date.Contains(' ') ? date.Replace(' ', 'T') + "Z" : date + "T00:00:00Z"), Number(record?["4. close"], true));
      return bars.ToArray();
    }
    int[] days = [1, 5, 31, 92, 183, 366, 1825, 18250], counts = [80, 80, 22, 66, 132, 264, 264, int.MaxValue];
    var interval = n switch { 0 => "5/minute", 1 => "30/minute", 6 => "1/week", 7 => "1/month", _ => "1/day" };
    var end = clock.GetUtcNow(); var start = end.AddDays(-days[n]);
    var data = await Get($"/v2/aggs/ticker/{Path(id)}/range/{interval}/{start:yyyy-MM-dd}/{end:yyyy-MM-dd}", "adjusted=true&sort=asc&limit=5000");
    if (data["results"] is JsonArray array) foreach (var row in array.TakeLast(counts[n])) if (Number(row?["t"]) is { } t) Add(Millis(t), Number(row!["c"]));
    return bars.OrderBy(b => b.GetProperty("ts").GetString(), StringComparer.Ordinal).ToArray();
  }
  public async Task<JsonElement[]> SearchSymbol(string query)
  {
    var rows = Iex ? await Get("/search/" + Path(query)) : Alpha ? (await Get("SYMBOL_SEARCH", "keywords=" + Query(query)))["bestMatches"] : (await Get("/v3/reference/tickers", "search=" + Query(query) + "&active=true&market=stocks&limit=10"))["results"];
    List<JsonElement> matches = [];
    if (rows is JsonArray array) foreach (var row in array)
    {
      var symbol = Text(row?[Iex ? "symbol" : Alpha ? "1. symbol" : "ticker"]); var name = Text(row?[Iex ? "securityName" : Alpha ? "2. name" : "name"]);
      if (symbol == null || name == null) continue;
      var match = new JsonObject { ["symbol"] = symbol, ["name"] = name };
      Set(match, "exchange", Text(row![Iex ? "exchange" : Alpha ? "4. region" : "primary_exchange"]));
      Set(match, "currency", Iex ? Text(row["currency"]) : Alpha ? Text(row["8. currency"]) : Text(row["currency_name"])?.ToUpperInvariant());
      matches.Add(Json(match));
    }
    return matches.ToArray();
  }
  public async Task<JsonElement> GetFundamentals(JsonElement symbol)
  {
    string id = symbol.GetString()!;
    var result = new JsonObject { ["symbol"] = id };
    if (Iex)
    {
      var data = await Task.WhenAll(Get("/stock/" + Path(id) + "/company"), Get("/stock/" + Path(id) + "/stats"));
      var stats = data[1];
      result["symbol"] = data[0]["symbol"]?.ToString() ?? id;
      Set(result, "marketCap", Number(stats["marketcap"])); Set(result, "peRatio", Number(stats["peRatio"])); Set(result, "eps", Number(stats["ttmEPS"])); Set(result, "dividendYield", Number(stats["dividendYield"]) / 100);
    }
    else if (Alpha)
    {
      var data = await Get("OVERVIEW", "symbol=" + Query(id));
      result["symbol"] = Text(data["Symbol"]) ?? id;
      Set(result, "marketCap", Number(data["MarketCapitalization"], true)); Set(result, "peRatio", Number(data["PERatio"], true)); Set(result, "eps", Number(data["EPS"], true)); Set(result, "dividendYield", Number(data["DividendYield"], true));
      if (Text(data["Currency"]) is { } currency && currency != "None") result["currency"] = currency;
    }
    else
    {
      var details = Get("/v3/reference/tickers/" + Path(id));
      var financials = Get("/vX/reference/financials", "ticker=" + Query(id) + "&limit=1");
      async Task<double?> Price() { try { return (await GetQuote(symbol)).GetProperty("price").GetDouble(); } catch (EquityError) { return null; } }
      var quote = Price();
      await Task.WhenAll(details, financials, quote);
      var info = (await details)["results"];
      result["symbol"] = Text(info?["ticker"]) ?? id;
      Set(result, "marketCap", Number(info?["market_cap"])); Set(result, "currency", Text(info?["currency_name"])?.ToUpperInvariant());
      var income = (await financials)["results"]?.AsArray().FirstOrDefault()?["financials"]?["income_statement"];
      var eps = Number(income?["diluted_earnings_per_share"]?["value"] ?? income?["basic_earnings_per_share"]?["value"]);
      Set(result, "eps", eps);
      if (eps != null && eps != 0) Set(result, "peRatio", await quote / eps);
    }
    return Json(result);
  }
  public async Task<JsonElement[]> ListSupportedExchanges()
  {
    if (Iex || Alpha) return new[] { "NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", Iex ? "IEX" : "NYSE MKT", "OTC" }.Select(Json).ToArray();
    var data = await Get("/v3/reference/exchanges", "asset_class=stocks");
    SortedSet<string> exchanges = new(StringComparer.Ordinal);
    foreach (var row in data["results"]?.AsArray() ?? [])
    {
      if (Text(row!["type"]) is { } type && type != "exchange") continue;
      if (Text(row["acronym"] ?? row["mic"] ?? row["operating_mic"]) is { } code) exchanges.Add(code);
    }
    return exchanges.Select(Json).ToArray();
  }
}
