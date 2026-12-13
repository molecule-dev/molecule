using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed record RxNormOptions(
  string? BaseUrl = null,
  int TimeoutMs = 10000);

public sealed class RxNormHttpException(int status) : HttpRequestException($"RxNorm API request failed with status {status}")
{
  public int Status => status;
}

public sealed class RxNormDrugDatabaseProvider(
  HttpClient client,
  RxNormOptions? config = null) : IDrugDatabaseProvider
{
  private const string DefaultBaseUrl = "https://rxnav.nlm.nih.gov/REST";
  private const string SourceName = "rxnorm";

  private static readonly HashSet<string> BrandTtys = ["BN", "SBD", "SBDC", "SBDF", "SBDG"];
  private static readonly HashSet<string> GenericTtys = ["IN", "PIN", "MIN", "SCD", "SCDC", "SCDF", "SCDG"];
  private static readonly HashSet<string> RelatedGenericTtys = ["IN", "PIN", "MIN", "SCD"];
  private static readonly HashSet<string> RelatedBrandTtys = ["BN", "SBD"];
  private static readonly HashSet<string> IngredientTtys = ["IN", "PIN", "MIN"];
  private static readonly HashSet<string> DosageFormTtys = ["DF"];

  private readonly string baseUrl = NormalizeBaseUrl(config?.BaseUrl ?? DefaultBaseUrl);
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;

  private static string NormalizeBaseUrl(string url) => url.EndsWith('/') ? url[..^1] : url;

  private async Task<JsonObject> FetchJson(string url)
  {
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.TryAddWithoutValidation("Accept", "application/json");
    using var response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    if (!response.IsSuccessStatusCode) throw new RxNormHttpException((int)response.StatusCode);
    var raw = await response.Content.ReadAsStringAsync(cts.Token);
    return JsonNode.Parse(raw)?.AsObject() ?? new JsonObject();
  }

  private static List<JsonObject> FlattenConceptGroups(JsonArray? groups, HashSet<string>? filterTtys = null)
  {
    var result = new List<JsonObject>();
    if (groups == null) return result;
    foreach (var node in groups)
    {
      if (node is not JsonObject group) continue;
      if (filterTtys != null)
      {
        var tty = group["tty"]?.GetValueKind() == JsonValueKind.String ? group["tty"]!.GetValue<string>() : null;
        if (string.IsNullOrEmpty(tty) || !filterTtys.Contains(tty)) continue;
      }
      if (group["conceptProperties"] is not JsonArray props) continue;
      foreach (var item in props)
      {
        if (item is JsonObject obj) result.Add(obj);
      }
    }
    return result;
  }

  private static string? GetStr(JsonObject obj, string key) =>
    obj[key]?.GetValueKind() == JsonValueKind.String ? obj[key]!.GetValue<string>() : null;

  private static JsonElement MapMatch(JsonObject record)
  {
    var id = GetStr(record, "rxcui") ?? "";
    var name = GetStr(record, "name") ?? "";
    var tty = GetStr(record, "tty");
    var isBrand = !string.IsNullOrEmpty(tty) && BrandTtys.Contains(tty);
    var isGeneric = !string.IsNullOrEmpty(tty) && GenericTtys.Contains(tty);
    return ChannelHelpers.ToElement(new JsonObject
    {
      ["id"] = id,
      ["name"] = name,
      ["genericName"] = isGeneric ? name : null,
      ["brandName"] = isBrand ? name : null,
      ["source"] = SourceName
    });
  }

  private static string NormalizeSeverity(string? raw)
  {
    if (string.IsNullOrEmpty(raw)) return "unknown";
    return raw.Trim().ToLowerInvariant() switch
    {
      "high" or "severe" or "contraindicated" => "high",
      "moderate" or "medium" => "moderate",
      "low" or "minor" => "low",
      _ => "unknown"
    };
  }

  public async Task<JsonElement[]> SearchDrug(string query)
  {
    if (string.IsNullOrWhiteSpace(query)) return [];
    var url = $"{baseUrl}/drugs.json?name={WeatherHttpHelpers.EncodeSearchParam(query)}";
    var data = await FetchJson(url);
    var records = FlattenConceptGroups(data["drugGroup"]?["conceptGroup"] as JsonArray);
    return records.Select(MapMatch).ToArray();
  }

  public async Task<JsonElement?> GetDrug(JsonElement id)
  {
    var idStr = ChannelHelpers.RecipientString(id);
    var propertiesUrl = $"{baseUrl}/rxcui/{WireFormat.Encode(idStr)}/properties.json";
    var propertiesResp = await FetchJson(propertiesUrl);
    if (propertiesResp["properties"] is not JsonObject properties) return null;
    var rxcui = GetStr(properties, "rxcui");
    if (string.IsNullOrEmpty(rxcui)) return null;

    JsonObject? related = null;
    try
    {
      var relatedUrl = $"{baseUrl}/rxcui/{WireFormat.Encode(idStr)}/related.json?tty={WeatherHttpHelpers.EncodeSearchParam("IN SBD SCD DF BN")}";
      related = await FetchJson(relatedUrl);
    }
    catch (Exception)
    {
      related = null;
    }

    string? genericName = null;
    string? brandName = null;
    var tty = GetStr(properties, "tty");
    var name = GetStr(properties, "name") ?? "";
    if (name.Length > 0)
    {
      if (!string.IsNullOrEmpty(tty) && GenericTtys.Contains(tty)) genericName = name;
      else if (!string.IsNullOrEmpty(tty) && BrandTtys.Contains(tty)) brandName = name;
    }

    var relatedGroups = related?["relatedGroup"]?["conceptGroup"] as JsonArray;
    if (relatedGroups != null)
    {
      if (genericName == null)
      {
        var first = FlattenConceptGroups(relatedGroups, RelatedGenericTtys).FirstOrDefault();
        if (first != null && GetStr(first, "name") is { Length: > 0 } genName) genericName = genName;
      }
      if (brandName == null)
      {
        var first = FlattenConceptGroups(relatedGroups, RelatedBrandTtys).FirstOrDefault();
        if (first != null && GetStr(first, "name") is { Length: > 0 } brName) brandName = brName;
      }
    }

    var dosageForms = new JsonArray();
    foreach (var df in FlattenConceptGroups(relatedGroups, DosageFormTtys))
    {
      if (GetStr(df, "name") is { Length: > 0 } dfName) dosageForms.Add(dfName);
    }

    var ingredients = new JsonArray();
    foreach (var ing in FlattenConceptGroups(relatedGroups, IngredientTtys))
    {
      if (GetStr(ing, "name") is { Length: > 0 } ingName)
      {
        var ingId = GetStr(ing, "rxcui");
        ingredients.Add(new JsonObject
        {
          ["id"] = !string.IsNullOrEmpty(ingId) ? ingId : null,
          ["name"] = ingName,
          ["strength"] = null
        });
      }
    }

    return ChannelHelpers.ToElement(new JsonObject
    {
      ["id"] = rxcui,
      ["name"] = name,
      ["genericName"] = genericName,
      ["brandName"] = brandName,
      ["dosageForms"] = dosageForms,
      ["ingredients"] = ingredients,
      ["source"] = SourceName
    });
  }

  public async Task<JsonElement[]> CheckInteractions(JsonElement[] drugIds)
  {
    if (drugIds.Length < 2) return [];
    var ids = drugIds.Select(ChannelHelpers.RecipientString).ToArray();
    var url = $"{baseUrl}/interaction/list.json?rxcuis={WeatherHttpHelpers.EncodeSearchParam(string.Join(" ", ids))}";

    JsonObject data;
    try
    {
      data = await FetchJson(url);
    }
    catch (RxNormHttpException ex) when (ex.Status is 404 or 410 or 503)
    {
      return [];
    }

    var results = new List<JsonElement>();
    if (data["fullInteractionTypeGroup"] is not JsonArray groups) return [];
    foreach (var groupNode in groups)
    {
      if (groupNode is not JsonObject group) continue;
      var sourceName = GetStr(group, "sourceName");
      if (group["fullInteractionType"] is not JsonArray entries) continue;
      foreach (var entryNode in entries)
      {
        if (entryNode is not JsonObject entry) continue;
        var involvedIds = new List<string>();
        if (entry["minConcept"] is JsonArray minConcepts)
        {
          foreach (var c in minConcepts)
          {
            if (c is JsonObject co && GetStr(co, "rxcui") is { Length: > 0 } cid) involvedIds.Add(cid);
          }
        }
        if (entry["interactionPair"] is not JsonArray pairs) continue;
        foreach (var pairNode in pairs)
        {
          if (pairNode is not JsonObject pair) continue;
          var pairIds = new List<string>();
          if (pair["interactionConcept"] is JsonArray concepts)
          {
            foreach (var ic in concepts)
            {
              if (ic is JsonObject ico &&
                  ico["minConceptItem"] is JsonObject mci &&
                  GetStr(mci, "rxcui") is { Length: > 0 } pid)
              {
                pairIds.Add(pid);
              }
            }
          }
          var chosenIds = pairIds.Count >= 2 ? pairIds : involvedIds;
          var idsArray = new JsonArray();
          foreach (var cid in chosenIds) idsArray.Add(cid);
          var sourcesArray = new JsonArray();
          if (!string.IsNullOrEmpty(sourceName)) sourcesArray.Add(sourceName);

          results.Add(ChannelHelpers.ToElement(new JsonObject
          {
            ["drugIds"] = idsArray,
            ["severity"] = NormalizeSeverity(GetStr(pair, "severity")),
            ["description"] = GetStr(pair, "description") ?? "",
            ["sources"] = sourcesArray
          }));
        }
      }
    }
    return results.ToArray();
  }

  public async Task<string[]> GetNDCs(JsonElement drugId)
  {
    var idStr = ChannelHelpers.RecipientString(drugId);
    var url = $"{baseUrl}/rxcui/{WireFormat.Encode(idStr)}/ndcs.json";
    var data = await FetchJson(url);
    var ndcs = data["ndcGroup"]?["ndcList"]?["ndc"] as JsonArray;
    if (ndcs == null) return [];
    var result = new List<string>();
    foreach (var node in ndcs)
    {
      if (node is JsonValue v && v.GetValueKind() == JsonValueKind.String && v.GetValue<string>() is { Length: > 0 } s)
        result.Add(s);
    }
    return result.ToArray();
  }
}

