using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class XmlSitemap(bool pretty = false, string? xslUrl = null) : ISitemapProvider
{
  const string Declaration = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>";
  const string Namespace = "xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\"";
  readonly string nl = pretty ? "\n" : "";
  string Pad(int level) => pretty ? new string(' ', level * 2) : "";
  readonly List<JsonNode> urls = [];
  public static string EscapeXml(string text) => text.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("\"", "&quot;").Replace("'", "&apos;");
  static string Attributes(IReadOnlyDictionary<string, string> attrs) => string.Join(" ", attrs.Select(p => $"{p.Key}=\"{EscapeXml(p.Value)}\""));
  public static string XmlElement(string tag, string? content, IReadOnlyDictionary<string, string>? attributes = null) => string.IsNullOrEmpty(content) ? "" : $"<{tag}{(attributes == null ? "" : " " + Attributes(attributes))}>{EscapeXml(content)}</{tag}>";
  public static string XmlSelfClosing(string tag, IReadOnlyDictionary<string, string> attributes) => $"<{tag} {Attributes(attributes)}/>";
  public static string ToISODate(DateTimeOffset date) => date.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  public static string ToISODate(string date) => date;
  public static string ToRFC822(DateTimeOffset date) => date.UtcDateTime.ToString("R", CultureInfo.InvariantCulture);
  public static string ToRFC822(string date) => DateTimeOffset.TryParse(date, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var stamp) ? ToRFC822(stamp) : "Invalid Date";
  public static string JoinLines(IEnumerable<string> lines, string indent, int level)
  {
    var prefix = string.Concat(Enumerable.Repeat(indent, level));
    return string.Join("\n", lines.Where(line => line != "").Select(line => prefix + line));
  }
  string Lines(IEnumerable<string> lines, int level) => JoinLines(lines, Pad(1), level);
  string Group(string tag, IEnumerable<string> lines, int level, bool nested = false) => $"{(nested ? "" : Pad(level))}<{tag}>{nl}{Lines(lines, level + 1)}{nl}{Pad(level)}</{tag}>";
  static string Field(JsonNode row, string key, string? tag = null) => XmlElement(tag ?? key, row[key]?.ToString());
  static IEnumerable<JsonNode> Items(JsonNode row, string key) => (row[key] as JsonArray ?? []).OfType<JsonNode>();
  public void AddUrl(JsonElement url) { lock (urls) urls.Add(url.Deserialize<JsonNode>()!); }
  string Entry(JsonNode url)
  {
    List<string> lines = [Field(url, "loc"), Field(url, "lastmod"), Field(url, "changefreq"), Field(url, "priority")];
    foreach (var alternate in Items(url, "alternates")) lines.Add(XmlSelfClosing("xhtml:link", new Dictionary<string, string> { { "rel", "alternate" }, { "hreflang", alternate["hreflang"]!.ToString() }, { "href", alternate["href"]!.ToString() } }));
    foreach (var image in Items(url, "images")) lines.Add(Group("image:image", [Field(image, "loc", "image:loc"), Field(image, "caption", "image:caption"), Field(image, "title", "image:title")], 3, true));
    return Group("url", lines, 1);
  }
  public Task<string> Generate()
  {
    lock (urls)
    {
      var xsl = string.IsNullOrEmpty(xslUrl) ? "" : $"{nl}<?xml-stylesheet type=\"text/xsl\" href=\"{EscapeXml(xslUrl)}\"?>";
      var ns = Namespace;
      if (urls.Any(row => Items(row, "alternates").Any())) ns += " xmlns:xhtml=\"http://www.w3.org/1999/xhtml\"";
      if (urls.Any(row => Items(row, "images").Any())) ns += " xmlns:image=\"http://www.google.com/schemas/sitemap-image/1.1\"";
      var entries = string.Join(nl, urls.Select(Entry));
      urls.Clear();
      return Task.FromResult($"{Declaration}{xsl}{nl}<urlset {ns}>{nl}{entries}{nl}</urlset>");
    }
  }
  public Task<string> GenerateIndex(string[] sitemaps)
  {
    var entries = string.Join(nl, sitemaps.Select(loc => Group("sitemap", [XmlElement("loc", loc)], 1)));
    return Task.FromResult($"{Declaration}{nl}<sitemapindex {Namespace}>{nl}{entries}{nl}</sitemapindex>");
  }
  public Task<string> Rss(JsonElement feed)
  {
    var root = feed.Deserialize<JsonNode>()!;
    var channel = Lines([Field(root, "title"), Field(root, "description"), Field(root, "link"), Field(root, "language")], 2);
    string Item(JsonNode row)
    {
      List<string> lines = [Field(row, "title"), Field(row, "description"), Field(row, "link")];
      if (row["pubDate"]?.ToString() is { Length: > 0 } date) lines.Add(XmlElement("pubDate", ToRFC822(date)));
      lines.Add(XmlElement("guid", (row["guid"] ?? row["link"])?.ToString()));
      lines.Add(Field(row, "author"));
      lines.AddRange(Items(row, "categories").Select(cat => XmlElement("category", cat.ToString())));
      return Group("item", lines, 2);
    }
    var items = string.Join(nl, Items(root, "items").Select(Item));
    if (items != "") channel += nl + items;
    return Task.FromResult($"{Declaration}{nl}<rss version=\"2.0\">{nl}{Pad(1)}<channel>{nl}{channel}{nl}{Pad(1)}</channel>{nl}</rss>");
  }
  public Task<string> Atom(JsonElement feed)
  {
    var root = feed.Deserialize<JsonNode>()!;
    string Author(JsonNode row, int level) => row["author"] is { } person ? Group("author", [Field(person, "name"), Field(person, "email"), Field(person, "uri")], level, true) : "";
    static string Link(JsonNode row) => XmlSelfClosing("link", new Dictionary<string, string> { { "href", row["link"]!.ToString() } });
    string EntryNode(JsonNode entry)
    {
      List<string> fields = [Field(entry, "title"), Link(entry), XmlElement("id", (entry["id"] ?? entry["link"])?.ToString()), Field(entry, "updated"), Field(entry, "summary"), XmlElement("content", entry["content"]?.ToString(), new Dictionary<string, string> { { "type", "html" } }), Author(entry, 3)];
      fields.AddRange(Items(entry, "categories").Select(cat => XmlSelfClosing("category", new Dictionary<string, string> { { "term", cat.ToString() } })));
      return Group("entry", fields, 1);
    }
    var lines = Lines([Field(root, "title"), Field(root, "subtitle"), Link(root), Field(root, "id"), Field(root, "updated"), Author(root, 1)], 1);
    var entries = string.Join(nl, Items(root, "entries").Select(EntryNode));
    if (entries != "") lines += nl + entries;
    return Task.FromResult($"{Declaration}{nl}<feed xmlns=\"http://www.w3.org/2005/Atom\">{nl}{lines}{nl}</feed>");
  }
}
