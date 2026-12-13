using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class HealthDataVendorTests
{
  private sealed record RecordedRequest(
    string Method,
    string RawTarget,
    string? Authorization,
    string? Accept,
    string? AcceptLanguage,
    string? UserAgent,
    string? ContentType,
    string Body);

  private static JsonElement Elem(object value) =>
    JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

  private static JsonElement StrElem(string value) => JsonSerializer.SerializeToElement(value);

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
      return ErrorObject(ex);
    }
  }

  private static async Task<JsonObject> CaptureNullableAsync(Func<Task<JsonElement?>> action)
  {
    try
    {
      var value = await action();
      return new JsonObject { ["value"] = value is { } v ? JsonNode.Parse(v.GetRawText()) : null };
    }
    catch (Exception ex)
    {
      return ErrorObject(ex);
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
      return ErrorObject(ex);
    }
  }

  private static async Task<JsonObject> CaptureStringsAsync(Func<Task<string[]>> action)
  {
    try
    {
      var items = await action();
      var arr = new JsonArray();
      foreach (var item in items) arr.Add(item);
      return new JsonObject { ["value"] = arr };
    }
    catch (Exception ex)
    {
      return ErrorObject(ex);
    }
  }

  private static JsonObject CaptureSync(Action action)
  {
    try
    {
      action();
      return new JsonObject { ["value"] = true };
    }
    catch (Exception ex)
    {
      return ErrorObject(ex);
    }
  }

  private static JsonObject ErrorObject(Exception ex)
  {
    var obj = new JsonObject { ["error"] = ex.Message };
    if (ex is OpenFoodFactsRateLimitedException rl)
    {
      obj["code"] = rl.Code;
      obj["retryAfterSeconds"] = rl.RetryAfterSeconds is { } s ? JsonValue.Create(s) : null;
    }
    return obj;
  }

  private sealed class SnapshotCredentialsStore : IWearableCredentialsStore
  {
    private readonly ConcurrentDictionary<string, JsonElement> map = new();

    public Task<JsonElement?> Read(string userId, string providerName) =>
      Task.FromResult(map.TryGetValue($"{providerName}:{userId}", out var val) ? (JsonElement?)val : null);

    public Task Write(string providerName, JsonElement connection)
    {
      var userId = connection.GetProperty("userId").GetString()!;
      map[$"{providerName}:{userId}"] = connection.Clone();
      return Task.CompletedTask;
    }

    public Task Remove(string userId, string providerName)
    {
      map.TryRemove($"{providerName}:{userId}", out _);
      return Task.CompletedTask;
    }

    public JsonObject Snapshot()
    {
      var obj = new JsonObject();
      foreach (var pair in map.OrderBy(p => p.Key, StringComparer.Ordinal))
      {
        obj[pair.Key] = JsonNode.Parse(pair.Value.GetRawText());
      }
      return obj;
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

  private static void AssertWireMatch(IReadOnlyList<RecordedRequest> expected, IReadOnlyList<RecordedRequest> actual)
  {
    Assert.Equal(expected.Count, actual.Count);
    for (var i = 0; i < expected.Count; i++)
    {
      var e = expected[i];
      var a = actual[i];
      Assert.Equal(e.Method, a.Method);
      Assert.Equal(e.RawTarget, a.RawTarget);
      Assert.Equal(e.Authorization, a.Authorization);
      if (e.Accept != "*/*")
        Assert.Equal(e.Accept, a.Accept);
      if (e.AcceptLanguage != "*")
        Assert.Equal(e.AcceptLanguage, a.AcceptLanguage);
      if (e.RawTarget.StartsWith("/off", StringComparison.Ordinal))
        Assert.Equal(e.UserAgent, a.UserAgent);
      Assert.Equal(e.ContentType, a.ContentType);
      Assert.Equal(e.Body, a.Body);
    }
  }

  [Fact]
  public async Task PublishedHealthDataVendors()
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
      var auth = http.Request.Headers.Authorization.FirstOrDefault();
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        auth,
        http.Request.Headers.Accept.FirstOrDefault(),
        http.Request.Headers.AcceptLanguage.FirstOrDefault(),
        http.Request.Headers.UserAgent.FirstOrDefault(),
        http.Request.ContentType,
        body));

      http.Response.ContentType = "application/json";

      // 1. RxNorm
      if (path == "/rxnorm/drugs.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          drugGroup = new
          {
            name = "metformin 500",
            conceptGroup = new object[]
            {
              new
              {
                tty = "SCD",
                conceptProperties = new[] { new { rxcui = "860975", name = "metformin hydrochloride 500 MG Oral Tablet", tty = "SCD" } }
              },
              new
              {
                tty = "SBD",
                conceptProperties = new[] { new { rxcui = "860978", name = "Glucophage 500 MG Oral Tablet", tty = "SBD" } }
              },
              new
              {
                tty = "OTHER",
                conceptProperties = new[] { new { rxcui = "999", name = "Other Concept", tty = "OTHER" } }
              }
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/rxnorm/rxcui/860975/properties.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          properties = new { rxcui = "860975", name = "metformin hydrochloride 500 MG Oral Tablet", tty = "SCD" }
        }), http.RequestAborted);
        return;
      }
      if (path == "/rxnorm/rxcui/860975/related.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          relatedGroup = new
          {
            rxcui = "860975",
            conceptGroup = new object[]
            {
              new { tty = "IN", conceptProperties = new[] { new { rxcui = "6809", name = "metformin", tty = "IN" } } },
              new { tty = "BN", conceptProperties = new[] { new { rxcui = "151392", name = "Glucophage", tty = "BN" } } },
              new { tty = "DF", conceptProperties = new[] { new { rxcui = "317541", name = "Oral Tablet", tty = "DF" } } }
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/rxnorm/rxcui/brand-only/properties.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          properties = new { rxcui = "brand-only", name = "Glucophage", tty = "BN" }
        }), http.RequestAborted);
        return;
      }
      if (path == "/rxnorm/rxcui/brand-only/related.json")
      {
        http.Response.StatusCode = 500;
        await http.Response.WriteAsync("{\"error\":\"unavailable\"}", http.RequestAborted);
        return;
      }
      if (path == "/rxnorm/rxcui/missing/properties.json")
      {
        await http.Response.WriteAsync("{}", http.RequestAborted);
        return;
      }
      if (path == "/rxnorm/interaction/list.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          fullInteractionTypeGroup = new object[]
          {
            new
            {
              sourceName = "DrugBank",
              fullInteractionType = new object[]
              {
                new
                {
                  minConcept = new[] { new { rxcui = "860975" }, new { rxcui = "197361" } },
                  interactionPair = new object[]
                  {
                    new
                    {
                      severity = "severe",
                      description = "Lactic acidosis risk",
                      interactionConcept = new[]
                      {
                        new { minConceptItem = new { rxcui = "860975" } },
                        new { minConceptItem = new { rxcui = "197361" } }
                      }
                    },
                    new
                    {
                      severity = "medium",
                      description = "Monitor closely"
                    },
                    new
                    {
                      severity = "minor",
                      description = "Mild effect"
                    },
                    new
                    {
                      severity = "N/A",
                      description = "Unclassified"
                    }
                  }
                }
              }
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/rxnorm-404/interaction/list.json") { http.Response.StatusCode = 404; return; }
      if (path == "/rxnorm-410/interaction/list.json") { http.Response.StatusCode = 410; return; }
      if (path == "/rxnorm-503/interaction/list.json") { http.Response.StatusCode = 503; return; }
      if (path == "/rxnorm-500/interaction/list.json") { http.Response.StatusCode = 500; return; }
      if (path == "/rxnorm/rxcui/860975/ndcs.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          ndcGroup = new { rxcui = "860975", ndcList = new { ndc = new[] { "00087-6060-05", "", "00087-6060-10" } } }
        }), http.RequestAborted);
        return;
      }

      // 2. Open Food Facts
      if (path == "/off/cgi/search.pl")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          count = 1,
          page = 2,
          page_size = 5,
          products = new object[]
          {
            new
            {
              code = "7394376616228",
              product_name = "   ",
              product_name_en = "Oat Drink Barista",
              brands = "Oatly, Oatly AB",
              image_url = "https://img.example.test/oat.jpg",
              ingredients_text_en = "water, oats 10%, rapeseed oil, salt",
              serving_size = " 1 cup (240ml) ",
              serving_quantity = "240",
              quantity = "1 L",
              nutriments = new Dictionary<string, object>
              {
                ["energy-kcal_100g"] = 61,
                ["proteins_100g"] = "1.0",
                ["fat_100g"] = 3.0,
                ["saturated-fat_100g"] = 0.3,
                ["carbohydrates_100g"] = 6.6,
                ["sugars_100g"] = 3.4,
                ["fiber_100g"] = 0.8,
                ["salt_100g"] = 0.1,
                ["energy-kcal_serving"] = 146,
                ["proteins_serving"] = 2.4,
                ["salt_serving"] = 0.25
              }
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/off/api/v2/product/00123456.json")
      {
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          status = 1,
          code = "00123456",
          product = new
          {
            code = "00123456",
            product_name = "Crunchy Granola",
            brands = "Acme Foods",
            image_front_url = "https://img.example.test/front.jpg",
            image_url = "https://img.example.test/fallback.jpg",
            ingredients_text = "oats, honey",
            serving_quantity = 30,
            serving_size = "30g",
            product_quantity_unit = "g",
            nutriments = new Dictionary<string, object>
            {
              ["energy-kcal_100g"] = 420,
              ["proteins_100g"] = 9.5,
              ["fat_100g"] = 14.0,
              ["carbohydrates_100g"] = 62.0,
              ["sodium_100g"] = 0.25
            }
          }
        }), http.RequestAborted);
        return;
      }
      if (path == "/off/api/v2/product/not-found.json")
      {
        await http.Response.WriteAsync("{\"status\":0,\"status_verbose\":\"product not found\"}", http.RequestAborted);
        return;
      }
      if (path.StartsWith("/off-429/", StringComparison.Ordinal))
      {
        http.Response.StatusCode = 429;
        http.Response.Headers["Retry-After"] = "45";
        return;
      }
      if (path.StartsWith("/off-429-bad/", StringComparison.Ordinal))
      {
        http.Response.StatusCode = 429;
        http.Response.Headers["Retry-After"] = "not-a-date";
        return;
      }
      if (path.StartsWith("/off-500/", StringComparison.Ordinal))
      {
        http.Response.StatusCode = 500;
        return;
      }

      // 3. Fitbit
      if (path == "/fitbit-token")
      {
        if (body.Contains("code=code-malformed", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync("{\"access_token\":\"only-access\"}", http.RequestAborted);
          return;
        }
        if (body.Contains("grant_type=refresh_token", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            access_token = "fb-refreshed-at",
            refresh_token = "fb-refreshed-rt",
            expires_in = 28800,
            scope = "activity sleep"
          }), http.RequestAborted);
          return;
        }
        var isPublic = body.Contains("code=code-pub", StringComparison.Ordinal);
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          access_token = isPublic ? "fb-pub-fail-revoke" : "fb-at-1",
          refresh_token = isPublic ? "fb-pub-rt" : "fb-rt-1",
          expires_in = 28800,
          scope = "activity heartrate sleep weight profile",
          user_id = isPublic ? "FB-PUB" : "FB-USER-1"
        }), http.RequestAborted);
        return;
      }
      if (path == "/fitbit-revoke")
      {
        if (body.Contains("fb-pub-fail-revoke", StringComparison.Ordinal))
        {
          http.Response.StatusCode = 500;
          await http.Response.WriteAsync("{\"error\":\"revoke failed\"}", http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync("{}", http.RequestAborted);
        return;
      }
      if (path.StartsWith("/fitbit/", StringComparison.Ordinal))
      {
        if (auth == "Bearer fb-expired-401")
        {
          http.Response.StatusCode = 401;
          await http.Response.WriteAsync("{\"errors\":[{\"errorType\":\"expired_token\"}]}", http.RequestAborted);
          return;
        }
        if (path == "/fitbit/user/-/activities/date/2026-05-01.json")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            summary = new
            {
              steps = 9450,
              distances = new[] { new { activity = "total", distance = 7.25 }, new { activity = "tracker", distance = 7.25 } },
              caloriesOut = 2350,
              fairlyActiveMinutes = 20,
              veryActiveMinutes = 35,
              lightlyActiveMinutes = 110,
              floors = 12,
              elevation = 36.5,
              restingHeartRate = 58
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/fitbit/user/-/sleep/date/2026-05-01.json")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            sleep = new object[]
            {
              new
              {
                logId = 2002,
                dateOfSleep = "2026-05-01",
                startTime = "2026-05-01T14:00:00.000Z",
                endTime = "2026-05-01T14:30:00.000Z",
                duration = 1800000,
                efficiency = 90,
                isMainSleep = false,
                type = "classic"
              },
              new
              {
                logId = 1001,
                dateOfSleep = "2026-05-01",
                startTime = "2026-04-30T23:00:00.000Z",
                endTime = "2026-05-01T07:00:00.000Z",
                duration = 28800000,
                efficiency = 92,
                isMainSleep = true,
                minutesAsleep = 430,
                timeInBed = 480,
                type = "stages",
                levels = new
                {
                  summary = new Dictionary<string, object>
                  {
                    ["wake"] = new { minutes = 50 },
                    ["light"] = new { minutes = 230 },
                    ["deep"] = new { minutes = 100 },
                    ["rem"] = new { minutes = 100 }
                  },
                  data = new object[]
                  {
                    new { dateTime = "2026-04-30T23:00:00.000Z", level = "wake", seconds = 600 },
                    new { dateTime = "2026-04-30T23:10:00.000Z", level = "deep", seconds = 1800 },
                    new { dateTime = "not-a-date", level = "rem", seconds = 300 }
                  }
                }
              }
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/fitbit/user/-/activities/heart/date/2026-05-01/1d.json")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new Dictionary<string, object>
          {
            ["activities-heart"] = new[]
            {
              new
              {
                dateTime = "2026-05-01",
                value = new
                {
                  restingHeartRate = 57,
                  heartRateZones = new object[]
                  {
                    new { name = "Out of Range", min = 30, max = 94, minutes = 1320, caloriesOut = 1500.5 },
                    new { name = "Fat Burn", min = 94, max = 131, minutes = 45, caloriesOut = 320.0 },
                    new { name = "InvalidNoMax", min = 131 }
                  }
                }
              }
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/fitbit/user/-/body/log/weight/date/2026-04-20/2026-05-01.json")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            weight = new object[]
            {
              new { logId = 2, date = "2026-05-01", time = "08:15:00", weight = 72.4, bmi = 22.8, fat = 16.2 },
              new { logId = 1, date = "2026-04-21", weight = 73.0 }
            }
          }), http.RequestAborted);
          return;
        }
      }

      // 4. Oura
      if (path == "/oura-token")
      {
        if (body.Contains("code=code-malformed", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync("{\"access_token\":\"only-access\"}", http.RequestAborted);
          return;
        }
        if (body.Contains("grant_type=refresh_token", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            access_token = "oura-refreshed-at",
            refresh_token = "oura-refreshed-rt",
            expires_in = 86400
          }), http.RequestAborted);
          return;
        }
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          access_token = "oura-at-1",
          refresh_token = "oura-rt-1",
          expires_in = 86400,
          scope = "daily heartrate personal session"
        }), http.RequestAborted);
        return;
      }
      if (path == "/oura-revoke")
      {
        await http.Response.WriteAsync("{}", http.RequestAborted);
        return;
      }
      if (path.StartsWith("/oura/", StringComparison.Ordinal))
      {
        if (auth == "Bearer oura-expired-401")
        {
          http.Response.StatusCode = 401;
          await http.Response.WriteAsync("{\"detail\":\"Unauthorized\"}", http.RequestAborted);
          return;
        }
        if (path == "/oura/usercollection/daily_activity")
        {
          var day = http.Request.Query["start_date"].ToString();
          if (day == "2026-05-02")
          {
            await http.Response.WriteAsync("{\"data\":[]}", http.RequestAborted);
            return;
          }
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            data = new[]
            {
              new
              {
                day = "2026-05-01",
                steps = 11200,
                equivalent_walking_distance = 8600,
                total_calories = 2480,
                high_activity_time = 900,
                medium_activity_time = 1500,
                low_activity_time = 2100
              }
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/oura/usercollection/sleep")
        {
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            data = new object[]
            {
              new
              {
                id = "oura-nap",
                day = "2026-05-01",
                bedtime_start = "2026-05-01T14:00:00+00:00",
                bedtime_end = "2026-05-01T14:25:00+00:00",
                type = "sleep",
                total_sleep_duration = 1200,
                time_in_bed = 1500
              },
              new
              {
                id = "oura-main",
                day = "2026-05-01",
                bedtime_start = "2026-04-30T23:00:00+00:00",
                bedtime_end = "2026-05-01T07:00:00+00:00",
                type = "long_sleep",
                total_sleep_duration = 25200,
                time_in_bed = 28800,
                awake_time = 3600,
                light_sleep_duration = 12600,
                deep_sleep_duration = 6300,
                rem_sleep_duration = 6300,
                efficiency = 88,
                sleep_phase_5_min = "4112239"
              }
            }
          }), http.RequestAborted);
          return;
        }
        if (path == "/oura/usercollection/heartrate")
        {
          var startDt = http.Request.Query["start_datetime"].ToString();
          if (startDt.StartsWith("2026-05-02", StringComparison.Ordinal))
          {
            await http.Response.WriteAsync("{\"data\":[]}", http.RequestAborted);
            return;
          }
          await http.Response.WriteAsync(JsonSerializer.Serialize(new
          {
            data = new[]
            {
              new { bpm = 68, source = "awake", timestamp = "2026-05-01T09:00:00+00:00" },
              new { bpm = 52, source = "sleep", timestamp = "2026-05-01T03:00:00+00:00" },
              new { bpm = 0, source = "bad", timestamp = "2026-05-01T04:00:00+00:00" },
              new { bpm = 74, source = "awake", timestamp = "2026-05-01T12:00:00+00:00" }
            }
          }), http.RequestAborted);
          return;
        }
      }

      http.Response.StatusCode = 404;
    });

    await server.StartAsync();
    var baseUrl = server.Urls.Single().TrimEnd('/');

    var expected = JsonNode.Parse(await Published.Run(
      "health-data-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl })))!.AsObject();

    var nodeWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) nodeWire.Add(req);

    using var client = new HttpClient();
    static byte[] DetRandom(int size)
    {
      var bytes = new byte[size];
      for (var i = 0; i < size; i++) bytes[i] = (byte)((i + 1) & 0xFF);
      return bytes;
    }
    static long FixedNow() => 1750000000000L;

    // 1. RxNorm
    var expRx = expected["rxnorm"]!.AsObject();
    var rx = new RxNormDrugDatabaseProvider(client, new RxNormOptions(BaseUrl: $"{baseUrl}/rxnorm/"));
    var rx404 = new RxNormDrugDatabaseProvider(client, new RxNormOptions(BaseUrl: $"{baseUrl}/rxnorm-404"));
    var rx410 = new RxNormDrugDatabaseProvider(client, new RxNormOptions(BaseUrl: $"{baseUrl}/rxnorm-410"));
    var rx503 = new RxNormDrugDatabaseProvider(client, new RxNormOptions(BaseUrl: $"{baseUrl}/rxnorm-503"));
    var rx500 = new RxNormDrugDatabaseProvider(client, new RxNormOptions(BaseUrl: $"{baseUrl}/rxnorm-500"));

    AssertJsonEqual(expRx["searchEmpty"], await CaptureArrayAsync(() => rx.SearchDrug("   ")), "rx searchEmpty");
    AssertJsonEqual(expRx["search"], await CaptureArrayAsync(() => rx.SearchDrug("metformin 500")), "rx search");
    AssertJsonEqual(expRx["getDrugFull"], await CaptureNullableAsync(() => rx.GetDrug(StrElem("860975"))), "rx getDrugFull");
    AssertJsonEqual(expRx["getDrugRelatedFail"], await CaptureNullableAsync(() => rx.GetDrug(StrElem("brand-only"))), "rx getDrugRelatedFail");
    AssertJsonEqual(expRx["getDrugMissing"], await CaptureNullableAsync(() => rx.GetDrug(StrElem("missing"))), "rx getDrugMissing");
    AssertJsonEqual(expRx["interactionsTooFew"], await CaptureArrayAsync(() => rx.CheckInteractions([StrElem("860975")])), "rx interactionsTooFew");
    AssertJsonEqual(expRx["interactions"], await CaptureArrayAsync(() => rx.CheckInteractions([StrElem("860975"), StrElem("197361")])), "rx interactions");
    AssertJsonEqual(expRx["interactions404"], await CaptureArrayAsync(() => rx404.CheckInteractions([StrElem("1"), StrElem("2")])), "rx interactions404");
    AssertJsonEqual(expRx["interactions410"], await CaptureArrayAsync(() => rx410.CheckInteractions([StrElem("1"), StrElem("2")])), "rx interactions410");
    AssertJsonEqual(expRx["interactions503"], await CaptureArrayAsync(() => rx503.CheckInteractions([StrElem("1"), StrElem("2")])), "rx interactions503");
    AssertJsonEqual(expRx["interactions500"], await CaptureArrayAsync(() => rx500.CheckInteractions([StrElem("1"), StrElem("2")])), "rx interactions500");
    AssertJsonEqual(expRx["ndcs"], await CaptureStringsAsync(() => rx.GetNDCs(StrElem("860975"))), "rx ndcs");

    // 2. Open Food Facts
    var expOff = expected["openFoodFacts"]!.AsObject();
    var off = new OpenFoodFactsNutritionProvider(client, new OpenFoodFactsOptions(BaseUrl: $"{baseUrl}/off", UserAgent: "TestApp/1.0 (test@example.com)"));
    var off429 = new OpenFoodFactsNutritionProvider(client, new OpenFoodFactsOptions(BaseUrl: $"{baseUrl}/off-429"));
    var off429Bad = new OpenFoodFactsNutritionProvider(client, new OpenFoodFactsOptions(BaseUrl: $"{baseUrl}/off-429-bad"));
    var off500 = new OpenFoodFactsNutritionProvider(client, new OpenFoodFactsOptions(BaseUrl: $"{baseUrl}/off-500"));

    AssertJsonEqual(expOff["search"], await CaptureArrayAsync(() => off.SearchFood("oat milk", Elem(new { limit = 5, page = 2 }))), "off search");
    AssertJsonEqual(expOff["byBarcode"], await CaptureNullableAsync(() => off.GetFoodByBarcode(StrElem("00123456"))), "off byBarcode");
    AssertJsonEqual(expOff["byId"], await CaptureNullableAsync(() => off.GetFood(StrElem("00123456"))), "off byId");
    AssertJsonEqual(expOff["notFound"], await CaptureNullableAsync(() => off.GetFoodByBarcode(StrElem("not-found"))), "off notFound");
    AssertJsonEqual(expOff["rateLimited"], await CaptureNullableAsync(() => off429.GetFoodByBarcode(StrElem("1"))), "off rateLimited");
    AssertJsonEqual(expOff["rateLimitedBadHeader"], await CaptureNullableAsync(() => off429Bad.GetFoodByBarcode(StrElem("1"))), "off rateLimitedBadHeader");
    AssertJsonEqual(expOff["serverError"], await CaptureNullableAsync(() => off500.GetFoodByBarcode(StrElem("1"))), "off serverError");

    // 3. Fitbit
    var expFb = expected["fitbit"]!.AsObject();
    var fbStore = new SnapshotCredentialsStore();
    var fbVerifiers = new InMemoryFitbitCodeVerifierStore();
    var fb = new FitbitWearableProvider(
      client,
      new FitbitProviderOptions(
        RedirectUri: "https://app.example.test/auth/fitbit/callback",
        CredentialsStore: fbStore,
        ClientId: "fb-client",
        ClientSecret: "fb-secret",
        CodeVerifierStore: fbVerifiers,
        ApiBaseUrl: $"{baseUrl}/fitbit",
        AuthorizeUrl: "https://www.fitbit.com/oauth2/authorize",
        TokenUrl: $"{baseUrl}/fitbit-token",
        RevokeUrl: $"{baseUrl}/fitbit-revoke",
        RandomBytes: DetRandom,
        Now: FixedNow),
      env: _ => null);
    var fbPublic = new FitbitWearableProvider(
      client,
      new FitbitProviderOptions(
        RedirectUri: "https://app.example.test/auth/fitbit/callback",
        CredentialsStore: fbStore,
        ClientId: "fb-pub-client",
        ApiBaseUrl: $"{baseUrl}/fitbit",
        TokenUrl: $"{baseUrl}/fitbit-token",
        RevokeUrl: $"{baseUrl}/fitbit-revoke",
        RandomBytes: DetRandom,
        Now: FixedNow),
      env: _ => null);

    Assert.Equal(expFb["providerName"]!.GetValue<string>(), fb.ProviderName);
    AssertJsonEqual(expFb["missingRedirect"], CaptureSync(() => _ = new FitbitWearableProvider(client, new FitbitProviderOptions("", fbStore))), "fb missingRedirect");

    var fbAuthStart = await fb.StartAuthorize();
    AssertJsonEqual(expFb["authStart"], JsonNode.Parse(fbAuthStart.GetRawText()), "fb authStart");
    var fbVerifier = await fbVerifiers.Take(fbAuthStart.GetProperty("state").GetString()!);
    Assert.NotNull(fbVerifier);
    await fbVerifiers.Put("code-fb-1", fbVerifier!);

    AssertJsonEqual(expFb["connect"], await CaptureAsync(() => fb.Connect("user-1", "code-fb-1")), "fb connect");
    AssertJsonEqual(expFb["connectMissingVerifier"], await CaptureAsync(() => fb.Connect("user-1", "code-missing")), "fb connectMissingVerifier");
    AssertJsonEqual(expFb["connectPublic"], await CaptureAsync(() => fbPublic.ConnectWithVerifier("user-pub", "code-pub", "manual-verifier")), "fb connectPublic");
    AssertJsonEqual(expFb["connectMalformed"], await CaptureAsync(() => fb.ConnectWithVerifier("user-bad", "code-malformed", "v")), "fb connectMalformed");
    AssertJsonEqual(expFb["activity"], await CaptureAsync(() => fb.GetDailyActivity("user-1", "2026-05-01")), "fb activity");
    AssertJsonEqual(expFb["sleep"], await CaptureArrayAsync(() => fb.GetDailySleep("user-1", "2026-05-01")), "fb sleep");
    AssertJsonEqual(expFb["heartRate"], await CaptureAsync(() => fb.GetDailyHeartRate("user-1", "2026-05-01")), "fb heartRate");
    AssertJsonEqual(expFb["weight"], await CaptureArrayAsync(() => fb.GetWeight("user-1", Elem(new { start = "2026-04-20", end = "2026-05-01" }))), "fb weight");
    AssertJsonEqual(expFb["refresh"], await CaptureAsync(() => fb.RefreshConnection("user-1")), "fb refresh");

    await fbStore.Write("fitbit", Elem(new { userId = "user-401", providerAccountId = "fb-u401", accessToken = "fb-expired-401", refreshToken = "fb-rt-401", connectedAt = FixedNow() }));
    AssertJsonEqual(expFb["reactive401"], await CaptureAsync(() => fb.GetDailyActivity("user-401", "2026-05-01")), "fb reactive401");

    await fbStore.Write("fitbit", Elem(new { userId = "user-stale", providerAccountId = "fb-ustale", accessToken = "fb-stale-tok", refreshToken = "fb-rt-stale", expiresAt = FixedNow() - 1000, connectedAt = FixedNow() }));
    AssertJsonEqual(expFb["proactive"], await CaptureAsync(() => fb.GetDailyActivity("user-stale", "2026-05-01")), "fb proactive");

    AssertJsonEqual(expFb["ghost"], await CaptureAsync(() => fb.GetDailyActivity("ghost", "2026-05-01")), "fb ghost");
    await fb.Disconnect("user-1");
    await fb.Disconnect("user-pub");
    AssertJsonEqual(expFb["storeAfterDisconnect"], fbStore.Snapshot(), "fb storeAfterDisconnect");
    AssertSecretsMatch("@molecule/api-wearable-fitbit", expFb["secrets"]!.AsArray());

    // 4. Oura
    var expOura = expected["oura"]!.AsObject();
    var ouraStore = new SnapshotCredentialsStore();
    var oura = new OuraWearableProvider(
      client,
      new OuraProviderOptions(
        RedirectUri: "https://app.example.test/auth/oura/callback",
        CredentialsStore: ouraStore,
        ClientId: "oura-client",
        ClientSecret: "oura-secret",
        ApiBaseUrl: $"{baseUrl}/oura",
        AuthorizeUrl: "https://cloud.ouraring.com/oauth/authorize",
        TokenUrl: $"{baseUrl}/oura-token",
        RevokeUrl: $"{baseUrl}/oura-revoke",
        RandomBytes: DetRandom,
        Now: FixedNow),
      env: _ => null);

    Assert.Equal(expOura["providerName"]!.GetValue<string>(), oura.ProviderName);
    AssertJsonEqual(expOura["missingRedirect"], CaptureSync(() => _ = new OuraWearableProvider(client, new OuraProviderOptions("", ouraStore))), "oura missingRedirect");
    AssertJsonEqual(expOura["authStart"], JsonNode.Parse(oura.StartAuthorize().GetRawText()), "oura authStart");
    AssertJsonEqual(expOura["connect"], await CaptureAsync(() => oura.Connect("user-1", "code-oura-1")), "oura connect");
    AssertJsonEqual(expOura["connectMalformed"], await CaptureAsync(() => oura.Connect("user-bad", "code-malformed")), "oura connectMalformed");
    AssertJsonEqual(expOura["activity"], await CaptureAsync(() => oura.GetDailyActivity("user-1", "2026-05-01")), "oura activity");
    AssertJsonEqual(expOura["activityEmpty"], await CaptureAsync(() => oura.GetDailyActivity("user-1", "2026-05-02")), "oura activityEmpty");
    AssertJsonEqual(expOura["sleep"], await CaptureArrayAsync(() => oura.GetDailySleep("user-1", "2026-05-01")), "oura sleep");
    AssertJsonEqual(expOura["heartRate"], await CaptureAsync(() => oura.GetDailyHeartRate("user-1", "2026-05-01")), "oura heartRate");
    AssertJsonEqual(expOura["heartRateEmpty"], await CaptureAsync(() => oura.GetDailyHeartRate("user-1", "2026-05-02")), "oura heartRateEmpty");
    AssertJsonEqual(expOura["weight"], await CaptureArrayAsync(() => oura.GetWeight("user-1", Elem(new { start = "2026-04-01", end = "2026-05-01" }))), "oura weight");
    AssertJsonEqual(expOura["refresh"], await CaptureAsync(() => oura.RefreshConnection("user-1")), "oura refresh");

    await ouraStore.Write("oura", Elem(new { userId = "user-401", providerAccountId = "", accessToken = "oura-expired-401", refreshToken = "oura-rt-401", connectedAt = FixedNow() }));
    AssertJsonEqual(expOura["reactive401"], await CaptureAsync(() => oura.GetDailyActivity("user-401", "2026-05-01")), "oura reactive401");

    AssertJsonEqual(expOura["ghost"], await CaptureAsync(() => oura.GetDailyActivity("ghost", "2026-05-01")), "oura ghost");
    await oura.Disconnect("user-1");
    AssertJsonEqual(expOura["storeAfterDisconnect"], ouraStore.Snapshot(), "oura storeAfterDisconnect");
    AssertSecretsMatch("@molecule/api-wearable-oura", expOura["secrets"]!.AsArray());

    // Wire-level comparison across all 4 health/food/wearable vendors
    var csharpWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) csharpWire.Add(req);
    AssertWireMatch(nodeWire, csharpWire);
  }
}