public sealed record OpenFoodFactsOptions(
  string? BaseUrl = null,
  string? UserAgent = null,
  int TimeoutMs = 10000);

public sealed class OpenFoodFactsRateLimitedException(string message, double? retryAfterSeconds) : Exception(message)
{
  public const string RateLimitedCode = "RATE_LIMITED";
  public string Code => RateLimitedCode;
  public double? RetryAfterSeconds => retryAfterSeconds;
}

public sealed class OpenFoodFactsHttpException(int status) : HttpRequestException($"Open Food Facts API request failed with status {status}")
{
  public int Status => status;
}

public sealed class OpenFoodFactsNutritionProvider(
  HttpClient client,
  OpenFoodFactsOptions? config = null,
  TimeProvider? clock = null) : INutritionDatabaseProvider
{
  private const string DefaultBaseUrl = "https://world.openfoodfacts.org";
  private const string DefaultUserAgent = "OpenFoodFactsClient/1.0";
  private const int DefaultSearchLimit = 20;
  private const int DefaultSearchPage = 1;
  private const string SourceName = "open-food-facts";

  private const string SearchFields =
    "code,_id,product_name,product_name_en,brands,image_front_url,image_url,ingredients_text,ingredients_text_en,serving_size,serving_quantity,product_quantity_unit,quantity,nutriments";

  private readonly string baseUrl = config?.BaseUrl ?? DefaultBaseUrl;
  private readonly string userAgent = config?.UserAgent ?? DefaultUserAgent;
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;
  private readonly TimeProvider time = clock ?? TimeProvider.System;

  private double? ParseRetryAfter(string? value)
  {
    if (value == null) return null;
    var trimmed = value.Trim();
    if (trimmed.Length == 0) return null;
    if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds) &&
        double.IsFinite(seconds) &&
        seconds >= 0)
    {
      return Math.Floor(seconds);
    }
    if (DateTimeOffset.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date))
    {
      var deltaMs = (date - time.GetUtcNow()).TotalMilliseconds;
      return deltaMs > 0 ? Math.Ceiling(deltaMs / 1000.0) : 0;
    }
    return null;
  }

  private async Task<JsonObject> FetchJson(string url)
  {
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Get, url);
    req.Headers.TryAddWithoutValidation("Accept", "application/json");
    req.Headers.TryAddWithoutValidation("User-Agent", userAgent);
    using var response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    if ((int)response.StatusCode == 429)
    {
      var retryHeader = response.Headers.TryGetValues("retry-after", out var vals) ? vals.FirstOrDefault() : null;
      throw new OpenFoodFactsRateLimitedException(
        "Open Food Facts API rate limit exceeded (HTTP 429)",
        ParseRetryAfter(retryHeader));
    }
    if (!response.IsSuccessStatusCode) throw new OpenFoodFactsHttpException((int)response.StatusCode);
    var raw = await response.Content.ReadAsStringAsync(cts.Token);
    return JsonNode.Parse(raw)?.AsObject() ?? new JsonObject();
  }

  private static string? GetStr(JsonObject obj, string key) =>
    obj[key]?.GetValueKind() == JsonValueKind.String ? obj[key]!.GetValue<string>() : null;

  private static double? NumberOrNull(JsonNode? node)
  {
    if (node is not JsonValue v) return null;
    var kind = v.GetValueKind();
    if (kind == JsonValueKind.Number && v.TryGetValue<double>(out var num) && double.IsFinite(num))
      return num;
    if (kind == JsonValueKind.String)
    {
      var trimmed = v.GetValue<string>().Trim();
      if (trimmed.Length == 0) return 0;
      if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) && double.IsFinite(parsed))
        return parsed;
    }
    return null;
  }

  private static string DetectReferenceUnit(JsonObject product)
  {
    var unit = GetStr(product, "product_quantity_unit")?.ToLowerInvariant();
    if (unit is "ml" or "l") return "ml";
    var qty = GetStr(product, "quantity")?.ToLowerInvariant() ?? "";
    if (Regex.IsMatch(qty, @"\b(ml|cl|dl|l|liter|litre)\b")) return "ml";
    return "g";
  }

  private static JsonObject BuildNutritionFacts(JsonObject nutriments, string suffix, double referenceQuantity, string referenceUnit)
  {
    var sodiumGrams = NumberOrNull(nutriments[$"sodium_{suffix}"]);
    var saltGrams = NumberOrNull(nutriments[$"salt_{suffix}"]);
    double? sodiumMg = null;
    if (sodiumGrams is { } sg) sodiumMg = sg * 1000.0;
    else if (saltGrams is { } saltG) sodiumMg = (saltG / 2.5) * 1000.0;

    static JsonNode? NumNode(double? v) => v is { } d ? JsonValue.Create(d) : null;

    return new JsonObject
    {
      ["referenceQuantity"] = referenceQuantity,
      ["referenceUnit"] = referenceUnit,
      ["calories"] = NumNode(NumberOrNull(nutriments[$"energy-kcal_{suffix}"])),
      ["protein"] = NumNode(NumberOrNull(nutriments[$"proteins_{suffix}"])),
      ["fat"] = NumNode(NumberOrNull(nutriments[$"fat_{suffix}"])),
      ["saturatedFat"] = NumNode(NumberOrNull(nutriments[$"saturated-fat_{suffix}"])),
      ["carbs"] = NumNode(NumberOrNull(nutriments[$"carbohydrates_{suffix}"])),
      ["sugar"] = NumNode(NumberOrNull(nutriments[$"sugars_{suffix}"])),
      ["fiber"] = NumNode(NumberOrNull(nutriments[$"fiber_{suffix}"])),
      ["sodium"] = NumNode(sodiumMg)
    };
  }

  private static JsonObject? BuildPerServing(JsonObject product, string referenceUnit)
  {
    if (product["nutriments"] is not JsonObject nutriments) return null;
    var servingQuantity = NumberOrNull(product["serving_quantity"]);
    if (servingQuantity is not > 0) return null;
    var facts = BuildNutritionFacts(nutriments, "serving", servingQuantity.Value, referenceUnit);
    var hasAny = facts["calories"] != null ||
                 facts["protein"] != null ||
                 facts["fat"] != null ||
                 facts["saturatedFat"] != null ||
                 facts["carbs"] != null ||
                 facts["sugar"] != null ||
                 facts["fiber"] != null ||
                 facts["sodium"] != null;
    if (!hasAny) return null;

    facts["serving"] = new JsonObject
    {
      ["quantity"] = servingQuantity.Value,
      ["unit"] = referenceUnit,
      ["label"] = GetStr(product, "serving_size")?.Trim() ?? ""
    };
    return facts;
  }

  private static string PickName(JsonObject product)
  {
    if (GetStr(product, "product_name") is { } n && n.Trim().Length > 0) return n;
    if (GetStr(product, "product_name_en") is { } nen && nen.Trim().Length > 0) return nen;
    return "";
  }

  private static string PickIngredients(JsonObject product)
  {
    if (GetStr(product, "ingredients_text") is { } t && t.Trim().Length > 0) return t;
    if (GetStr(product, "ingredients_text_en") is { } ten && ten.Trim().Length > 0) return ten;
    return "";
  }

  private static string? PickImageUrl(JsonObject product)
  {
    if (GetStr(product, "image_front_url") is { Length: > 0 } front) return front;
    if (GetStr(product, "image_url") is { Length: > 0 } img) return img;
    return null;
  }

  private static JsonElement MapProduct(JsonObject product)
  {
    var referenceUnit = DetectReferenceUnit(product);
    var nutriments = product["nutriments"] as JsonObject ?? new JsonObject();
    var code = GetStr(product, "code");
    var id = code ?? GetStr(product, "_id") ?? "";
    var brand = GetStr(product, "brands")?.Split(',')[0].Trim();

    return ChannelHelpers.ToElement(new JsonObject
    {
      ["id"] = id,
      ["name"] = PickName(product),
      ["brand"] = !string.IsNullOrEmpty(brand) ? brand : null,
      ["barcode"] = !string.IsNullOrEmpty(code) ? code : null,
      ["nutrition"] = BuildNutritionFacts(nutriments, "100g", 100, referenceUnit),
      ["perServing"] = BuildPerServing(product, referenceUnit),
      ["imageUrl"] = PickImageUrl(product),
      ["ingredientsText"] = PickIngredients(product),
      ["source"] = SourceName
    });
  }

  private async Task<JsonElement?> Lookup(string barcode)
  {
    var url = $"{baseUrl}/api/v2/product/{WireFormat.Encode(barcode)}.json";
    var data = await FetchJson(url);
    var status = data["status"] is JsonValue sv && sv.GetValueKind() == JsonValueKind.Number && sv.TryGetValue<double>(out var s) ? s : 0;
    if (status != 1 || data["product"] is not JsonObject product) return null;
    return MapProduct(product);
  }

  public async Task<JsonElement[]> SearchFood(string query, JsonElement? options = null)
  {
    var limit = options is { ValueKind: JsonValueKind.Object } opt1 && ChannelHelpers.TryGetDouble(opt1, "limit", out var l)
      ? l
      : DefaultSearchLimit;
    var page = options is { ValueKind: JsonValueKind.Object } opt2 && ChannelHelpers.TryGetDouble(opt2, "page", out var p)
      ? p
      : DefaultSearchPage;

    var qs = WeatherHttpHelpers.BuildQuery(
    [
      ("search_terms", query),
      ("json", "1"),
      ("page_size", limit.ToString("R", CultureInfo.InvariantCulture)),
      ("page", page.ToString("R", CultureInfo.InvariantCulture)),
      ("fields", SearchFields)
    ]);
    var data = await FetchJson($"{baseUrl}/cgi/search.pl?{qs}");
    if (data["products"] is not JsonArray products) return [];
    return products.OfType<JsonObject>().Select(MapProduct).ToArray();
  }

  public Task<JsonElement?> GetFoodByBarcode(JsonElement barcode) =>
    Lookup(ChannelHelpers.RecipientString(barcode));

  public Task<JsonElement?> GetFood(JsonElement id) =>
    Lookup(ChannelHelpers.RecipientString(id));
}

