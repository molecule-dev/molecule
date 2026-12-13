using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record ModelTokenRates(
  double InputPricePerMTok,
  double OutputPricePerMTok,
  double CacheReadPricePerMTok,
  double CacheWritePricePerMTok);

public static class AiModelsCatalog
{
  private static readonly Lazy<IReadOnlyList<JsonObject>> CachedModels = new(() =>
  {
    using var stream = typeof(AiModelsCatalog).Assembly.GetManifestResourceStream("Molecule.ai-models.json")!;
    var arr = JsonNode.Parse(stream)!.AsArray();
    return arr.Select(n => n!.AsObject()).ToArray();
  });

  private static readonly Lazy<HashSet<string>> CachedSelectableIds = new(() =>
    Models.Where(IsSelectableModel).Select(m => m["id"]!.GetValue<string>()).ToHashSet(StringComparer.Ordinal));

  public static IReadOnlyList<JsonObject> Models => CachedModels.Value;
  public static IReadOnlySet<string> ModelIds => CachedSelectableIds.Value;

  public static bool IsSelectableModel(JsonObject model)
  {
    var disabled = model["disabled"]?.GetValueKind() == JsonValueKind.True;
    var supersededBy = model["supersededBy"]?.GetValueKind() == JsonValueKind.String
      && !string.IsNullOrEmpty(model["supersededBy"]!.GetValue<string>());
    return !disabled && !supersededBy;
  }

  public static JsonObject? GetModel(string id) =>
    Models.FirstOrDefault(m => string.Equals(m["id"]?.GetValue<string>(), id, StringComparison.Ordinal));

  public static string? ResolveSelectableModelId(string id)
  {
    var model = GetModel(id);
    for (var hops = 0; model is not null && !IsSelectableModel(model) && hops <= Models.Count; hops++)
    {
      var next = model["supersededBy"]?.GetValueKind() == JsonValueKind.String ? model["supersededBy"]!.GetValue<string>() : null;
      if (string.IsNullOrEmpty(next)) return null;
      model = GetModel(next);
    }
    return model is not null && IsSelectableModel(model) ? model["id"]!.GetValue<string>() : null;
  }

  public static IReadOnlyList<JsonObject> GetModelsByProvider(string provider) =>
    Models.Where(m => string.Equals(m["provider"]?.GetValue<string>(), provider, StringComparison.Ordinal)).ToArray();

  public static IReadOnlyList<JsonObject> GetAvailableModels(IEnumerable<string> availableProviders)
  {
    var set = availableProviders is HashSet<string> existing ? existing : availableProviders.ToHashSet(StringComparer.Ordinal);
    return Models.Where(m => m["provider"]?.GetValue<string>() is { } p && set.Contains(p) && IsSelectableModel(m)).ToArray();
  }

