using System.Text.Json;
using Molecule.Core;

namespace Molecule.Tests;

public class LocaleTests
{
  [Fact]
  public async Task EveryLocaleExportMatchesPublishedDictionary()
  {
    var packages = JsonSerializer.Deserialize<Dictionary<string, Dictionary<string, Dictionary<string, string>>>>(
        await Published.Run("locales.mjs"))!;
    var manifest = Path.Combine(AppContext.BaseDirectory, "../../../../parity.json");
    using var inventory = JsonDocument.Parse(await File.ReadAllTextAsync(manifest));
    var names = inventory.RootElement.GetProperty("packages").EnumerateObject()
        .Where(p => p.Value.GetProperty("group").GetString() == "locales").Select(p => p.Name);
    Assert.NotEmpty(packages);
    Assert.Equal(names.Order(), packages.Keys.Order());
    foreach (var (name, published) in packages)
    {
      var local = Locales.Load(name);
      Assert.Equal(published.Keys.Order(), local.Values.Select(d => d.Export).Order());
      foreach (var (language, dictionary) in local)
      {
        Assert.False(string.IsNullOrEmpty(language));
        var expected = published[dictionary.Export];
        Assert.Equal(expected.OrderBy(p => p.Key), dictionary.Messages.OrderBy(p => p.Key));
      }
    }
  }
}