public interface IWearableCredentialsStore
{
  Task<JsonElement?> Read(string userId, string providerName);
  Task Write(string providerName, JsonElement connection);
  Task Remove(string userId, string providerName);
}

public interface IFitbitCodeVerifierStore
{
  Task Put(string state, string verifier);
  Task<string?> Take(string state);
}

public interface IWearableProvider
{
  string ProviderName { get; }
  Task<JsonElement> GetDailyActivity(string userId, string date);
  Task<JsonElement[]> GetDailySleep(string userId, string date);
  Task<JsonElement> GetDailyHeartRate(string userId, string date);
  Task<JsonElement[]> GetWeight(string userId, JsonElement range);
  Task<JsonElement> Connect(string userId, string code);
  Task<JsonElement> RefreshConnection(string userId);
  Task Disconnect(string userId);
}

public sealed class InMemoryWearableCredentialsStore : IWearableCredentialsStore
{
  private readonly ConcurrentDictionary<(string UserId, string Provider), JsonElement> entries = new();

  public Task<JsonElement?> Read(string userId, string providerName) =>
    Task.FromResult(entries.TryGetValue((userId, providerName), out var val) ? (JsonElement?)val : null);

  public Task Write(string providerName, JsonElement connection)
  {
    var userId = ChannelHelpers.GetString(connection, "userId") ?? "";
    entries[(userId, providerName)] = connection.Clone();
    return Task.CompletedTask;
  }

  public Task Remove(string userId, string providerName)
  {
    entries.TryRemove((userId, providerName), out _);
    return Task.CompletedTask;
  }
}

public sealed class InMemoryFitbitCodeVerifierStore : IFitbitCodeVerifierStore
{
  private readonly ConcurrentDictionary<string, string> entries = new();

  public Task Put(string state, string verifier)
  {
    entries[state] = verifier;
    return Task.CompletedTask;
  }

  public Task<string?> Take(string state) =>
    Task.FromResult(entries.TryRemove(state, out var value) ? value : null);
}

internal static class WearableHelpers
{
  internal static string Base64UrlEncode(ReadOnlySpan<byte> bytes) =>
    Convert.ToBase64String(bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=');

  internal static string Sha256Base64Url(string input) =>
    Base64UrlEncode(SHA256.HashData(Encoding.UTF8.GetBytes(input)));

  internal static string FormEncode(IEnumerable<(string Key, string Value)> fields) =>
    string.Join("&", fields.Select(p => $"{WireFormat.Encode(p.Key)}={WireFormat.Encode(p.Value)}"));

  internal static long JsRound(double value) => (long)Math.Floor(value + 0.5);

  internal static string? GetStr(JsonObject? obj, string key) =>
    obj?[key]?.GetValueKind() == JsonValueKind.String ? obj[key]!.GetValue<string>() : null;

  internal static double? GetNum(JsonObject? obj, string key) =>
    obj?[key] is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<double>(out var d) ? d : null;
}

public sealed record FitbitProviderOptions(
  string RedirectUri,
  IWearableCredentialsStore CredentialsStore,
  string? ClientId = null,
  string? ClientSecret = null,
  IFitbitCodeVerifierStore? CodeVerifierStore = null,
  string[]? Scopes = null,
  string? ApiBaseUrl = null,
  string? AuthorizeUrl = null,
  string? TokenUrl = null,
  string? RevokeUrl = null,
  int TimeoutMs = 15000,
  Func<int, byte[]>? RandomBytes = null,
  Func<long>? Now = null);

public sealed class FitbitWearableProvider : IWearableProvider
{
  public const string ProviderKey = "fitbit";
  private const string DefaultApiBaseUrl = "https://api.fitbit.com/1";
  private const string DefaultAuthorizeUrl = "https://www.fitbit.com/oauth2/authorize";
  private const string DefaultTokenUrl = "https://api.fitbit.com/oauth2/token";
  private const string DefaultRevokeUrl = "https://api.fitbit.com/oauth2/revoke";
  private static readonly string[] DefaultScopes = ["activity", "heartrate", "sleep", "weight", "profile"];

  private readonly IHttpProvider http;
  private readonly FitbitProviderOptions options;
  private readonly string apiBaseUrl;
  private readonly string authorizeUrl;
  private readonly string tokenUrl;
  private readonly string revokeUrl;
  private readonly int timeoutMs;
  private readonly string[] scopes;
  private readonly Func<int, byte[]> randomBytes;
  private readonly Func<long> now;
  private readonly ILogSink? logger;
  private readonly Func<string, string?> getEnv;

