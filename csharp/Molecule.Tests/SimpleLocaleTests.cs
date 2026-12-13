using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Tests;

public class SimpleLocaleTests
{
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

  [Fact]
  public async Task PublishedCardinalsAndNestedTranslations()
  {
    var languages = Locales.Load("@molecule/api-locales-user").Keys.Select(k => k == "zhTW" ? "zh-TW" : k).Append("pt-PT").Distinct().Order().ToArray();
    var data = JsonNode.Parse(await Published.Run("simple.mjs", JsonSerializer.Serialize(languages)))!;
    var counts = data["counts"]!.Deserialize<double[]>()!;
    var p = new LocaleTranslator();
    var forms = new JsonObject { ["greeting"] = "Hi {{name}}" };
    foreach (var form in new[] { "zero", "one", "two", "few", "many", "other" }) forms["item_" + form] = form + " {{count}}";
    p.AddTranslations("en", forms);
    Assert.Equal(languages.Length, data["checks"]!.AsArray().Count);
    foreach (var row in data["checks"]!.AsArray())
    {
      var locale = row!["locale"]!.ToString();
      p.AddLocale(new(locale, locale, Direction: locale == "ar" ? "rtl" : "ltr"));
      p.AddTranslations(locale, forms);
      p.AddTranslations(locale, new JsonObject { ["nested"] = new JsonObject { ["a"] = "A" } }, "group");
      p.AddTranslations(locale, new JsonObject { ["nested"] = new JsonObject { ["b"] = "B" } }, "group");
      p.SetLocale(locale);
      Assert.Equal(row["direction"]!.ToString(), p.GetDirection());
      for (int i = 0; i < counts.Length; i++)
      {
        var result = CardinalRules.Select(locale, counts[i]);
        Assert.True(result == row["plural"]![i]!.ToString(), $"{locale} {counts[i]} expected {row["plural"]![i]} got {result}");
        Assert.Equal(row["texts"]![i]!.ToString(), p.Translate("item", counts[i]));
      }
      foreach (var key in row["keys"]!.AsArray())
      {
        var name = key![0]!.ToString();
        Assert.Equal(key[1]!.GetValue<bool>(), p.Exists(name));
        Assert.Equal(key[2]!.ToString(), p.T(name, new Dictionary<string, string> { { "name", "M" } }, "default {{name}}"));
      }
    }
    p.AddTranslations("en", new JsonObject { ["fallback"] = "Only English" });
    p.SetLocale("de");
    Assert.Equal(data["fallback"]![0]!.GetValue<bool>(), p.Exists("fallback"));
    Assert.Equal(data["fallback"]![1]!.ToString(), p.T("fallback"));

    var init = new LocaleTranslator("fr",
    [
      new("fr", "French", Translations: new JsonObject
      {
        ["hi"] = "Bonjour {{name}}",
        ["both"] = "base",
        ["both_one"] = "un {{count}}",
        ["both_other"] = "plusieurs {{count}}",
        ["onlyOther_other"] = "autre {{count}}",
      })
    ]);
    var initLocalesBefore = JsonSerializer.SerializeToNode(init.GetLocales(), Options);
    init.AddLocale(new("de", "German", Translations: new JsonObject { ["hi"] = "Hallo {{name}}" }));
    init.AddTranslations("en", new JsonObject { ["enPlural_one"] = "one en {{count}}", ["enPlural_other"] = "many en {{count}}" });
    init.AddTranslations("fr", new JsonObject { ["clean"] = "ok" });
    var badLocaleError = Assert.Throws<InvalidOperationException>(() => init.SetLocale("xx-UNKNOWN")).Message;
    var sampleDate = DateTimeOffset.Parse("2026-04-25T10:37:42.000Z");
    var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    var extras = new
    {
      initLocale = init.GetLocale(),
      initLocalesBefore,
      initLocalesAfter = init.GetLocales(),
      frHi = init.T("hi", new Dictionary<string, string> { { "name", "Ada" } }),
      deHi = init.T("hi", new Dictionary<string, string> { { "name", "Ada" } }, locale: "de"),
      pluralWinsOverBase = new[] { init.T("both", new TranslateOptions(Count: 1)), init.T("both", new TranslateOptions(Count: 3)) },
      pluralOtherFallback = init.T("onlyOther", new TranslateOptions(Count: 1)),
      pluralEnglishFallback = new[] { init.T("enPlural", new TranslateOptions(Count: 1)), init.T("enPlural", new TranslateOptions(Count: 4)) },
      pluralDefaultInterpolation = init.T("absent", new Dictionary<string, object?> { { "name", "Ada" } }, new TranslateOptions(DefaultValue: "{{name}} has {{count}}", Count: 5)),
      pluralOverrideCount = init.T("both", new Dictionary<string, object?> { { "count", 99 } }, new TranslateOptions(Count: 1)),
      emptyDefault = init.T("absent", defaultValue: ""),
      richValues = init.T("absent", new Dictionary<string, object?> { { "n", 7 }, { "b", false }, { "d", sampleDate } }, "{{n}}-{{b}}-{{d}}"),
      cleanAdded = init.T("clean"),
      badLocaleError,
      formats = new[] { "en", "fr", "de", "ar", "ja" }.Select(loc =>
      {
        init.AddLocale(new(loc, loc));
        init.SetLocale(loc);
        return new
        {
          locale = loc,
          num = init.FormatNumber(1234.56),
          cur = init.FormatNumber(99.5, new(Style: "currency", Currency: "USD")),
          pct = init.FormatNumber(0.5, new(Style: "percent")),
          nan = init.FormatNumber(double.NaN),
          date = init.FormatDate(sampleDate, new(DateStyle: "medium")),
          dateTime = init.FormatDate(sampleDate, new(DateStyle: "short", TimeStyle: "short")),
          dateRel = init.FormatDate(DateTimeOffset.FromUnixTimeMilliseconds(nowMs - 2L * 3_600_000), new(Relative: true)),
          dateInvalid = init.FormatDate("nope"),
          relAuto = init.FormatRelativeTime(nowMs - 2L * 3_600_000),
          relUnit = init.FormatRelativeTime(nowMs + 86_400_000L, new("day")),
          relInvalid = init.FormatRelativeTime(double.NaN),
          listConj = init.FormatList(["A", "B", "C"], new("conjunction")),
          listDisj = init.FormatList(["A", "B", "C"], new("disjunction")),
          listUnit = init.FormatList(["A", "B", "C"], new("unit")),
        };
      }).ToArray(),
    };
    var observedExtras = JsonSerializer.SerializeToNode(extras, Options);
    Assert.True(JsonNode.DeepEquals(data["extras"], observedExtras), $"expected {data["extras"]}, got {observedExtras}");
  }
}
