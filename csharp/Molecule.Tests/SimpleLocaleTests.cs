using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SimpleLocaleTests
{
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
  }
}