  public FitbitWearableProvider(
    IHttpProvider http,
    FitbitProviderOptions options,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
  {
    if (string.IsNullOrEmpty(options.RedirectUri))
      throw new InvalidOperationException("Fitbit bond is missing required option: redirectUri");
    if (options.CredentialsStore == null)
      throw new InvalidOperationException("Fitbit bond is missing required option: credentialsStore");

    this.http = http;
    this.options = options;
    apiBaseUrl = options.ApiBaseUrl ?? DefaultApiBaseUrl;
    authorizeUrl = options.AuthorizeUrl ?? DefaultAuthorizeUrl;
    tokenUrl = options.TokenUrl ?? DefaultTokenUrl;
    revokeUrl = options.RevokeUrl ?? DefaultRevokeUrl;
    timeoutMs = options.TimeoutMs;
    scopes = options.Scopes ?? DefaultScopes;
    randomBytes = options.RandomBytes ?? RandomNumberGenerator.GetBytes;
    now = options.Now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    this.logger = logger;
    getEnv = env ?? Environment.GetEnvironmentVariable;
  }

  public FitbitWearableProvider(
    HttpClient client,
    FitbitProviderOptions options,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
    : this(new DirectHttpProvider(client), options, logger, env) { }

  public string ProviderName => ProviderKey;

  public static string Base64UrlEncode(ReadOnlySpan<byte> bytes) => WearableHelpers.Base64UrlEncode(bytes);
  public static string Sha256Base64Url(string input) => WearableHelpers.Sha256Base64Url(input);

  public static string MapSleepStage(string level) => level switch
  {
    "wake" or "awake" => "awake",
    "light" => "light",
    "deep" => "deep",
    "rem" => "rem",
    "restless" => "restless",
    "asleep" => "asleep",
    _ => "unknown"
  };

  public static JsonElement FromFitbitActivity(string date, JsonObject raw)
  {
    var summary = raw["summary"] as JsonObject ?? new JsonObject();
    double distanceMeters = 0;
    if (summary["distances"] is JsonArray { Count: > 0 } distances)
    {
      JsonObject? total = null;
      double sum = 0;
      foreach (var node in distances)
      {
        if (node is not JsonObject d) continue;
        var dist = WearableHelpers.GetNum(d, "distance") ?? 0;
        if (WearableHelpers.GetStr(d, "activity") == "total" && total == null) total = d;
        sum += dist;
      }
      distanceMeters = total != null ? (WearableHelpers.GetNum(total, "distance") ?? 0) * 1000.0 : sum * 1000.0;
    }

    var activeMinutes = (WearableHelpers.GetNum(summary, "fairlyActiveMinutes") ?? 0) +
                        (WearableHelpers.GetNum(summary, "veryActiveMinutes") ?? 0) +
                        (WearableHelpers.GetNum(summary, "lightlyActiveMinutes") ?? 0);

    var result = new JsonObject
    {
      ["date"] = date,
      ["steps"] = summary["steps"]?.DeepClone() ?? 0,
      ["distanceMeters"] = distanceMeters,
      ["caloriesOut"] = summary["caloriesOut"]?.DeepClone() ?? 0,
      ["activeMinutes"] = activeMinutes
    };
    if (summary["floors"] is { } floors) result["floors"] = floors.DeepClone();
    if (summary["elevation"] is { } elev) result["elevationMeters"] = elev.DeepClone();
    if (summary["restingHeartRate"] is { } rhr) result["restingHeartRate"] = rhr.DeepClone();
    return ChannelHelpers.ToElement(result);
  }

  public static JsonElement[] FromFitbitSleep(string date, JsonObject raw)
  {
    var entries = raw["sleep"] as JsonArray ?? [];
    var mapped = new List<(double SortKey, JsonObject Node)>();

    foreach (var node in entries)
    {
      if (node is not JsonObject entry) continue;

      JsonArray? segments = null;
      if (entry["levels"]?["data"] is JsonArray levelData)
      {
        segments = [];
        foreach (var segNode in levelData)
        {
          if (segNode is not JsonObject d) continue;
          var dtStr = WearableHelpers.GetStr(d, "dateTime") ?? "";
          var seconds = WearableHelpers.GetNum(d, "seconds");
          if (seconds is null || !double.IsFinite(seconds.Value)) continue;
          if (!ChannelHelpers.TryParseJsDate(dtStr, out var startDto)) continue;
          double startMs = startDto.ToUnixTimeMilliseconds();
          double endMs = startMs + seconds.Value * 1000.0;
          if (!double.IsFinite(startMs) || Math.Abs(startMs) > 8.64e15 ||
              !double.IsFinite(endMs) || Math.Abs(endMs) > 8.64e15)
          {
            continue;
          }
          segments.Add(new JsonObject
          {
            ["stage"] = MapSleepStage(WearableHelpers.GetStr(d, "level") ?? ""),
            ["start"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)startMs)),
            ["end"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)endMs)),
            ["durationSeconds"] = seconds.Value
          });
        }
      }

      JsonObject? stageSummary = null;
      if (entry["levels"]?["summary"] is JsonObject sumObj)
      {
        var outSum = new JsonObject();
        var wake = (sumObj["wake"] ?? sumObj["awake"]) as JsonObject;
        if (wake?["minutes"] is { } wm) outSum["awakeMinutes"] = wm.DeepClone();
        if (sumObj["light"]?["minutes"] is { } lm) outSum["lightMinutes"] = lm.DeepClone();
        if (sumObj["deep"]?["minutes"] is { } dm) outSum["deepMinutes"] = dm.DeepClone();
        if (sumObj["rem"]?["minutes"] is { } rm) outSum["remMinutes"] = rm.DeepClone();
        if (sumObj["restless"]?["minutes"] is { } rlm) outSum["restlessMinutes"] = rlm.DeepClone();
        if (outSum.Count > 0) stageSummary = outSum;
      }

      var duration = WearableHelpers.GetNum(entry, "duration") ?? 0;
      var efficiency = WearableHelpers.GetNum(entry, "efficiency");
      var timeInBed = WearableHelpers.GetNum(entry, "timeInBed") ?? WearableHelpers.JsRound(duration / 60_000.0);
      var timeAsleep = WearableHelpers.GetNum(entry, "minutesAsleep") ??
                       WearableHelpers.JsRound(((duration / 60_000.0) * (efficiency ?? 100.0)) / 100.0);

      var idStr = entry["logId"] switch
      {
        JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>(),
        JsonValue v when v.GetValueKind() == JsonValueKind.Number => v.ToJsonString(),
        _ => "undefined"
      };
      var dateOfSleep = WearableHelpers.GetStr(entry, "dateOfSleep");
      var startTime = WearableHelpers.GetStr(entry, "startTime") ?? "";
      var endTime = WearableHelpers.GetStr(entry, "endTime") ?? "";

      var session = new JsonObject
      {
        ["id"] = idStr,
        ["date"] = !string.IsNullOrEmpty(dateOfSleep) ? dateOfSleep : date,
        ["start"] = startTime,
        ["end"] = endTime,
        ["timeInBedMinutes"] = timeInBed,
        ["timeAsleepMinutes"] = timeAsleep
      };
      if (entry["efficiency"] is { } effNode) session["efficiency"] = effNode.DeepClone();
      session["isMainSleep"] = entry["isMainSleep"] is JsonValue b && b.GetValueKind() == JsonValueKind.True;
      if (stageSummary != null) session["stageSummary"] = stageSummary;
      if (segments != null) session["segments"] = segments;

      var sortKey = ChannelHelpers.TryParseJsDate(startTime, out var sortDto)
        ? (double)sortDto.ToUnixTimeMilliseconds()
        : double.NaN;
      mapped.Add((sortKey, session));
    }

