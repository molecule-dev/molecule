using Molecule.Core;
using System.Text.Json;
using System.Xml.Linq;
namespace Molecule.Tests;

public class SitemapTests
{
  [Fact]
  public async Task PublishedXmlFeeds()
  {
    var rows = JsonDocument.Parse(await Published.Run("sitemap.mjs")).RootElement;
    Assert.Equal(16, rows.GetArrayLength());
    foreach (var row in rows.EnumerateArray())
    {
      var config = row.GetProperty("config");
      var xml = new XmlSitemap(config.GetProperty("pretty").GetBoolean(), config.TryGetProperty("xslUrl", out var url) ? url.GetString() : null);
      foreach (var entry in row.GetProperty("urls").EnumerateArray()) xml.AddUrl(entry);
      void Check(string name, string result)
      {
        Assert.Equal(row.GetProperty(name).GetString(), result);
        Assert.NotNull(XDocument.Parse(result).Root);
      }
      Check("index", await xml.GenerateIndex(row.GetProperty("maps").Deserialize<string[]>()!));
      Check("sitemap", await xml.Generate());
      Check("empty", await xml.Generate());
      Check("rss", await xml.Rss(row.GetProperty("rssFeed")));
      Check("atom", await xml.Atom(row.GetProperty("atomFeed")));
    }
  }
}
