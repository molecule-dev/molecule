using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public static class WeatherCodes
{
  public static string SummarizeWmoCode(int code) => code switch
  {
    0 => "Clear sky",
    1 => "Mainly clear",
    2 => "Partly cloudy",
    3 => "Overcast",
    45 or 48 => "Fog",
    51 => "Light drizzle",
    53 => "Moderate drizzle",
    55 => "Dense drizzle",
    56 or 57 => "Freezing drizzle",
    61 => "Light rain",
    63 => "Moderate rain",
    65 => "Heavy rain",
    66 or 67 => "Freezing rain",
    71 => "Light snow",
    73 => "Moderate snow",
    75 => "Heavy snow",
    77 => "Snow grains",
    80 => "Light rain showers",
    81 => "Moderate rain showers",
    82 => "Violent rain showers",
    85 => "Light snow showers",
    86 => "Heavy snow showers",
    95 => "Thunderstorm",
    96 or 99 => "Thunderstorm with hail",
    _ => "Unknown"
  };

  public static int OwmCodeToWmoCode(int owmCode)
  {
    if (owmCode is >= 200 and <= 299) return 95;

    if (owmCode is >= 300 and <= 399)
    {
      return owmCode switch
      {
        300 or 310 or 313 => 51,
        301 or 311 or 321 => 53,
        302 or 312 or 314 => 55,
        _ => 53
      };
    }

    if (owmCode is >= 500 and <= 599)
    {
      return owmCode switch
      {
        500 => 61,
        501 => 63,
        502 or 503 or 504 => 65,
        511 => 66,
        520 => 80,
        521 => 81,
        522 or 531 => 82,
        _ => 63
      };
    }

    if (owmCode is >= 600 and <= 699)
    {
      return owmCode switch
      {
        600 => 71,
        601 => 73,
        602 => 75,
        611 or 612 or 613 or 615 or 616 => 67,
        620 => 85,
        621 or 622 => 86,
        _ => 73
      };
    }

    if (owmCode is >= 700 and <= 799) return 45;

    return owmCode switch
    {
      800 => 0,
      801 => 1,
      802 => 2,
      803 or 804 => 3,
      _ => 0
    };
  }
}

internal static class WeatherHttpHelpers
{
  internal static string EncodeSearchParam(string value) =>
    Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");

  internal static string BuildQuery(IEnumerable<(string Key, string Value)> entries) =>
    string.Join("&", entries.Select(e => $"{EncodeSearchParam(e.Key)}={EncodeSearchParam(e.Value)}"));

  internal static string FormatCoord(JsonElement location, string name)
  {
    if (!ChannelHelpers.TryGetProp(location, name, out var el)) return "0";
    if (el.ValueKind == JsonValueKind.Number)
      return el.GetDouble().ToString("R", CultureInfo.InvariantCulture);
    return el.ToString();
  }

  internal static string ParseDateToIso(string raw) =>
    ChannelHelpers.TryParseJsDate(raw, out var dto) ? WireFormat.Iso(dto) : raw;

  internal static double GetNumber(JsonNode? node, double fallback = 0) =>
    node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) ? d : fallback;

  internal static double? GetNullableNumber(JsonNode? node) =>
    node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) ? d : null;
}

public sealed record OpenMeteoWeatherOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  int TimeoutMs = 10000,
  string? DefaultTimezone = null);