    mapped.Sort((a, b) =>
    {
      if (double.IsNaN(a.SortKey) || double.IsNaN(b.SortKey)) return 0;
      return a.SortKey.CompareTo(b.SortKey);
    });
    return mapped.Select(m => ChannelHelpers.ToElement(m.Node)).ToArray();
  }

  public static JsonElement FromFitbitHeartRate(string date, JsonObject raw)
  {
    var day = (raw["activities-heart"] as JsonArray)?.FirstOrDefault() as JsonObject;
    var value = day?["value"] as JsonObject ?? new JsonObject();
    var dayDate = WearableHelpers.GetStr(day, "dateTime");

    var result = new JsonObject
    {
      ["date"] = !string.IsNullOrEmpty(dayDate) ? dayDate : date
    };
    if (value["restingHeartRate"] is { } rhr) result["restingHeartRate"] = rhr.DeepClone();

    if (value["heartRateZones"] is JsonArray rawZones)
    {
      var zones = new JsonArray();
      foreach (var zn in rawZones)
      {
        if (zn is not JsonObject z) continue;
        if (z["min"] is null || z["max"] is null) continue;
        var zone = new JsonObject
        {
          ["name"] = WearableHelpers.GetStr(z, "name") ?? "unknown",
          ["minBpm"] = z["min"]!.DeepClone(),
          ["maxBpm"] = z["max"]!.DeepClone(),
          ["minutes"] = z["minutes"]?.DeepClone() ?? 0
        };
        if (z["caloriesOut"] is { } cal) zone["caloriesOut"] = cal.DeepClone();
        zones.Add(zone);
      }
      result["zones"] = zones;
    }

    return ChannelHelpers.ToElement(result);
  }

  public static JsonElement[] FromFitbitWeight(JsonObject raw)
  {
    var entries = raw["weight"] as JsonArray ?? [];
    var mapped = new List<(string RecordedAt, JsonObject Node)>();
    foreach (var node in entries)
    {
      if (node is not JsonObject entry) continue;
      var entryDate = WearableHelpers.GetStr(entry, "date") ?? "";
      var entryTime = WearableHelpers.GetStr(entry, "time") ?? "00:00:00";
      var recordedAt = $"{entryDate}T{entryTime}Z";

      var item = new JsonObject();
      if (entry["logId"] is JsonValue idVal && idVal.GetValueKind() != JsonValueKind.Null)
      {
        item["id"] = idVal.GetValueKind() == JsonValueKind.String ? idVal.GetValue<string>() : idVal.ToJsonString();
      }
      item["recordedAt"] = recordedAt;
      item["date"] = entryDate;
      item["weightKg"] = entry["weight"]?.DeepClone();
      if (entry["fat"] is { } fat) item["bodyFatPercent"] = fat.DeepClone();
      if (entry["bmi"] is { } bmi) item["bmi"] = bmi.DeepClone();
      mapped.Add((recordedAt, item));
    }

    mapped.Sort((a, b) => string.Compare(a.RecordedAt, b.RecordedAt, StringComparison.Ordinal));
    return mapped.Select(m => ChannelHelpers.ToElement(m.Node)).ToArray();
  }

  private string GetClientId()
  {
    var id = options.ClientId ?? getEnv("OAUTH_FITBIT_CLIENT_ID");
    if (string.IsNullOrEmpty(id))
      throw new InvalidOperationException("Fitbit bond is missing OAUTH_FITBIT_CLIENT_ID (or clientId option).");
    return id;
  }

  private string? GetClientSecret() => options.ClientSecret ?? getEnv("OAUTH_FITBIT_CLIENT_SECRET");

  private (JsonObject Headers, string? ClientIdBody) TokenAuth()
  {
    var clientId = GetClientId();
    var clientSecret = GetClientSecret();
    var headers = new JsonObject
    {
      ["content-type"] = "application/x-www-form-urlencoded",
      ["accept"] = "application/json"
    };
    if (!string.IsNullOrEmpty(clientSecret))
    {
      var basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{clientId}:{clientSecret}"));
      headers["authorization"] = "Basic " + basic;
      return (headers, null);
    }
    return (headers, clientId);
  }

  private static InvalidOperationException SanitizeError(string scope, Exception error)
  {
    var parts = new List<string> { $"Fitbit {scope} failed" };
    if (error is HttpFailure httpError)
    {
      if (httpError.Response is { } resp) parts.Add($"status={resp.Status}");
      if (!string.IsNullOrEmpty(httpError.Code)) parts.Add($"code={httpError.Code}");
    }
    return new InvalidOperationException(string.Join(" ", parts));
  }

  private static bool IsUnauthorized(Exception error) => error is HttpFailure { Response.Status: 401 };

  private async Task<JsonObject> CallTokenEndpoint(List<(string Key, string Value)> parameters, string scope)
  {
    var (headers, clientIdBody) = TokenAuth();
    var allParams = new List<(string Key, string Value)>();
    if (!string.IsNullOrEmpty(clientIdBody)) allParams.Add(("client_id", clientIdBody));
    allParams.AddRange(parameters);
    var body = WearableHelpers.FormEncode(allParams);

    try
    {
      var response = await http.Post(tokenUrl, JsonValue.Create(body), new JsonObject
      {
        ["headers"] = headers,
        ["timeout"] = timeoutMs
      });
      var data = response.Data as JsonObject;
      var accessToken = WearableHelpers.GetStr(data, "access_token");
      var refreshToken = WearableHelpers.GetStr(data, "refresh_token");
      if (string.IsNullOrEmpty(accessToken) || string.IsNullOrEmpty(refreshToken))
        throw new InvalidOperationException($"Fitbit {scope} failed: malformed token response");
      return data!;
    }
    catch (InvalidOperationException ex) when (ex.Message.StartsWith($"Fitbit {scope} failed:", StringComparison.Ordinal))
    {
      throw;
    }
    catch (Exception ex)
    {
      throw SanitizeError(scope, ex);
    }
  }

  private async Task<JsonElement> RefreshAccessToken(JsonElement connection)
  {
    var tokenResponse = await CallTokenEndpoint(
    [
      ("grant_type", "refresh_token"),
      ("refresh_token", ChannelHelpers.GetString(connection, "refreshToken") ?? "")
    ], "token refresh");

    var refreshed = JsonNode.Parse(connection.GetRawText())!.AsObject();
    refreshed["accessToken"] = tokenResponse["access_token"]!.GetValue<string>();
    refreshed["refreshToken"] = tokenResponse["refresh_token"]!.GetValue<string>();
    if (WearableHelpers.GetNum(tokenResponse, "expires_in") is { } expiresIn)
      refreshed["expiresAt"] = now() + (long)(expiresIn * 1000);
    else
      refreshed.Remove("expiresAt");

    if (WearableHelpers.GetStr(tokenResponse, "scope") is { Length: > 0 } scopeStr)
    {
      var scopeArray = new JsonArray();
      foreach (var s in scopeStr.Split(' ', StringSplitOptions.RemoveEmptyEntries)) scopeArray.Add(s);
      refreshed["scopes"] = scopeArray;
    }

    var elem = ChannelHelpers.ToElement(refreshed);
    await options.CredentialsStore.Write(ProviderKey, elem);
    return elem;
  }

  private async Task<JsonElement> LoadConnection(string userId)
  {
    var connection = await options.CredentialsStore.Read(userId, ProviderKey);
    if (connection is not { ValueKind: JsonValueKind.Object } conn)
      throw new InvalidOperationException($"Fitbit connection not found for user '{userId}'");
    return conn;
  }

  private async Task<JsonObject> WithAuth(string scope, string userId, Func<string, Task<HttpResult>> call)
  {
    var connection = await LoadConnection(userId);
    var refreshed = false;

    if (ChannelHelpers.TryGetDouble(connection, "expiresAt", out var expiresAt) && expiresAt <= now())
    {
      connection = await RefreshAccessToken(connection);
      refreshed = true;
    }

    try
    {
      var response = await call(ChannelHelpers.GetString(connection, "accessToken") ?? "");
      return response.Data as JsonObject ?? new JsonObject();
    }
    catch (Exception error)
    {
      if (!IsUnauthorized(error) || refreshed)
      {
        var safe = SanitizeError(scope, error);
        logger?.Error($"Fitbit {scope} failed", safe);
        throw safe;
      }

      try
      {
        connection = await RefreshAccessToken(connection);
        var response = await call(ChannelHelpers.GetString(connection, "accessToken") ?? "");
        return response.Data as JsonObject ?? new JsonObject();
      }
      catch (Exception retryError)
      {
        if (retryError.Message.StartsWith("Fitbit bond is missing ", StringComparison.Ordinal))
        {
          logger?.Error($"Fitbit {scope} failed", retryError);
          throw;
        }
        var safe = SanitizeError(scope, retryError);
        logger?.Error($"Fitbit {scope} failed", safe);
        throw safe;
      }
    }
  }

  private JsonObject AuthedOptions(string accessToken) => new()
  {
    ["headers"] = new JsonObject
    {
      ["accept"] = "application/json",
      ["accept-language"] = "metric",
      ["authorization"] = "Bearer " + accessToken
    },
    ["timeout"] = timeoutMs
  };

  public async Task<JsonElement> StartAuthorize()
  {
    if (options.CodeVerifierStore == null)
      throw new InvalidOperationException("Fitbit bond requires `codeVerifierStore` to call startAuthorize. Provide one or drive the OAuth flow yourself.");

    var verifier = WearableHelpers.Base64UrlEncode(randomBytes(32));
    var state = WearableHelpers.Base64UrlEncode(randomBytes(16));
    var challenge = WearableHelpers.Sha256Base64Url(verifier);
    await options.CodeVerifierStore.Put(state, verifier);

    var qs = WearableHelpers.FormEncode(
    [
      ("client_id", GetClientId()),
      ("response_type", "code"),
      ("code_challenge", challenge),
      ("code_challenge_method", "S256"),
      ("scope", string.Join(" ", scopes)),
      ("redirect_uri", options.RedirectUri),
      ("state", state)
    ]);
    var url = authorizeUrl.Contains('?') ? $"{authorizeUrl}&{qs}" : $"{authorizeUrl}?{qs}";
    return ChannelHelpers.ToElement(new { url, state });
  }

  public async Task<JsonElement> Connect(string userId, string code)
  {
    if (options.CodeVerifierStore == null)
      throw new InvalidOperationException("Fitbit bond requires `codeVerifierStore` to call connect(userId, code), or use connectWithVerifier(userId, code, verifier).");
    var verifier = await options.CodeVerifierStore.Take(code);
    if (string.IsNullOrEmpty(verifier))
      throw new InvalidOperationException("Fitbit connect failed: no PKCE verifier found for supplied code.");
    return await ConnectWithVerifier(userId, code, verifier);
  }

  public async Task<JsonElement> ConnectWithVerifier(string userId, string code, string verifier)
  {
    var tokenResponse = await CallTokenEndpoint(
    [
      ("grant_type", "authorization_code"),
      ("code", code),
      ("redirect_uri", options.RedirectUri),
      ("code_verifier", verifier)
    ], "connect");

    var conn = new JsonObject
    {
      ["userId"] = userId,
      ["providerAccountId"] = WearableHelpers.GetStr(tokenResponse, "user_id") ?? "",
      ["accessToken"] = tokenResponse["access_token"]!.GetValue<string>(),
      ["refreshToken"] = tokenResponse["refresh_token"]!.GetValue<string>()
    };
    if (WearableHelpers.GetNum(tokenResponse, "expires_in") is { } expiresIn)
      conn["expiresAt"] = now() + (long)(expiresIn * 1000);
    if (WearableHelpers.GetStr(tokenResponse, "scope") is { Length: > 0 } scopeStr)
    {
      var scopeArray = new JsonArray();
      foreach (var s in scopeStr.Split(' ', StringSplitOptions.RemoveEmptyEntries)) scopeArray.Add(s);
      conn["scopes"] = scopeArray;
    }
    conn["connectedAt"] = now();

    var elem = ChannelHelpers.ToElement(conn);
    await options.CredentialsStore.Write(ProviderKey, elem);
    return elem;
  }

  public async Task<JsonElement> RefreshConnection(string userId)
  {
    var connection = await LoadConnection(userId);
    try
    {
      return await RefreshAccessToken(connection);
    }
    catch (Exception ex)
    {
      if (ex.Message.StartsWith("Fitbit ", StringComparison.Ordinal)) throw;
      throw SanitizeError("refresh", ex);
    }
  }

  public async Task Disconnect(string userId)
  {
    JsonElement? connection = null;
    try
    {
      connection = await options.CredentialsStore.Read(userId, ProviderKey);
    }
    catch (Exception error)
    {
      logger?.Error("Fitbit disconnect read failed", SanitizeError("disconnect", error));
    }

    if (connection is { ValueKind: JsonValueKind.Object } conn)
    {
      try
      {
        var (headers, _) = TokenAuth();
        var body = WearableHelpers.FormEncode([("token", ChannelHelpers.GetString(conn, "accessToken") ?? "")]);
        await http.Post(revokeUrl, JsonValue.Create(body), new JsonObject
        {
          ["headers"] = headers,
          ["timeout"] = timeoutMs
        });
      }
      catch (Exception error)
      {
        logger?.Error("Fitbit revoke failed", SanitizeError("disconnect", error));
      }
    }

    await options.CredentialsStore.Remove(userId, ProviderKey);
  }

  public async Task<JsonElement> GetDailyActivity(string userId, string date)
  {
    var data = await WithAuth(
      "getDailyActivity",
      userId,
      token => http.Get($"{apiBaseUrl}/user/-/activities/date/{WireFormat.Encode(date)}.json", AuthedOptions(token)));
    return FromFitbitActivity(date, data);
  }

  public async Task<JsonElement[]> GetDailySleep(string userId, string date)
  {
    var data = await WithAuth(
      "getDailySleep",
      userId,
      token => http.Get($"{apiBaseUrl}/user/-/sleep/date/{WireFormat.Encode(date)}.json", AuthedOptions(token)));
    return FromFitbitSleep(date, data);
  }

  public async Task<JsonElement> GetDailyHeartRate(string userId, string date)
  {
    var data = await WithAuth(
      "getDailyHeartRate",
      userId,
      token => http.Get($"{apiBaseUrl}/user/-/activities/heart/date/{WireFormat.Encode(date)}/1d.json", AuthedOptions(token)));
    return FromFitbitHeartRate(date, data);
  }

  public async Task<JsonElement[]> GetWeight(string userId, JsonElement range)
  {
    var start = ChannelHelpers.GetString(range, "start") ?? "";
    var end = ChannelHelpers.GetString(range, "end") ?? "";
    var data = await WithAuth(
      "getWeight",
      userId,
      token => http.Get(
        $"{apiBaseUrl}/user/-/body/log/weight/date/{WireFormat.Encode(start)}/{WireFormat.Encode(end)}.json",
        AuthedOptions(token)));
    return FromFitbitWeight(data);
  }
}

