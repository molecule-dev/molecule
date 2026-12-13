using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class WeatherVendorTests
{
  private sealed record RecordedRequest(
    string Method,
    string RawTarget,
    string? Accept);

  private static JsonElement Elem(object value) =>
    JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString());
    Assert.True(JsonNode.DeepEquals(expected, normalized), $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {normalized?.ToJsonString()}");
  }

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonElement>> action)
  {
    try
    {
      var value = await action();
      return new JsonObject { ["value"] = JsonNode.Parse(value.GetRawText()) };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static async Task<JsonObject> CaptureArrayAsync(Func<Task<JsonElement[]>> action)
  {
    try
    {
      var items = await action();
      var arr = new JsonArray();
      foreach (var item in items) arr.Add(JsonNode.Parse(item.GetRawText()));
      return new JsonObject { ["value"] = arr };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static void AssertSecretsMatch(string packageName, JsonArray expectedDefs)
  {
    var secrets = new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    foreach (var node in expectedDefs)
    {
      var def = node!.AsObject();
      var actual = secrets.GetSecretDefinition(def["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
    }
  }

  [Fact]
  public async Task PublishedWeatherVendors()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var path = rawTarget.Split('?')[0];
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Accept.FirstOrDefault()));

      http.Response.ContentType = "application/json";

      if (path == "/open-meteo/forecast")
      {
        var query = http.Request.Query;
        if (query.ContainsKey("current"))
        {
          var isParis = query["timezone"].ToString() == "Europe/Paris";
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            latitude = 40.7128,
            longitude = -74.006,
            timezone = query["timezone"].ToString(),
            current = new
            {
              time = isParis ? "2026-05-01T14:00:00Z" : "2026-05-01T12:00",
              temperature_2m = 21.5,
              apparent_temperature = 20.8,
              relative_humidity_2m = 62,
              precipitation = 0.4,
              wind_speed_10m = 14.2,
              wind_direction_10m = isParis ? (int?)null : 185,
              wind_gusts_10m = isParis ? (double?)null : 24.5,
              weather_code = isParis ? 61 : 2
            }
          }), http.RequestAborted);
          return;
        }
        if (query.ContainsKey("daily"))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            latitude = 40.7128,
            longitude = -74.006,
            daily = new
            {
              time = new[] { "2026-05-01", "2026-05-02", "2026-05-03" },
              temperature_2m_min = new[] { 12.1, 10.5, 9.0 },
              temperature_2m_max = new[] { 22.4, 19.0, 17.5 },
              apparent_temperature_min = new[] { 11.0, 9.5, 8.0 },
              apparent_temperature_max = new[] { 23.0, 18.5, 16.5 },
              relative_humidity_2m_mean = new[] { 55, 70, 80 },
              precipitation_sum = new[] { 0.0, 3.2, 8.5 },
              wind_speed_10m_max = new[] { 18.0, 25.0, 30.0 },
              wind_direction_10m_dominant = new int?[] { 180, null, 270 },
              wind_gusts_10m_max = new double?[] { 32.0, null, 45.0 },
              weather_code = new[] { 0, 63, 95 }
            }
          }), http.RequestAborted);
          return;
        }
        if (query.ContainsKey("hourly"))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            latitude = 40.7128,
            longitude = -74.006,
            hourly = new
            {
              time = new[] { "2026-05-01T00:00:00Z", "2026-05-01T01:00:00Z", "2026-05-01T02:00:00Z" },
              temperature_2m = new[] { 15.0, 14.5, 14.0 },
              apparent_temperature = new[] { 14.8, 14.1, 13.5 },
              relative_humidity_2m = new[] { 68, 70, 72 },
              precipitation = new[] { 0.0, 0.2, 0.0 },
              wind_speed_10m = new[] { 10.0, 12.0, 11.0 },
              wind_direction_10m = new int?[] { 90, null, 110 },
              wind_gusts_10m = new double?[] { 18.0, null, 19.0 },
              weather_code = new[] { 1, 51, 3 }
            }
          }), http.RequestAborted);
          return;
        }
      }

      if (path == "/open-meteo-fallback/forecast")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          latitude = 40.7128,
          longitude = -74.006,
          hourly = new
          {
            time = new[] { "2026-05-01T09:00:00Z" },
            temperature_2m = new[] { 18.2 },
            apparent_temperature = new[] { 17.9 },
            relative_humidity_2m = new[] { 60 },
            precipitation = new[] { 0.1 },
            wind_speed_10m = new[] { 12.5 },
            wind_direction_10m = new int?[] { 210 },
            wind_gusts_10m = new double?[] { null },
            weather_code = new[] { 45 }
          }
        }), http.RequestAborted);
        return;
      }

      if (path == "/open-meteo-empty-hourly/forecast")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          latitude = 40.7128,
          longitude = -74.006,
          hourly = new
          {
            time = Array.Empty<string>(),
            temperature_2m = Array.Empty<double>(),
            apparent_temperature = Array.Empty<double>(),
            relative_humidity_2m = Array.Empty<double>(),
            precipitation = Array.Empty<double>(),
            wind_speed_10m = Array.Empty<double>(),
            wind_direction_10m = Array.Empty<int?>(),
            wind_gusts_10m = Array.Empty<double?>(),
            weather_code = Array.Empty<int>()
          }
        }), http.RequestAborted);
        return;
      }

      if (path == "/open-meteo-noblocks/forecast")
      {
        await http.Response.WriteAsync("{\"latitude\":40.7128,\"longitude\":-74.006}", http.RequestAborted);
        return;
      }

      if (path == "/open-meteo-502/forecast")
      {
        http.Response.StatusCode = 502;
        await http.Response.WriteAsync("{\"error\":true}", http.RequestAborted);
        return;
      }

      if (path == "/openweather/onecall")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          lat = 40.7128,
          lon = -74.006,
          timezone = "America/New_York",
          current = new
          {
            dt = 1750000000,
            temp = 20.5,
            feels_like = 19.8,
            humidity = 65,
            wind_speed = 5.0,
            wind_deg = 140,
            wind_gust = 8.5,
            weather = new[] { new { id = 500, main = "Rain", description = "light rain", icon = "10d" } },
            rain = new Dictionary<string, double> { ["1h"] = 1.2 },
            snow = new Dictionary<string, double> { ["1h"] = 0.3 }
          },
          hourly = new object[]
          {
            new
            {
              dt = 1750003600,
              temp = 19.0,
              feels_like = 18.5,
              humidity = 70,
              wind_speed = 4.0,
              wind_deg = 150,
              weather = new[] { new { id = 801, main = "Clouds", description = "few clouds", icon = "02d" } }
            },
            new
            {
              dt = 1750007200,
              temp = 18.0,
              feels_like = 17.5,
              humidity = 75,
              wind_speed = 3.5,
              wind_gust = 6.0,
              weather = new[] { new { id = 602, main = "Snow", description = "heavy snow", icon = "13n" } },
              snow = new Dictionary<string, double> { ["1h"] = 2.5 }
            },
            new
            {
              dt = 1750010800,
              temp = 17.0,
              feels_like = 16.5,
              humidity = 78,
              wind_speed = 2.0,
              weather = Array.Empty<object>()
            }
          },
          daily = new object[]
          {
            new
            {
              dt = 1750032000,
              temp = new { day = 21.0, min = 13.0, max = 23.0, night = 14.0, eve = 19.0, morn = 15.0 },
              feels_like = new { day = 20.5, night = 13.2, eve = 18.4, morn = 14.1 },
              humidity = 60,
              wind_speed = 6.0,
              wind_deg = 200,
              wind_gust = 10.0,
              weather = new[] { new { id = 202, main = "Thunderstorm", description = "heavy", icon = "11d" } },
              rain = 12.4,
              snow = 0.5
            },
            new
            {
              dt = 1750118400,
              temp = new { day = 18.0, min = 11.0, max = 19.5, night = 12.0, eve = 16.0, morn = 11.5 },
              feels_like = new { day = 17.5, night = 11.0, eve = 15.5, morn = 10.8 },
              humidity = 50,
              wind_speed = 3.0,
              weather = new[] { new { id = 800, main = "Clear", description = "clear sky", icon = "01d" } }
            },
            new
            {
              dt = 1750204800,
              temp = new { day = 17.0, min = 10.0, max = 18.0, night = 11.0, eve = 15.0, morn = 10.5 },
              feels_like = new { day = 16.5, night = 10.0, eve = 14.5, morn = 9.8 },
              humidity = 55,
              wind_speed = 2.5,
              weather = new[] { new { id = 741, main = "Fog", description = "fog", icon = "50d" } }
            }
          }
        }), http.RequestAborted);
        return;
      }

      if (path == "/openweather-fallback/onecall")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          lat = 40.7128,
          lon = -74.006,
          hourly = new[]
          {
            new
            {
              dt = 1750003600,
              temp = 19.0,
              feels_like = 18.5,
              humidity = 70,
              wind_speed = 4.0,
              weather = new[] { new { id = 802, main = "Clouds", description = "scattered", icon = "03d" } }
            }
          }
        }), http.RequestAborted);
        return;
      }

      if (path == "/openweather-noblocks/onecall")
      {
        await http.Response.WriteAsync("{\"lat\":40.7128,\"lon\":-74.006,\"hourly\":[]}", http.RequestAborted);
        return;
      }

      if (path == "/openweather-401/onecall")
      {
        http.Response.StatusCode = 401;
        await http.Response.WriteAsync("{\"cod\":401,\"message\":\"Invalid API key\"}", http.RequestAborted);
        return;
      }

      http.Response.StatusCode = 404;
    });

    await server.StartAsync();
    var baseUrl = server.Urls.Single().TrimEnd('/');

    var expected = JsonNode.Parse(await Published.Run(
      "weather-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl })))!.AsObject();

    var nodeWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) nodeWire.Add(req);

    using var client = new HttpClient();
    var loc = Elem(new { lat = 40.7128, lon = -74.006 });
    var locTz = Elem(new { lat = 48.8566, lon = 2.3522, timezone = "Europe/Paris" });

    // 1. Open-Meteo
    var expOm = expected["openMeteo"]!.AsObject();
    foreach (var pair in expOm["wmoSummaries"]!.AsArray())
    {
      var code = pair![0]!.GetValue<int>();
      Assert.Equal(pair[1]!.GetValue<string>(), WeatherCodes.SummarizeWmoCode(code));
    }

    var om = new OpenMeteoWeatherProvider(client, new OpenMeteoWeatherOptions(BaseUrl: $"{baseUrl}/open-meteo", ApiKey: "om-customer-key", DefaultTimezone: "America/New_York"));
    var omFallback = new OpenMeteoWeatherProvider(client, new OpenMeteoWeatherOptions(BaseUrl: $"{baseUrl}/open-meteo-fallback"));
    var omEmptyHourly = new OpenMeteoWeatherProvider(client, new OpenMeteoWeatherOptions(BaseUrl: $"{baseUrl}/open-meteo-empty-hourly"));
    var omNoBlocks = new OpenMeteoWeatherProvider(client, new OpenMeteoWeatherOptions(BaseUrl: $"{baseUrl}/open-meteo-noblocks"));
    var omError = new OpenMeteoWeatherProvider(client, new OpenMeteoWeatherOptions(BaseUrl: $"{baseUrl}/open-meteo-502"));

    AssertJsonEqual(expOm["current"], await CaptureAsync(() => om.GetCurrent(loc)), "om current");
    AssertJsonEqual(expOm["currentWithTz"], await CaptureAsync(() => om.GetCurrent(locTz)), "om currentWithTz");
    AssertJsonEqual(expOm["currentFallback"], await CaptureAsync(() => omFallback.GetCurrent(loc)), "om currentFallback");
    AssertJsonEqual(expOm["currentEmptyHourly"], await CaptureAsync(() => omEmptyHourly.GetCurrent(loc)), "om currentEmptyHourly");
    AssertJsonEqual(expOm["currentNoBlocks"], await CaptureAsync(() => omNoBlocks.GetCurrent(loc)), "om currentNoBlocks");
    AssertJsonEqual(expOm["forecastDefault"], await CaptureArrayAsync(() => om.GetForecast(loc)), "om forecastDefault");
    AssertJsonEqual(expOm["forecastSlice"], await CaptureArrayAsync(() => om.GetForecast(loc, 2)), "om forecastSlice");
    AssertJsonEqual(expOm["forecastMissing"], await CaptureArrayAsync(() => omNoBlocks.GetForecast(loc, 3)), "om forecastMissing");
    AssertJsonEqual(expOm["hourlyDefault"], await CaptureArrayAsync(() => om.GetHourly(loc)), "om hourlyDefault");
    AssertJsonEqual(expOm["hourly30"], await CaptureArrayAsync(() => om.GetHourly(loc, 30)), "om hourly30");
    AssertJsonEqual(expOm["hourlyMissing"], await CaptureArrayAsync(() => omNoBlocks.GetHourly(loc, 6)), "om hourlyMissing");
    AssertJsonEqual(expOm["http502"], await CaptureAsync(() => omError.GetCurrent(loc)), "om http502");

    // 2. OpenWeather
    var expOw = expected["openWeather"]!.AsObject();
    foreach (var pair in expOw["owmToWmo"]!.AsArray())
    {
      var owmCode = pair![0]!.GetValue<int>();
      Assert.Equal(pair[1]!.GetValue<int>(), WeatherCodes.OwmCodeToWmoCode(owmCode));
    }
    foreach (var pair in expOw["wmoSummaries"]!.AsArray())
    {
      var code = pair![0]!.GetValue<int>();
      Assert.Equal(pair[1]!.GetValue<string>(), WeatherCodes.SummarizeWmoCode(code));
    }

    var ow = new OpenWeatherProvider(client, new OpenWeatherOptions(BaseUrl: $"{baseUrl}/openweather", ApiKey: "owm-secret-key-xyz"), env: _ => null);
    var owNoKey = new OpenWeatherProvider(client, new OpenWeatherOptions(BaseUrl: $"{baseUrl}/openweather", ApiKey: ""), env: _ => null);
    var owFallback = new OpenWeatherProvider(client, new OpenWeatherOptions(BaseUrl: $"{baseUrl}/openweather-fallback", ApiKey: "owm-secret-key-xyz"), env: _ => null);
    var owNoBlocks = new OpenWeatherProvider(client, new OpenWeatherOptions(BaseUrl: $"{baseUrl}/openweather-noblocks", ApiKey: "owm-secret-key-xyz"), env: _ => null);
    var owError = new OpenWeatherProvider(client, new OpenWeatherOptions(BaseUrl: $"{baseUrl}/openweather-401", ApiKey: "owm-secret-key-xyz"), env: _ => null);

    AssertJsonEqual(expOw["missingKey"], await CaptureAsync(() => owNoKey.GetCurrent(loc)), "ow missingKey");
    AssertJsonEqual(expOw["current"], await CaptureAsync(() => ow.GetCurrent(loc)), "ow current");
    AssertJsonEqual(expOw["currentFallback"], await CaptureAsync(() => owFallback.GetCurrent(loc)), "ow currentFallback");
    AssertJsonEqual(expOw["currentNoBlocks"], await CaptureAsync(() => owNoBlocks.GetCurrent(loc)), "ow currentNoBlocks");
    AssertJsonEqual(expOw["forecastSlice"], await CaptureArrayAsync(() => ow.GetForecast(loc, 2)), "ow forecastSlice");
    AssertJsonEqual(expOw["forecastMissing"], await CaptureArrayAsync(() => owNoBlocks.GetForecast(loc, 3)), "ow forecastMissing");
    AssertJsonEqual(expOw["hourlySlice"], await CaptureArrayAsync(() => ow.GetHourly(loc, 2)), "ow hourlySlice");
    AssertJsonEqual(expOw["hourlyMissing"], await CaptureArrayAsync(() => owNoBlocks.GetHourly(loc, 6)), "ow hourlyMissing");
    var err401 = await CaptureAsync(() => owError.GetCurrent(loc));
    AssertJsonEqual(expOw["http401"], err401, "ow http401");
    Assert.DoesNotContain("owm-secret-key-xyz", err401["error"]!.GetValue<string>());

    AssertSecretsMatch("@molecule/api-weather-openweather", expOw["secrets"]!.AsArray());

    // Wire-level comparison
    var csharpWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) csharpWire.Add(req);
    Assert.Equal(nodeWire, csharpWire);
  }
}