public sealed class OpenMeteoWeatherProvider(
  HttpClient client,
  OpenMeteoWeatherOptions? config = null) : IWeatherProvider
{
  private const string DefaultBaseUrl = "https://api.open-meteo.com/v1";
  private const double DefaultForecastDays = 7;
  private const double DefaultHourlyHours = 24;

  private const string CurrentVars =
    "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code";

  private const string HourlyVars =
    "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code";

  private const string DailyVars =
    "temperature_2m_min,temperature_2m_max,apparent_temperature_min,apparent_temperature_max,relative_humidity_2m_mean,precipitation_sum,wind_speed_10m_max,wind_direction_10m_dominant,wind_gusts_10m_max,weather_code";

  private readonly string baseUrl = config?.BaseUrl ?? DefaultBaseUrl;
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;

  private List<(string Key, string Value)> BuildBaseParams(JsonElement location)
  {
    var timezone = ChannelHelpers.GetString(location, "timezone") ?? config?.DefaultTimezone ?? "auto";
    var list = new List<(string Key, string Value)>
    {
      ("latitude", WeatherHttpHelpers.FormatCoord(location, "lat")),
      ("longitude", WeatherHttpHelpers.FormatCoord(location, "lon")),
      ("timezone", timezone)
    };
    if (!string.IsNullOrEmpty(config?.ApiKey)) list.Add(("apikey", config.ApiKey));
    return list;
  }

  private async Task<JsonObject> FetchJson(string url)
  {
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.TryAddWithoutValidation("Accept", "application/json");
    using var response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    if (!response.IsSuccessStatusCode)
      throw new HttpRequestException($"Open-Meteo API request failed with status {(int)response.StatusCode}");
    var raw = await response.Content.ReadAsStringAsync(cts.Token);
    return JsonNode.Parse(raw)?.AsObject() ?? new JsonObject();
  }

  private static JsonObject BuildWind(JsonNode? speed, JsonNode? direction, JsonNode? gust)
  {
    var wind = new JsonObject
    {
      ["speedKmh"] = speed?.DeepClone(),
      ["directionDeg"] = direction?.DeepClone()
    };
    if (gust is not null && gust.GetValueKind() != JsonValueKind.Null) wind["gustKmh"] = gust.DeepClone();
    return wind;
  }

  private static JsonElement MapCurrent(JsonObject current)
  {
    var code = (int)WeatherHttpHelpers.GetNumber(current["weather_code"]);
    return ChannelHelpers.ToElement(new JsonObject
    {
      ["time"] = WeatherHttpHelpers.ParseDateToIso(current["time"]?.GetValue<string>() ?? ""),
      ["temperatureC"] = current["temperature_2m"]?.DeepClone(),
      ["feelsLikeC"] = current["apparent_temperature"]?.DeepClone(),
      ["humidity"] = current["relative_humidity_2m"]?.DeepClone(),
      ["precipitationMm"] = current["precipitation"]?.DeepClone(),
      ["wind"] = BuildWind(current["wind_speed_10m"], current["wind_direction_10m"], current["wind_gusts_10m"]),
      ["code"] = current["weather_code"]?.DeepClone(),
      ["summary"] = WeatherCodes.SummarizeWmoCode(code)
    });
  }

  private static JsonElement[] MapHourly(JsonObject hourly, double hours)
  {
    var times = hourly["time"] as JsonArray ?? [];
    var limit = Math.Min(hours, times.Count);
    var result = new List<JsonElement>();
    for (var i = 0; i < limit; i++)
    {
      var codeNode = (hourly["weather_code"] as JsonArray)?[i];
      var code = (int)WeatherHttpHelpers.GetNumber(codeNode);
      result.Add(ChannelHelpers.ToElement(new JsonObject
      {
        ["time"] = WeatherHttpHelpers.ParseDateToIso(times[i]?.GetValue<string>() ?? ""),
        ["temperatureC"] = (hourly["temperature_2m"] as JsonArray)?[i]?.DeepClone(),
        ["feelsLikeC"] = (hourly["apparent_temperature"] as JsonArray)?[i]?.DeepClone(),
        ["humidity"] = (hourly["relative_humidity_2m"] as JsonArray)?[i]?.DeepClone(),
        ["precipitationMm"] = (hourly["precipitation"] as JsonArray)?[i]?.DeepClone(),
        ["wind"] = BuildWind(
          (hourly["wind_speed_10m"] as JsonArray)?[i],
          (hourly["wind_direction_10m"] as JsonArray)?[i],
          (hourly["wind_gusts_10m"] as JsonArray)?[i]),
        ["code"] = codeNode?.DeepClone(),
        ["summary"] = WeatherCodes.SummarizeWmoCode(code)
      }));
    }
    return result.ToArray();
  }

  private static JsonElement[] MapDaily(JsonObject daily, double days)
  {
    var times = daily["time"] as JsonArray ?? [];
    var limit = Math.Min(days, times.Count);
    var result = new List<JsonElement>();
    for (var i = 0; i < limit; i++)
    {
      var codeNode = (daily["weather_code"] as JsonArray)?[i];
      var code = (int)WeatherHttpHelpers.GetNumber(codeNode);
      result.Add(ChannelHelpers.ToElement(new JsonObject
      {
        ["date"] = WeatherHttpHelpers.ParseDateToIso(times[i]?.GetValue<string>() ?? ""),
        ["temperatureMinC"] = (daily["temperature_2m_min"] as JsonArray)?[i]?.DeepClone(),
        ["temperatureMaxC"] = (daily["temperature_2m_max"] as JsonArray)?[i]?.DeepClone(),
        ["feelsLikeMinC"] = (daily["apparent_temperature_min"] as JsonArray)?[i]?.DeepClone(),
        ["feelsLikeMaxC"] = (daily["apparent_temperature_max"] as JsonArray)?[i]?.DeepClone(),
        ["humidity"] = (daily["relative_humidity_2m_mean"] as JsonArray)?[i]?.DeepClone(),
        ["precipitationMm"] = (daily["precipitation_sum"] as JsonArray)?[i]?.DeepClone(),
        ["wind"] = BuildWind(
          (daily["wind_speed_10m_max"] as JsonArray)?[i],
          (daily["wind_direction_10m_dominant"] as JsonArray)?[i],
          (daily["wind_gusts_10m_max"] as JsonArray)?[i]),
        ["code"] = codeNode?.DeepClone(),
        ["summary"] = WeatherCodes.SummarizeWmoCode(code)
      }));
    }
    return result.ToArray();
  }

  public async Task<JsonElement> GetCurrent(JsonElement location)
  {
    var query = BuildBaseParams(location);
    query.Add(("current", CurrentVars));
    var data = await FetchJson($"{baseUrl}/forecast?{WeatherHttpHelpers.BuildQuery(query)}");
    if (data["current"] is JsonObject current) return MapCurrent(current);
    if (data["hourly"] is JsonObject hourly)
    {
      var times = hourly["time"] as JsonArray;
      if (times == null || times.Count == 0)
        throw new InvalidOperationException("Open-Meteo response contained neither a current nor an hourly block");
      return MapHourly(hourly, 1)[0];
    }
    throw new InvalidOperationException("Open-Meteo response did not include a current weather block");
  }

  public async Task<JsonElement[]> GetForecast(JsonElement location, double? days = null)
  {
    var requested = days ?? DefaultForecastDays;
    var query = BuildBaseParams(location);
    query.Add(("daily", DailyVars));
    query.Add(("forecast_days", requested.ToString("R", CultureInfo.InvariantCulture)));
    var data = await FetchJson($"{baseUrl}/forecast?{WeatherHttpHelpers.BuildQuery(query)}");
    if (data["daily"] is not JsonObject daily) return [];
    return MapDaily(daily, requested);
  }

  public async Task<JsonElement[]> GetHourly(JsonElement location, double? hours = null)
  {
    var requested = hours ?? DefaultHourlyHours;
    var query = BuildBaseParams(location);
    query.Add(("hourly", HourlyVars));
    var forecastDays = Math.Max(1, Math.Ceiling(requested / 24.0));
    query.Add(("forecast_days", forecastDays.ToString("R", CultureInfo.InvariantCulture)));
    var data = await FetchJson($"{baseUrl}/forecast?{WeatherHttpHelpers.BuildQuery(query)}");
    if (data["hourly"] is not JsonObject hourly) return [];
    return MapHourly(hourly, requested);
  }
}