public sealed record OuraProviderOptions(
  string RedirectUri,
  IWearableCredentialsStore CredentialsStore,
  string? ClientId = null,
  string? ClientSecret = null,
  string[]? Scopes = null,
  string? ApiBaseUrl = null,
  string? AuthorizeUrl = null,
  string? TokenUrl = null,
  string? RevokeUrl = null,
  int TimeoutMs = 15000,
  Func<int, byte[]>? RandomBytes = null,
  Func<long>? Now = null);

public sealed class OuraWearableProvider : IWearableProvider
{
  public const string ProviderKey = "oura";
  private const string DefaultApiBaseUrl = "https://api.ouraring.com/v2";
  private const string DefaultAuthorizeUrl = "https://cloud.ouraring.com/oauth/authorize";
  private const string DefaultTokenUrl = "https://api.ouraring.com/oauth/token";
  private const string DefaultRevokeUrl = "https://api.ouraring.com/oauth/revoke";
  private const int SleepPhaseSegmentSeconds = 300;
  private static readonly string[] DefaultScopes = ["daily", "heartrate", "personal", "session"];

  private readonly IHttpProvider http;
  private readonly OuraProviderOptions options;
  private readonly string apiBaseUrl;
  private readonly string authorizeUrl;
  private readonly string tokenUrl;
  private readonly string revokeUrl;
  private readonly int timeoutMs;
  private readonly string[] scopes;
  private readonly Func<int, byte[]> randomBytes;
  private readonly Func<long> now;
  private readonly ILogSink? logger;
  private readonly Func<string, string?> getEnv;