  private static bool ScheduledPricingApplies(JsonObject modelDef, DateTimeOffset at)
  {
    if (modelDef["scheduledPricing"] is not JsonObject scheduled) return false;
    var raw = scheduled["effectiveFrom"]?.GetValueKind() == JsonValueKind.String ? scheduled["effectiveFrom"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(raw)) return false;
    if (!DateTimeOffset.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var effectiveFrom))
      return false;
    return at >= effectiveFrom;
  }

  private static double Num(JsonObject obj, string key) => obj[key]!.GetValue<double>();

  public static ModelTokenRates EffectiveBaseRates(JsonObject modelDef, DateTimeOffset? at = null)
  {
    var instant = at ?? DateTimeOffset.UtcNow;
    if (modelDef["scheduledPricing"] is JsonObject scheduled && ScheduledPricingApplies(modelDef, instant))
    {
      return new(
        Num(scheduled, "inputPricePerMTok"),
        Num(scheduled, "outputPricePerMTok"),
        Num(scheduled, "cacheReadPricePerMTok"),
        Num(scheduled, "cacheWritePricePerMTok"));
    }
    return new(
      Num(modelDef, "inputPricePerMTok"),
      Num(modelDef, "outputPricePerMTok"),
      Num(modelDef, "cacheReadPricePerMTok"),
      Num(modelDef, "cacheWritePricePerMTok"));
  }

  public static JsonObject? EffectivePeakPricing(JsonObject modelDef, DateTimeOffset? at = null)
  {
    var instant = at ?? DateTimeOffset.UtcNow;
    if (modelDef["scheduledPricing"] is JsonObject scheduled
      && scheduled["peakPricing"] is JsonObject stagedPeak
      && ScheduledPricingApplies(modelDef, instant))
    {
      return stagedPeak;
    }
    return modelDef["peakPricing"] as JsonObject;
  }

  public static JsonObject? EffectiveLongContextPricing(JsonObject modelDef, DateTimeOffset? at = null)
  {
    var instant = at ?? DateTimeOffset.UtcNow;
    if (modelDef["scheduledPricing"] is JsonObject scheduled
      && scheduled["longContextPricing"] is JsonObject stagedBand
      && ScheduledPricingApplies(modelDef, instant))
    {
      return stagedBand;
    }
    return modelDef["longContextPricing"] as JsonObject;
  }

  public static JsonObject WithEffectivePricing(JsonObject modelDef, DateTimeOffset? at = null)
  {
    var instant = at ?? DateTimeOffset.UtcNow;
    if (modelDef["scheduledPricing"] is null) return modelDef.DeepClone().AsObject();
    var copy = modelDef.DeepClone().AsObject();
    copy.Remove("scheduledPricing");
    var rates = EffectiveBaseRates(modelDef, instant);
    copy["inputPricePerMTok"] = rates.InputPricePerMTok;
    copy["outputPricePerMTok"] = rates.OutputPricePerMTok;
    copy["cacheReadPricePerMTok"] = rates.CacheReadPricePerMTok;
    copy["cacheWritePricePerMTok"] = rates.CacheWritePricePerMTok;
    if (EffectivePeakPricing(modelDef, instant) is { } peak) copy["peakPricing"] = peak.DeepClone();
    if (EffectiveLongContextPricing(modelDef, instant) is { } band) copy["longContextPricing"] = band.DeepClone();
    return copy;
  }

  public static string EffectiveModelRegion(JsonObject? modelDef, string? requested = null)
  {
    var regions = modelDef?["regions"] is JsonArray arr
      ? arr.Select(n => n?.GetValue<string>()).OfType<string>().ToArray()
      : ["us"];
    if (!string.IsNullOrEmpty(requested) && regions.Contains(requested, StringComparer.Ordinal))
      return requested;
    return regions.Length > 0 ? regions[0] : "us";
  }

  public static double PriceMultiplierAt(JsonObject? modelDef, DateTimeOffset at, string? region = null)
  {
    if (modelDef is null) return 1;
    var effRegion = EffectiveModelRegion(modelDef, region);
    if ((modelDef["regionPricing"] as JsonObject)?[effRegion] is JsonObject) return 1;
    var peak = EffectivePeakPricing(modelDef, at);
    if (peak?["windows"] is not JsonArray windows || windows.Count == 0) return 1;
    var utc = at.ToUniversalTime();
    var minute = utc.Hour * 60 + utc.Minute;
    foreach (var item in windows)
    {
      if (item is not JsonObject w) continue;
      var start = w["startMinuteUtc"]!.GetValue<int>();
      var end = w["endMinuteUtc"]!.GetValue<int>();
      var wraps = start > end;
      var inWindow = wraps ? (minute >= start || minute < end) : (minute >= start && minute < end);
      if (!inWindow) continue;
      var startedYesterday = wraps && minute < end;
      if (w["daysOfWeekUtc"] is JsonArray days && days.Count > 0)
      {
        var utcDay = (int)utc.DayOfWeek;
        var day = startedYesterday ? (utcDay + 6) % 7 : utcDay;
        if (!days.Any(d => d!.GetValue<int>() == day)) continue;
      }
      if (peak["excludedDatesUtc"] is JsonArray excluded && excluded.Count > 0)
      {
        var started = startedYesterday ? utc.AddDays(-1) : utc;
        var ymd = started.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        if (excluded.Any(d => string.Equals(d?.GetValue<string>(), ymd, StringComparison.Ordinal))) continue;
      }
      return peak["multiplier"]!.GetValue<double>();
    }
    return 1;
  }

  public static ModelTokenRates ModelRegionRates(JsonObject modelDef, string? requested = null, DateTimeOffset? at = null, double? promptTokens = null)
  {
    var instant = at ?? DateTimeOffset.UtcNow;
    var region = EffectiveModelRegion(modelDef, requested);
    if ((modelDef["regionPricing"] as JsonObject)?[region] is not JsonObject ov)
    {
      var longBand = EffectiveLongContextPricing(modelDef, instant);
      if (longBand is not null && promptTokens is { } tokens && tokens > Num(longBand, "aboveInputTokens"))
      {
        return new(
          Num(longBand, "inputPricePerMTok"),
          Num(longBand, "outputPricePerMTok"),
          Num(longBand, "cacheReadPricePerMTok"),
          Num(longBand, "cacheWritePricePerMTok"));
      }
      return EffectiveBaseRates(modelDef, instant);
    }
    var input = Num(ov, "inputPricePerMTok");
    var output = Num(ov, "outputPricePerMTok");
    var cacheRead = ov["cacheReadPricePerMTok"]?.GetValueKind() == JsonValueKind.Number ? Num(ov, "cacheReadPricePerMTok") : input;
    var cacheWrite = ov["cacheWritePricePerMTok"]?.GetValueKind() == JsonValueKind.Number ? Num(ov, "cacheWritePricePerMTok") : input;
    return new(input, output, cacheRead, cacheWrite);
  }

  public static ResourceResult ListHandler(Bonds bonds, string? userId, DateTimeOffset? at = null)
  {
    if (string.IsNullOrEmpty(userId))
    {
      var translator = bonds.Get<ITranslator>("i18n");
      var msg = translator?.T("resource.error.unauthorized", defaultValue: "Unauthorized.") ?? "Unauthorized.";
      return new(401, new JsonObject { ["error"] = msg, ["errorKey"] = "resource.error.unauthorized" });
    }
    var bondedProviders = bonds.GetAll<IChatProvider>("ai").Keys.ToHashSet(StringComparer.Ordinal);
    var instant = at ?? DateTimeOffset.UtcNow;
    var list = new JsonArray();
    foreach (var m in Models)
    {
      if (m["provider"]?.GetValue<string>() is { } p && bondedProviders.Contains(p) && IsSelectableModel(m))
        list.Add(WithEffectivePricing(m, instant));
    }
    return new(200, new JsonObject { ["models"] = list });
  }
}