public sealed record OpenWeatherOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  int TimeoutMs = 10000);

public sealed class OpenWeatherProvider(
  HttpClient client,
  OpenWeatherOptions? config = null,
  Func<string, string?>? env = null) : IWeatherProvider
{
  private const string DefaultBaseUrl = "https://api.openweathermap.org/data/3.0";
  private const double DefaultForecastDays = 7;
  private const double DefaultHourlyHours = 24;
  private const double MsToKmh = 3.6;
  private const string Redacted = "[REDACTED]";

  private readonly string baseUrl = config?.BaseUrl ?? DefaultBaseUrl;
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  private string RequireApiKey()
  {
    var key = !string.IsNullOrEmpty(config?.ApiKey) ? config.ApiKey : getEnv("OPENWEATHER_API_KEY");
    if (string.IsNullOrEmpty(key))
      throw new InvalidOperationException("OpenWeather API key is not configured. Set OPENWEATHER_API_KEY or pass `apiKey` to createProvider().");
    return key;
  }

  private static string RedactKey(string text, string? apiKey) =>
    string.IsNullOrEmpty(apiKey) ? text : text.Replace(apiKey, Redacted, StringComparison.Ordinal);

  private static string BuildOneCallUrl(string baseUrl, JsonElement location, string apiKey, string exclude) =>
    $"{baseUrl}/onecall?" + WeatherHttpHelpers.BuildQuery(
    [
      ("lat", WeatherHttpHelpers.FormatCoord(location, "lat")),
      ("lon", WeatherHttpHelpers.FormatCoord(location, "lon")),
      ("appid", apiKey),
      ("units", "metric"),
      ("exclude", exclude)
    ]);

  private async Task<JsonObject> FetchJson(string url, string apiKey)
  {
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    try
    {
      using var req = new HttpRequestMessage(HttpMethod.Get, url);
      req.Headers.TryAddWithoutValidation("Accept", "application/json");
      using var response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
      if (!response.IsSuccessStatusCode)
      {
        throw new HttpRequestException(RedactKey($"OpenWeather API request failed with status {(int)response.StatusCode}", apiKey));
      }
      var raw = await response.Content.ReadAsStringAsync(cts.Token);
      return JsonNode.Parse(raw)?.AsObject() ?? new JsonObject();
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException(RedactKey(ex.Message, apiKey), ex);
    }
  }

  private static double SumHourlyPrecipitation(JsonObject block)
  {
    var rain = WeatherHttpHelpers.GetNumber((block["rain"] as JsonObject)?["1h"], 0);
    var snow = WeatherHttpHelpers.GetNumber((block["snow"] as JsonObject)?["1h"], 0);
    return rain + snow;
  }

  private static JsonObject BuildWind(JsonObject block)
  {
    var speed = WeatherHttpHelpers.GetNumber(block["wind_speed"]);
    var direction = WeatherHttpHelpers.GetNullableNumber(block["wind_deg"]);
    var gust = WeatherHttpHelpers.GetNullableNumber(block["wind_gust"]);

    var wind = new JsonObject
    {
      ["speedKmh"] = speed * MsToKmh,
      ["directionDeg"] = direction is { } d ? JsonValue.Create(d) : null
    };
    if (gust is { } g) wind["gustKmh"] = g * MsToKmh;
    return wind;
  }

  private static int FirstWmoCode(JsonObject block)
  {
    var owmId = (int)WeatherHttpHelpers.GetNumber((block["weather"] as JsonArray)?.FirstOrDefault()?["id"], 800);
    return WeatherCodes.OwmCodeToWmoCode(owmId);
  }

  private static JsonElement MapPointInTime(JsonObject entry)
  {
    var dt = WeatherHttpHelpers.GetNumber(entry["dt"]);
    var code = FirstWmoCode(entry);
    return ChannelHelpers.ToElement(new JsonObject
    {
      ["time"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(dt * 1000))),
      ["temperatureC"] = entry["temp"]?.DeepClone(),
      ["feelsLikeC"] = entry["feels_like"]?.DeepClone(),
      ["humidity"] = entry["humidity"]?.DeepClone(),
      ["precipitationMm"] = SumHourlyPrecipitation(entry),
      ["wind"] = BuildWind(entry),
      ["code"] = code,
      ["summary"] = WeatherCodes.SummarizeWmoCode(code)
    });
  }

  private static JsonElement MapDailyEntry(JsonObject daily)
  {
    var dt = WeatherHttpHelpers.GetNumber(daily["dt"]);
    var code = FirstWmoCode(daily);
    var temp = daily["temp"] as JsonObject ?? new JsonObject();
    var feelsLike = daily["feels_like"] as JsonObject ?? new JsonObject();
    double[] periods =
    [
      WeatherHttpHelpers.GetNumber(feelsLike["morn"]),
      WeatherHttpHelpers.GetNumber(feelsLike["day"]),
      WeatherHttpHelpers.GetNumber(feelsLike["eve"]),
      WeatherHttpHelpers.GetNumber(feelsLike["night"])
    ];
    var rain = WeatherHttpHelpers.GetNumber(daily["rain"], 0);
    var snow = WeatherHttpHelpers.GetNumber(daily["snow"], 0);

    return ChannelHelpers.ToElement(new JsonObject
    {
      ["date"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(dt * 1000))),
      ["temperatureMinC"] = temp["min"]?.DeepClone(),
      ["temperatureMaxC"] = temp["max"]?.DeepClone(),
      ["feelsLikeMinC"] = periods.Min(),
      ["feelsLikeMaxC"] = periods.Max(),
      ["humidity"] = daily["humidity"]?.DeepClone(),
      ["precipitationMm"] = rain + snow,
      ["wind"] = BuildWind(daily),
      ["code"] = code,
      ["summary"] = WeatherCodes.SummarizeWmoCode(code)
    });
  }

  public async Task<JsonElement> GetCurrent(JsonElement location)
  {
    var apiKey = RequireApiKey();
    var data = await FetchJson(BuildOneCallUrl(baseUrl, location, apiKey, "minutely,hourly,daily"), apiKey);
    if (data["current"] is JsonObject current) return MapPointInTime(current);
    if (data["hourly"] is JsonArray { Count: > 0 } hourly && hourly[0] is JsonObject first) return MapPointInTime(first);
    throw new InvalidOperationException("OpenWeather response did not include a current weather block");
  }

  public async Task<JsonElement[]> GetForecast(JsonElement location, double? days = null)
  {
    var apiKey = RequireApiKey();
    var requested = days ?? DefaultForecastDays;
    var data = await FetchJson(BuildOneCallUrl(baseUrl, location, apiKey, "current,minutely,hourly"), apiKey);
    if (data["daily"] is not JsonArray daily) return [];
    var limit = Math.Min(requested, daily.Count);
    var result = new List<JsonElement>();
    for (var i = 0; i < limit; i++)
    {
      if (daily[i] is JsonObject entry) result.Add(MapDailyEntry(entry));
    }
    return result.ToArray();
  }

  public async Task<JsonElement[]> GetHourly(JsonElement location, double? hours = null)
  {
    var apiKey = RequireApiKey();
    var requested = hours ?? DefaultHourlyHours;
    var data = await FetchJson(BuildOneCallUrl(baseUrl, location, apiKey, "current,minutely,daily"), apiKey);
    if (data["hourly"] is not JsonArray hourly) return [];
    var limit = Math.Min(requested, hourly.Count);
    var result = new List<JsonElement>();
    for (var i = 0; i < limit; i++)
    {
      if (hourly[i] is JsonObject entry) result.Add(MapPointInTime(entry));
    }
    return result.ToArray();
  }
}