  public OuraWearableProvider(
    IHttpProvider http,
    OuraProviderOptions options,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
  {
    if (string.IsNullOrEmpty(options.RedirectUri))
      throw new InvalidOperationException("Oura bond is missing required option: redirectUri");
    if (options.CredentialsStore == null)
      throw new InvalidOperationException("Oura bond is missing required option: credentialsStore");

    this.http = http;
    this.options = options;
    apiBaseUrl = options.ApiBaseUrl ?? DefaultApiBaseUrl;
    authorizeUrl = options.AuthorizeUrl ?? DefaultAuthorizeUrl;
    tokenUrl = options.TokenUrl ?? DefaultTokenUrl;
    revokeUrl = options.RevokeUrl ?? DefaultRevokeUrl;
    timeoutMs = options.TimeoutMs;
    scopes = options.Scopes ?? DefaultScopes;
    randomBytes = options.RandomBytes ?? RandomNumberGenerator.GetBytes;
    now = options.Now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    this.logger = logger;
    getEnv = env ?? Environment.GetEnvironmentVariable;
  }

  public OuraWearableProvider(
    HttpClient client,
    OuraProviderOptions options,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
    : this(new DirectHttpProvider(client), options, logger, env) { }

  public string ProviderName => ProviderKey;

  public static string Base64UrlEncode(ReadOnlySpan<byte> bytes) => WearableHelpers.Base64UrlEncode(bytes);

  public static string MapSleepPhaseDigit(char digit) => digit switch
  {
    '1' => "deep",
    '2' => "light",
    '3' => "rem",
    '4' => "awake",
    _ => "unknown"
  };

  public static JsonArray? DecodeOuraHypnogram(string? hypnogram, string bedtimeStart)
  {
    if (string.IsNullOrEmpty(hypnogram)) return null;
    if (!ChannelHelpers.TryParseJsDate(bedtimeStart, out var anchorDto)) return null;
    var anchor = anchorDto.ToUnixTimeMilliseconds();
    var segments = new JsonArray();
    string? runStage = null;
    var runStartIndex = 0;

    for (var i = 0; i <= hypnogram.Length; i++)
    {
      var stage = i < hypnogram.Length ? MapSleepPhaseDigit(hypnogram[i]) : null;
      if (stage != runStage)
      {
        if (runStage != null)
        {
          var startMs = anchor + (long)runStartIndex * SleepPhaseSegmentSeconds * 1000L;
          var endMs = anchor + (long)i * SleepPhaseSegmentSeconds * 1000L;
          segments.Add(new JsonObject
          {
            ["stage"] = runStage,
            ["start"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds(startMs)),
            ["end"] = WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds(endMs)),
            ["durationSeconds"] = (i - runStartIndex) * SleepPhaseSegmentSeconds
          });
        }
        runStage = stage;
        runStartIndex = i;
      }
    }
    return segments;
  }

  public static JsonElement FromOuraActivity(string date, JsonObject? entry)
  {
    if (entry == null)
    {
      return ChannelHelpers.ToElement(new JsonObject
      {
        ["date"] = date,
        ["steps"] = 0,
        ["distanceMeters"] = 0,
        ["caloriesOut"] = 0,
        ["activeMinutes"] = 0
      });
    }

    var day = WearableHelpers.GetStr(entry, "day");
    var high = WearableHelpers.GetNum(entry, "high_activity_time") ?? 0;
    var medium = WearableHelpers.GetNum(entry, "medium_activity_time") ?? 0;
    var low = WearableHelpers.GetNum(entry, "low_activity_time") ?? 0;

    return ChannelHelpers.ToElement(new JsonObject
    {
      ["date"] = !string.IsNullOrEmpty(day) ? day : date,
      ["steps"] = entry["steps"]?.DeepClone() ?? 0,
      ["distanceMeters"] = entry["equivalent_walking_distance"]?.DeepClone() ?? 0,
      ["caloriesOut"] = entry["total_calories"]?.DeepClone() ?? 0,
      ["activeMinutes"] = WearableHelpers.JsRound((high + medium + low) / 60.0)
    });
  }

  public static JsonElement[] FromOuraSleep(string date, JsonObject raw)
  {
    var entries = raw["data"] as JsonArray ?? [];
    var mapped = new List<(double SortKey, JsonObject Node)>();

    foreach (var node in entries)
    {
      if (node is not JsonObject entry) continue;
      var totalSleepSeconds = WearableHelpers.GetNum(entry, "total_sleep_duration") ?? 0;
      var timeInBedSeconds = WearableHelpers.GetNum(entry, "time_in_bed") ?? totalSleepSeconds;
      var bedtimeStart = WearableHelpers.GetStr(entry, "bedtime_start") ?? "";
      var bedtimeEnd = WearableHelpers.GetStr(entry, "bedtime_end") ?? "";
      var segments = DecodeOuraHypnogram(WearableHelpers.GetStr(entry, "sleep_phase_5_min"), bedtimeStart);

      var stageSummary = new JsonObject();
      if (WearableHelpers.GetNum(entry, "awake_time") is { } awakeSec)
        stageSummary["awakeMinutes"] = WearableHelpers.JsRound(awakeSec / 60.0);
      if (WearableHelpers.GetNum(entry, "light_sleep_duration") is { } lightSec)
        stageSummary["lightMinutes"] = WearableHelpers.JsRound(lightSec / 60.0);
      if (WearableHelpers.GetNum(entry, "deep_sleep_duration") is { } deepSec)
        stageSummary["deepMinutes"] = WearableHelpers.JsRound(deepSec / 60.0);
      if (WearableHelpers.GetNum(entry, "rem_sleep_duration") is { } remSec)
        stageSummary["remMinutes"] = WearableHelpers.JsRound(remSec / 60.0);

      var idStr = entry["id"] switch
      {
        JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>(),
        JsonValue v when v.GetValueKind() == JsonValueKind.Number => v.ToJsonString(),
        _ => "undefined"
      };
      var entryDay = WearableHelpers.GetStr(entry, "day");

      var session = new JsonObject
      {
        ["id"] = idStr,
        ["date"] = !string.IsNullOrEmpty(entryDay) ? entryDay : date,
        ["start"] = bedtimeStart,
        ["end"] = bedtimeEnd,
        ["timeInBedMinutes"] = WearableHelpers.JsRound(timeInBedSeconds / 60.0),
        ["timeAsleepMinutes"] = WearableHelpers.JsRound(totalSleepSeconds / 60.0)
      };
      if (entry["efficiency"] is { } effNode) session["efficiency"] = effNode.DeepClone();
      session["isMainSleep"] = WearableHelpers.GetStr(entry, "type") == "long_sleep";
      if (stageSummary.Count > 0) session["stageSummary"] = stageSummary;
      if (segments != null) session["segments"] = segments;

      var sortKey = ChannelHelpers.TryParseJsDate(bedtimeStart, out var sortDto)
        ? (double)sortDto.ToUnixTimeMilliseconds()
        : double.NaN;
      mapped.Add((sortKey, session));
    }

    mapped.Sort((a, b) =>
    {
      if (double.IsNaN(a.SortKey) || double.IsNaN(b.SortKey)) return 0;
      return a.SortKey.CompareTo(b.SortKey);
    });
    return mapped.Select(m => ChannelHelpers.ToElement(m.Node)).ToArray();
  }

  public static JsonElement FromOuraHeartRate(string date, JsonObject raw)
  {
    var samples = raw["data"] as JsonArray ?? [];
    var min = double.PositiveInfinity;
    foreach (var node in samples)
    {
      if (node is not JsonObject sample) continue;
      if (WearableHelpers.GetNum(sample, "bpm") is { } bpm && bpm > 0 && bpm < min) min = bpm;
    }

    var result = new JsonObject { ["date"] = date };
    if (double.IsFinite(min)) result["restingHeartRate"] = min;
    return ChannelHelpers.ToElement(result);
  }

  private string GetClientId()
  {
    var id = options.ClientId ?? getEnv("OAUTH_OURA_CLIENT_ID");
    if (string.IsNullOrEmpty(id))
      throw new InvalidOperationException("Oura bond is missing OAUTH_OURA_CLIENT_ID (or clientId option).");
    return id;
  }

  private string GetClientSecret()
  {
    var secret = options.ClientSecret ?? getEnv("OAUTH_OURA_CLIENT_SECRET");
    if (string.IsNullOrEmpty(secret))
      throw new InvalidOperationException("Oura bond is missing OAUTH_OURA_CLIENT_SECRET (or clientSecret option).");
    return secret;
  }

  private JsonObject TokenAuthHeaders()
  {
    var basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{GetClientId()}:{GetClientSecret()}"));
    return new JsonObject
    {
      ["content-type"] = "application/x-www-form-urlencoded",
      ["accept"] = "application/json",
      ["authorization"] = "Basic " + basic
    };
  }

  private static InvalidOperationException SanitizeError(string scope, Exception error)
  {
    var parts = new List<string> { $"Oura {scope} failed" };
    if (error is HttpFailure httpError)
    {
      if (httpError.Response is { } resp) parts.Add($"status={resp.Status}");
      if (!string.IsNullOrEmpty(httpError.Code)) parts.Add($"code={httpError.Code}");
    }
    return new InvalidOperationException(string.Join(" ", parts));
  }

  private static bool IsUnauthorized(Exception error) => error is HttpFailure { Response.Status: 401 };

  private async Task<JsonObject> CallTokenEndpoint(List<(string Key, string Value)> parameters, string scope)
  {
    var headers = TokenAuthHeaders();
    var body = WearableHelpers.FormEncode(parameters);

    try
    {
      var response = await http.Post(tokenUrl, JsonValue.Create(body), new JsonObject
      {
        ["headers"] = headers,
        ["timeout"] = timeoutMs
      });
      var data = response.Data as JsonObject;
      var accessToken = WearableHelpers.GetStr(data, "access_token");
      var refreshToken = WearableHelpers.GetStr(data, "refresh_token");
      if (string.IsNullOrEmpty(accessToken) || string.IsNullOrEmpty(refreshToken))
        throw new InvalidOperationException($"Oura {scope} failed: malformed token response");
      return data!;
    }
    catch (InvalidOperationException ex) when (ex.Message.StartsWith($"Oura {scope} failed:", StringComparison.Ordinal))
    {
      throw;
    }
    catch (Exception ex)
    {
      throw SanitizeError(scope, ex);
    }
  }

  private async Task<JsonElement> RefreshAccessToken(JsonElement connection)
  {
    var tokenResponse = await CallTokenEndpoint(
    [
      ("grant_type", "refresh_token"),
      ("refresh_token", ChannelHelpers.GetString(connection, "refreshToken") ?? "")
    ], "token refresh");

    var refreshed = JsonNode.Parse(connection.GetRawText())!.AsObject();
    refreshed["accessToken"] = tokenResponse["access_token"]!.GetValue<string>();
    refreshed["refreshToken"] = tokenResponse["refresh_token"]!.GetValue<string>();
    if (WearableHelpers.GetNum(tokenResponse, "expires_in") is { } expiresIn)
      refreshed["expiresAt"] = now() + (long)(expiresIn * 1000);
    else
      refreshed.Remove("expiresAt");

    if (WearableHelpers.GetStr(tokenResponse, "scope") is { Length: > 0 } scopeStr)
    {
      var scopeArray = new JsonArray();
      foreach (var s in scopeStr.Split(' ', StringSplitOptions.RemoveEmptyEntries)) scopeArray.Add(s);
      refreshed["scopes"] = scopeArray;
    }

    var elem = ChannelHelpers.ToElement(refreshed);
    await options.CredentialsStore.Write(ProviderKey, elem);
    return elem;
  }

  private async Task<JsonElement> LoadConnection(string userId)
  {
    var connection = await options.CredentialsStore.Read(userId, ProviderKey);
    if (connection is not { ValueKind: JsonValueKind.Object } conn)
      throw new InvalidOperationException($"Oura connection not found for user '{userId}'");
    return conn;
  }

  private async Task<JsonObject> WithAuth(string scope, string userId, Func<string, Task<HttpResult>> call)
  {
    var connection = await LoadConnection(userId);
    var refreshed = false;

    if (ChannelHelpers.TryGetDouble(connection, "expiresAt", out var expiresAt) && expiresAt <= now())
    {
      connection = await RefreshAccessToken(connection);
      refreshed = true;
    }

    try
    {
      var response = await call(ChannelHelpers.GetString(connection, "accessToken") ?? "");
      return response.Data as JsonObject ?? new JsonObject();
    }
    catch (Exception error)
    {
      if (!IsUnauthorized(error) || refreshed)
      {
        var safe = SanitizeError(scope, error);
        logger?.Error($"Oura {scope} failed", safe);
        throw safe;
      }

      try
      {
        connection = await RefreshAccessToken(connection);
        var response = await call(ChannelHelpers.GetString(connection, "accessToken") ?? "");
        return response.Data as JsonObject ?? new JsonObject();
      }
      catch (Exception retryError)
      {
        if (retryError.Message.StartsWith("Oura bond is missing ", StringComparison.Ordinal))
        {
          logger?.Error($"Oura {scope} failed", retryError);
          throw;
        }
        var safe = SanitizeError(scope, retryError);
        logger?.Error($"Oura {scope} failed", safe);
        throw safe;
      }
    }
  }

  private JsonObject AuthedOptions(string accessToken) => new()
  {
    ["headers"] = new JsonObject
    {
      ["accept"] = "application/json",
      ["authorization"] = "Bearer " + accessToken
    },
    ["timeout"] = timeoutMs
  };

  public JsonElement StartAuthorize()
  {
    var state = WearableHelpers.Base64UrlEncode(randomBytes(16));
    var qs = WearableHelpers.FormEncode(
    [
      ("client_id", GetClientId()),
      ("response_type", "code"),
      ("redirect_uri", options.RedirectUri),
      ("scope", string.Join(" ", scopes)),
      ("state", state)
    ]);
    var url = authorizeUrl.Contains('?') ? $"{authorizeUrl}&{qs}" : $"{authorizeUrl}?{qs}";
    return ChannelHelpers.ToElement(new { url, state });
  }

  public async Task<JsonElement> Connect(string userId, string code)
  {
    var tokenResponse = await CallTokenEndpoint(
    [
      ("grant_type", "authorization_code"),
      ("code", code),
      ("redirect_uri", options.RedirectUri)
    ], "connect");

    var conn = new JsonObject
    {
      ["userId"] = userId,
      ["providerAccountId"] = "",
      ["accessToken"] = tokenResponse["access_token"]!.GetValue<string>(),
      ["refreshToken"] = tokenResponse["refresh_token"]!.GetValue<string>()
    };
    if (WearableHelpers.GetNum(tokenResponse, "expires_in") is { } expiresIn)
      conn["expiresAt"] = now() + (long)(expiresIn * 1000);
    if (WearableHelpers.GetStr(tokenResponse, "scope") is { Length: > 0 } scopeStr)
    {
      var scopeArray = new JsonArray();
      foreach (var s in scopeStr.Split(' ', StringSplitOptions.RemoveEmptyEntries)) scopeArray.Add(s);
      conn["scopes"] = scopeArray;
    }
    conn["connectedAt"] = now();

    var elem = ChannelHelpers.ToElement(conn);
    await options.CredentialsStore.Write(ProviderKey, elem);
    return elem;
  }

  public async Task<JsonElement> RefreshConnection(string userId)
  {
    var connection = await LoadConnection(userId);
    try
    {
      return await RefreshAccessToken(connection);
    }
    catch (Exception ex)
    {
      if (ex.Message.StartsWith("Oura ", StringComparison.Ordinal)) throw;
      throw SanitizeError("refresh", ex);
    }
  }

  public async Task Disconnect(string userId)
  {
    JsonElement? connection = null;
    try
    {
      connection = await options.CredentialsStore.Read(userId, ProviderKey);
    }
    catch (Exception error)
    {
      logger?.Error("Oura disconnect read failed", SanitizeError("disconnect", error));
    }

    if (connection is { ValueKind: JsonValueKind.Object } conn)
    {
      try
      {
        var headers = TokenAuthHeaders();
        var body = WearableHelpers.FormEncode([("access_token", ChannelHelpers.GetString(conn, "accessToken") ?? "")]);
        await http.Post(revokeUrl, JsonValue.Create(body), new JsonObject
        {
          ["headers"] = headers,
          ["timeout"] = timeoutMs
        });
      }
      catch (Exception error)
      {
        logger?.Error("Oura revoke failed", SanitizeError("disconnect", error));
      }
    }

    await options.CredentialsStore.Remove(userId, ProviderKey);
  }

  public async Task<JsonElement> GetDailyActivity(string userId, string date)
  {
    var enc = WireFormat.Encode(date);
    var data = await WithAuth(
      "getDailyActivity",
      userId,
      token => http.Get($"{apiBaseUrl}/usercollection/daily_activity?start_date={enc}&end_date={enc}", AuthedOptions(token)));

    var list = data["data"] as JsonArray ?? [];
    JsonObject? entry = null;
    foreach (var node in list)
    {
      if (node is JsonObject obj && WearableHelpers.GetStr(obj, "day") == date)
      {
        entry = obj;
        break;
      }
    }
    entry ??= list.FirstOrDefault() as JsonObject;
    return FromOuraActivity(date, entry);
  }

  public async Task<JsonElement[]> GetDailySleep(string userId, string date)
  {
    var enc = WireFormat.Encode(date);
    var data = await WithAuth(
      "getDailySleep",
      userId,
      token => http.Get($"{apiBaseUrl}/usercollection/sleep?start_date={enc}&end_date={enc}", AuthedOptions(token)));
    return FromOuraSleep(date, data);
  }

  public async Task<JsonElement> GetDailyHeartRate(string userId, string date)
  {
    var startDt = WireFormat.Encode($"{date}T00:00:00+00:00");
    var endDt = WireFormat.Encode($"{date}T23:59:59+00:00");
    var data = await WithAuth(
      "getDailyHeartRate",
      userId,
      token => http.Get($"{apiBaseUrl}/usercollection/heartrate?start_datetime={startDt}&end_datetime={endDt}", AuthedOptions(token)));
    return FromOuraHeartRate(date, data);
  }

  public Task<JsonElement[]> GetWeight(string userId, JsonElement range) =>
    Task.FromResult(Array.Empty<JsonElement>());
}
