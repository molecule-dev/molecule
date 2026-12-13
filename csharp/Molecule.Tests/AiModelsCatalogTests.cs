using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class AiModelsCatalogTests
{
  private sealed class DummyChat(string name) : IChatProvider
  {
    public string Name => name;
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken cancel = default)
    {
      await Task.CompletedTask;
      yield break;
    }
  }

  [Fact]
  public async Task PublishedAiModelCatalogAndPricing()
  {
    var expected = JsonNode.Parse(await Published.Run("ai-models.mjs"))!.AsObject();
    Assert.Equal(expected["count"]!.GetValue<int>(), AiModelsCatalog.Models.Count);
    Assert.Equal(
      expected["selectableIds"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(),
      AiModelsCatalog.ModelIds.ToArray());

    foreach (var (id, exp) in expected["resolved"]!.AsObject())
      Assert.Equal(exp?.GetValue<string>(), AiModelsCatalog.ResolveSelectableModelId(id));

    foreach (var (provider, expList) in expected["byProvider"]!.AsObject())
      Assert.Equal(
        expList!.AsArray().Select(n => n!.GetValue<string>()).ToArray(),
        AiModelsCatalog.GetModelsByProvider(provider).Select(m => m["id"]!.GetValue<string>()).ToArray());

    Assert.Equal(
      expected["availableOpenAiAnthropic"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(),
      AiModelsCatalog.GetAvailableModels(["openai", "anthropic"]).Select(m => m["id"]!.GetValue<string>()).ToArray());
    Assert.Null(AiModelsCatalog.GetModel("does-not-exist"));

    var scheduledModel = JsonNode.Parse("""
    {
      "id": "synthetic-scheduled",
      "provider": "openai",
      "label": "Synthetic",
      "description": "Test",
      "contextWindow": 128000,
      "maxOutputTokens": 16000,
      "inputPricePerMTok": 1,
      "outputPricePerMTok": 2,
      "cacheReadPricePerMTok": 0.1,
      "cacheWritePricePerMTok": 1.25,
      "regions": ["cn", "us"],
      "regionPricing": { "us": { "inputPricePerMTok": 3, "outputPricePerMTok": 6 } },
      "peakPricing": {
        "multiplier": 2,
        "windows": [{ "startMinuteUtc": 1380, "endMinuteUtc": 120, "daysOfWeekUtc": [5] }],
        "excludedDatesUtc": ["2026-07-10"]
      },
      "longContextPricing": {
        "aboveInputTokens": 200000,
        "inputPricePerMTok": 4,
        "outputPricePerMTok": 8,
        "cacheReadPricePerMTok": 0.4,
        "cacheWritePricePerMTok": 5
      },
      "scheduledPricing": {
        "effectiveFrom": "2026-07-01T00:00:00.000Z",
        "inputPricePerMTok": 1.5,
        "outputPricePerMTok": 3,
        "cacheReadPricePerMTok": 0.15,
        "cacheWritePricePerMTok": 1.8,
        "peakPricing": {
          "multiplier": 1.5,
          "windows": [{ "startMinuteUtc": 1380, "endMinuteUtc": 120, "daysOfWeekUtc": [5] }],
          "excludedDatesUtc": ["2026-07-10"]
        },
        "longContextPricing": {
          "aboveInputTokens": 100000,
          "inputPricePerMTok": 5,
          "outputPricePerMTok": 10,
          "cacheReadPricePerMTok": 0.5,
          "cacheWritePricePerMTok": 6
        }
      }
    }
    """)!.AsObject();

    var before = DateTimeOffset.Parse("2026-06-20T01:30:00.000Z");
    var sample = DateTimeOffset.Parse("2026-07-04T01:30:00.000Z");
    var excluded = DateTimeOffset.Parse("2026-07-11T00:30:00.000Z");
    var syn = expected["synthetic"]!.AsObject();

    static JsonNode? ToWeb(object? value) => JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);

    Assert.Equal(
      syn["regions"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(),
      new[]
      {
        AiModelsCatalog.EffectiveModelRegion(scheduledModel),
        AiModelsCatalog.EffectiveModelRegion(scheduledModel, "us"),
        AiModelsCatalog.EffectiveModelRegion(scheduledModel, "eu"),
        AiModelsCatalog.EffectiveModelRegion(null, "eu"),
        AiModelsCatalog.EffectiveModelRegion(new JsonObject { ["regions"] = new JsonArray() }, "eu"),
      });

    Assert.True(JsonNode.DeepEquals(syn["beforeBase"], ToWeb(AiModelsCatalog.EffectiveBaseRates(scheduledModel, before))));
    Assert.True(JsonNode.DeepEquals(syn["afterBase"], ToWeb(AiModelsCatalog.EffectiveBaseRates(scheduledModel, sample))));
    Assert.True(JsonNode.DeepEquals(syn["beforePeak"], AiModelsCatalog.EffectivePeakPricing(scheduledModel, before)));
    Assert.True(JsonNode.DeepEquals(syn["afterPeak"], AiModelsCatalog.EffectivePeakPricing(scheduledModel, sample)));
    Assert.True(JsonNode.DeepEquals(syn["beforeLong"], AiModelsCatalog.EffectiveLongContextPricing(scheduledModel, before)));
    Assert.True(JsonNode.DeepEquals(syn["afterLong"], AiModelsCatalog.EffectiveLongContextPricing(scheduledModel, sample)));
    Assert.True(JsonNode.DeepEquals(syn["beforeProjected"], AiModelsCatalog.WithEffectivePricing(scheduledModel, before)));
    Assert.True(JsonNode.DeepEquals(syn["afterProjected"], AiModelsCatalog.WithEffectivePricing(scheduledModel, sample)));

    Assert.Equal(
      syn["multipliers"]!.AsArray().Select(n => n!.GetValue<double>()).ToArray(),
      new[]
      {
        AiModelsCatalog.PriceMultiplierAt(null, sample),
        AiModelsCatalog.PriceMultiplierAt(scheduledModel, before, "cn"),
        AiModelsCatalog.PriceMultiplierAt(scheduledModel, sample, "cn"),
        AiModelsCatalog.PriceMultiplierAt(scheduledModel, sample, "us"),
        AiModelsCatalog.PriceMultiplierAt(scheduledModel, excluded, "cn"),
      });

    var actualRegionRates = new[]
    {
      AiModelsCatalog.ModelRegionRates(scheduledModel, "cn", before, 150000),
      AiModelsCatalog.ModelRegionRates(scheduledModel, "cn", before, 250000),
      AiModelsCatalog.ModelRegionRates(scheduledModel, "cn", sample, 150000),
      AiModelsCatalog.ModelRegionRates(scheduledModel, "us", sample, 250000),
    };
    Assert.True(JsonNode.DeepEquals(syn["regionRates"], ToWeb(actualRegionRates)));

    var handlers = expected["handlers"]!.AsObject();
    var bonds = new Bonds([]);
    bonds.Bond("ai", new DummyChat("openai"), "openai");
    var unauth = AiModelsCatalog.ListHandler(bonds, null);
    Assert.Equal(handlers["unauth"]!["status"]!.GetValue<int>(), unauth.StatusCode);
    Assert.True(JsonNode.DeepEquals(handlers["unauth"]!["body"], unauth.Body));

    var emptyBonds = new Bonds([]);
    var emptyRes = AiModelsCatalog.ListHandler(emptyBonds, "u1");
    Assert.Equal(handlers["emptyBonds"]!["status"]!.GetValue<int>(), emptyRes.StatusCode);
    Assert.True(JsonNode.DeepEquals(handlers["emptyBonds"]!["body"], emptyRes.Body));

    var openaiRes = AiModelsCatalog.ListHandler(bonds, "u1");
    Assert.Equal(handlers["openaiOnly"]!["status"]!.GetValue<int>(), openaiRes.StatusCode);
    Assert.True(JsonNode.DeepEquals(handlers["openaiOnly"]!["body"], openaiRes.Body));
  }
}
