using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;

namespace Molecule.Utilities;

public sealed record ParsedFeedEnclosure(
  string Url,
  string? Type = null,
  double? Length = null,
  string? Title = null,
  double? DurationSeconds = null);

public sealed record NormalizedFeed(
  string Title,
  string Format,
  string? Description = null,
  string? Link = null,
  string? FeedUrl = null,
  string? Language = null,
  string? UpdatedAt = null,
  string? Author = null,
  string? Copyright = null,
  string? ImageUrl = null);

public sealed record NormalizedFeedItem(
  string Id,
  string Title,
  string? Link = null,
  string? Summary = null,
  string? Content = null,
  string? Author = null,
  string? PublishedAt = null,
  string? UpdatedAt = null,
  IReadOnlyList<string>? Categories = null,
  IReadOnlyList<ParsedFeedEnclosure>? Enclosures = null);

public sealed record ParsedFeed(NormalizedFeed Feed, IReadOnlyList<NormalizedFeedItem> Items);

public sealed record ParseFeedOptions(
  string? ContentType = null,
  string? Format = null,
  bool SanitizeHtml = true);

public sealed class FeedParseException(string message, string? format = null) : Exception(message)
{
  public string? Format { get; } = format;
}

public static partial class FeedRssParser
{
  [GeneratedRegex(@"<rss\b", RegexOptions.IgnoreCase)]
  private static partial Regex RssRootRegex();

  [GeneratedRegex(@"<feed\b", RegexOptions.IgnoreCase)]
  private static partial Regex AtomRootRegex();

  [GeneratedRegex(@"<(?:rdf:)?RDF\b", RegexOptions.IgnoreCase)]
  private static partial Regex RdfRootRegex();

  [GeneratedRegex(@"<script\b[^>]*>[\s\S]*?</script\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex ScriptBlockRegex();

  [GeneratedRegex(@"<script\b[^>]*>", RegexOptions.IgnoreCase)]
  private static partial Regex ScriptOpenRegex();

  [GeneratedRegex(@"</script\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex ScriptCloseRegex();

  [GeneratedRegex(@"<style\b[^>]*>[\s\S]*?</style\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex StyleBlockRegex();

  [GeneratedRegex(@"<style\b[^>]*>", RegexOptions.IgnoreCase)]
  private static partial Regex StyleOpenRegex();

  [GeneratedRegex(@"</style\s*>", RegexOptions.IgnoreCase)]
  private static partial Regex StyleCloseRegex();

  [GeneratedRegex(@"\son[a-z]+\s*=\s*(""[^""]*""|'[^']*'|[^\s>]+)", RegexOptions.IgnoreCase)]
  private static partial Regex EventHandlerRegex();

  [GeneratedRegex(@"(\s(?:href|src|xlink:href|action|formaction))\s*=\s*(""|')\s*javascript:[^""']*\2", RegexOptions.IgnoreCase)]
  private static partial Regex JsUrlRegex();

  [GeneratedRegex(@"^\d+$")]
  private static partial Regex DigitsOnlyRegex();

  public static string? SanitizeHtml(string? html)
  {
    if (html is null) return null;
    var outStr = ScriptBlockRegex().Replace(html, "");
    outStr = ScriptOpenRegex().Replace(outStr, "");
    outStr = ScriptCloseRegex().Replace(outStr, "");
    outStr = StyleBlockRegex().Replace(outStr, "");
    outStr = StyleOpenRegex().Replace(outStr, "");
    outStr = StyleCloseRegex().Replace(outStr, "");
    outStr = EventHandlerRegex().Replace(outStr, "");
    outStr = JsUrlRegex().Replace(outStr, "$1=$2#$2");
    return outStr;
  }

  public static string? DetectFeedFormat(string body, string? contentType = null)
  {
    var ctLower = (contentType ?? "").ToLowerInvariant();
    var trimmed = body.TrimStart();
    if (ctLower.Contains("json", StringComparison.Ordinal) || trimmed.StartsWith('{') || trimmed.StartsWith('['))
      return "json-feed";
    var head = trimmed.Length > 2048 ? trimmed[..2048] : trimmed;
    if (RssRootRegex().IsMatch(head)) return "rss-2.0";
    if (AtomRootRegex().IsMatch(head)) return "atom-1.0";
    if (RdfRootRegex().IsMatch(head)) return "rdf-1.0";
    return null;
  }

  public static string? ToIsoDate(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return null;
    if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
      return null;
    return dto.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  }

  public static double? ParseItunesDuration(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return null;
    var trimmed = value.Trim();
    if (DigitsOnlyRegex().IsMatch(trimmed))
      return double.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var s) ? s : null;
    var parts = trimmed.Split(':').Select(p => p.Trim()).ToArray();
    if (parts.Length is 2 or 3)
    {
      var nums = new double[parts.Length];
      for (var i = 0; i < parts.Length; i++)
      {
        if (!double.TryParse(parts[i], NumberStyles.Float, CultureInfo.InvariantCulture, out nums[i]) || !double.IsFinite(nums[i]))
          return null;
      }
      return parts.Length == 3
        ? nums[0] * 3600 + nums[1] * 60 + nums[2]
        : nums[0] * 60 + nums[1];
    }
    return null;
  }

  public static string SynthesizeItemId(string title, string? publishedAt)
  {
    var payload = $"{title}\u0001{publishedAt ?? ""}";
#pragma warning disable CA5350 // Deduplication key matching @molecule/api-feed-rss-parser synthesizeItemId
    var digest = SHA1.HashData(Encoding.UTF8.GetBytes(payload));
#pragma warning restore CA5350
    return Convert.ToHexStringLower(digest);
  }

  public static ParsedFeed ParseFeed(string body, ParseFeedOptions? options = null)
  {
    if (string.IsNullOrWhiteSpace(body))
      throw new FeedParseException("Feed body is empty");

    var sanitize = options?.SanitizeHtml ?? true;
    var format = options?.Format ?? DetectFeedFormat(body, options?.ContentType);
    if (string.IsNullOrEmpty(format))
      throw new FeedParseException("Unable to detect feed format — pass options.format to override");

    if (format == "json-feed")
      return ParseJsonFeed(body, sanitize);

    XDocument doc;
    try
    {
      doc = ParseXmlLenient(body);
    }
    catch (Exception ex)
    {
      throw new FeedParseException($"XML parse error: {ex.Message}", format);
    }

    return format switch
    {
      "rss-2.0" => ParseRss(doc, sanitize),
      "atom-1.0" => ParseAtom(doc, sanitize),
      "rdf-1.0" => ParseRdf(doc, sanitize),
      _ => throw new FeedParseException($"Unsupported feed format: {format}")
    };
  }

  private static XDocument ParseXmlLenient(string body)
  {
    var nt = new NameTable();
    var ns = new XmlNamespaceManager(nt);
    ns.AddNamespace("dc", "http://purl.org/dc/elements/1.1/");
    ns.AddNamespace("content", "http://purl.org/rss/1.0/modules/content/");
    ns.AddNamespace("atom", "http://www.w3.org/2005/Atom");
    ns.AddNamespace("atom10", "http://www.w3.org/2005/Atom");
    ns.AddNamespace("itunes", "http://www.itunes.com/dtds/podcast-1.0.dtd");
    ns.AddNamespace("rdf", "http://www.w3.org/1999/02/22-rdf-syntax-ns#");
    ns.AddNamespace("xhtml", "http://www.w3.org/1999/xhtml");
    ns.AddNamespace("media", "http://search.yahoo.com/mrss/");
    ns.AddNamespace("podcast", "https://podcastindex.org/namespace/1.0");
    var ctx = new XmlParserContext(nt, ns, null, XmlSpace.Default);
    var settings = new XmlReaderSettings
    {
      DtdProcessing = DtdProcessing.Prohibit,
      IgnoreComments = true,
      IgnoreProcessingInstructions = true,
      XmlResolver = null
    };
    using var reader = XmlReader.Create(new StringReader(body), settings, ctx);
    return XDocument.Load(reader);
  }

  private static string QualName(XElement el)
  {
    if (el.Name.Namespace == XNamespace.None) return el.Name.LocalName;
    var prefix = el.GetPrefixOfNamespace(el.Name.Namespace);
    return string.IsNullOrEmpty(prefix) ? el.Name.LocalName : $"{prefix}:{el.Name.LocalName}";
  }

  private static IEnumerable<XElement> Children(XElement? parent, string qname) =>
    parent is null ? [] : parent.Elements().Where(e => QualName(e) == qname);

  private static XElement? Child(XElement? parent, string qname) => Children(parent, qname).FirstOrDefault();

  private static string? TextOf(XElement? el)
  {
    if (el is null) return null;
    var text = string.Concat(el.Nodes().OfType<XText>().Select(t => t.Value)).Trim();
    return text.Length == 0 ? null : text;
  }

  private static string? FirstText(XElement? parent, string qname)
  {
    foreach (var child in Children(parent, qname))
    {
      var t = TextOf(child);
      if (t != null) return t;
    }
    return null;
  }

  private static string? AttrOf(XElement? el, string name)
  {
    if (el is null) return null;
    foreach (var attr in el.Attributes())
    {
      var attrName = attr.Name.Namespace == XNamespace.None
        ? attr.Name.LocalName
        : attr.Name.Namespace == XNamespace.Xml
          ? $"xml:{attr.Name.LocalName}"
          : el.GetPrefixOfNamespace(attr.Name.Namespace) is { Length: > 0 } p
            ? $"{p}:{attr.Name.LocalName}"
            : attr.Name.LocalName;
      if (attrName == name)
      {
        var trimmed = attr.Value.Trim();
        return trimmed.Length == 0 ? null : trimmed;
      }
    }
    return null;
  }

  private static ParsedFeed ParseRss(XDocument doc, bool sanitize)
  {
    var rss = doc.Root != null && QualName(doc.Root) == "rss" ? doc.Root : null;
    var channel = Child(rss, "channel");

    var imageUrl = TextOf(Child(Child(channel, "image"), "url"))
      ?? AttrOf(Child(channel, "itunes:image"), "href");

    var feed = new NormalizedFeed(
      Title: TextOf(Child(channel, "title")) ?? "",
      Format: "rss-2.0",
      Description: TextOf(Child(channel, "description")),
      Link: FirstText(channel, "link"),
      Language: TextOf(Child(channel, "language")),
      UpdatedAt: ToIsoDate(TextOf(Child(channel, "lastBuildDate"))) ?? ToIsoDate(TextOf(Child(channel, "pubDate"))),
      Author: TextOf(Child(channel, "managingEditor")) ?? TextOf(Child(channel, "itunes:author")),
      Copyright: TextOf(Child(channel, "copyright")),
      ImageUrl: imageUrl,
      FeedUrl: AttrOf(Child(channel, "atom:link") ?? Child(channel, "atom10:link"), "href"));

    List<NormalizedFeedItem> items = [];
    foreach (var raw in Children(channel, "item"))
    {
      var title = TextOf(Child(raw, "title")) ?? "";
      var link = FirstText(raw, "link");
      var guid = TextOf(Child(raw, "guid"));
      var publishedAt = ToIsoDate(TextOf(Child(raw, "pubDate")));
      var updatedAt = ToIsoDate(
        TextOf(Child(raw, "atom:updated")) ?? TextOf(Child(raw, "dc:date")) ?? TextOf(Child(raw, "updated")));

      var rawSummary = TextOf(Child(raw, "description"));
      var rawContent = TextOf(Child(raw, "content:encoded")) ?? TextOf(Child(raw, "content")) ?? TextOf(Child(raw, "xhtml:body"));
      var summary = sanitize ? SanitizeHtml(rawSummary) : rawSummary;
      var content = sanitize ? SanitizeHtml(rawContent) : rawContent;
      var author = TextOf(Child(raw, "author")) ?? TextOf(Child(raw, "dc:creator")) ?? TextOf(Child(raw, "itunes:author"));

      List<string> categories = [];
      foreach (var cat in Children(raw, "category"))
        if (TextOf(cat) is { } t) categories.Add(t);
      foreach (var cat in Children(raw, "itunes:category"))
        if (AttrOf(cat, "text") is { } t) categories.Add(t);

      List<ParsedFeedEnclosure> enclosures = [];
      var itunesDuration = ParseItunesDuration(TextOf(Child(raw, "itunes:duration")));
      foreach (var enc in Children(raw, "enclosure"))
      {
        var url = AttrOf(enc, "url");
        if (url is null) continue;
        var type = AttrOf(enc, "type");
        double? length = AttrOf(enc, "length") is { } lenStr && double.TryParse(lenStr, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n) && n >= 0 ? n : null;
        enclosures.Add(new ParsedFeedEnclosure(url, type, length, DurationSeconds: itunesDuration));
      }

      var id = guid ?? link ?? SynthesizeItemId(title, publishedAt);
      items.Add(new NormalizedFeedItem(
        Id: id,
        Title: title,
        Link: link,
        Summary: string.IsNullOrEmpty(summary) ? null : summary,
        Content: string.IsNullOrEmpty(content) ? null : content,
        Author: author,
        PublishedAt: publishedAt,
        UpdatedAt: updatedAt,
        Categories: categories.Count > 0 ? categories : null,
        Enclosures: enclosures.Count > 0 ? enclosures : null));
    }

    return new ParsedFeed(feed, items);
  }

  private static string? PickAtomLink(IEnumerable<XElement> links, string? rel)
  {
    foreach (var link in links)
    {
      var linkRel = AttrOf(link, "rel") ?? "alternate";
      var href = AttrOf(link, "href");
      if (href is null)
      {
        var text = TextOf(link);
        if (text != null && (rel is null or "alternate")) return text;
        continue;
      }
      if (rel is null && linkRel == "alternate") return href;
      if (rel != null && linkRel == rel) return href;
    }
    return null;
  }

  private static string? ExtractAtomAuthor(XElement? parent)
  {
    var author = Child(parent, "author");
    if (author is null) return null;
    return TextOf(Child(author, "name")) ?? TextOf(Child(author, "email")) ?? TextOf(author);
  }

  private static ParsedFeed ParseAtom(XDocument doc, bool sanitize)
  {
    var atom = doc.Root != null && QualName(doc.Root) == "feed" ? doc.Root : null;
    var links = Children(atom, "link").ToList();
    var alternateLink = PickAtomLink(links, "alternate") ?? PickAtomLink(links, null);
    var selfLink = PickAtomLink(links, "self");

    var feed = new NormalizedFeed(
      Title: TextOf(Child(atom, "title")) ?? "",
      Format: "atom-1.0",
      Description: TextOf(Child(atom, "subtitle")) ?? TextOf(Child(atom, "summary")),
      Link: alternateLink,
      FeedUrl: selfLink,
      Language: AttrOf(atom, "xml:lang") ?? TextOf(Child(atom, "language")),
      UpdatedAt: ToIsoDate(TextOf(Child(atom, "updated"))),
      Author: ExtractAtomAuthor(atom),
      Copyright: TextOf(Child(atom, "rights")),
      ImageUrl: TextOf(Child(atom, "logo")) ?? TextOf(Child(atom, "icon")));

    List<NormalizedFeedItem> items = [];
    foreach (var raw in Children(atom, "entry"))
    {
      var title = TextOf(Child(raw, "title")) ?? "";
      var entryLinks = Children(raw, "link").ToList();
      var link = PickAtomLink(entryLinks, "alternate") ?? PickAtomLink(entryLinks, null);
      var guid = TextOf(Child(raw, "id"));
      var publishedAt = ToIsoDate(TextOf(Child(raw, "published")) ?? TextOf(Child(raw, "issued")));
      var updatedAt = ToIsoDate(TextOf(Child(raw, "updated")) ?? TextOf(Child(raw, "modified")));

      var rawSummary = TextOf(Child(raw, "summary"));
      var rawContent = TextOf(Child(raw, "content"));
      var summary = sanitize ? SanitizeHtml(rawSummary) : rawSummary;
      var content = sanitize ? SanitizeHtml(rawContent) : rawContent;
      var author = ExtractAtomAuthor(raw);

      List<string> categories = [];
      foreach (var cat in Children(raw, "category"))
        if ((AttrOf(cat, "term") ?? AttrOf(cat, "label") ?? TextOf(cat)) is { } term) categories.Add(term);

      List<ParsedFeedEnclosure> enclosures = [];
      foreach (var l in entryLinks)
      {
        if (AttrOf(l, "rel") != "enclosure") continue;
        var url = AttrOf(l, "href");
        if (url is null) continue;
        var type = AttrOf(l, "type");
        double? length = AttrOf(l, "length") is { } lenStr && double.TryParse(lenStr, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n) && n >= 0 ? n : null;
        var encTitle = AttrOf(l, "title");
        enclosures.Add(new ParsedFeedEnclosure(url, type, length, encTitle));
      }

      var id = guid ?? link ?? SynthesizeItemId(title, publishedAt);
      items.Add(new NormalizedFeedItem(
        Id: id,
        Title: title,
        Link: link,
        Summary: string.IsNullOrEmpty(summary) ? null : summary,
        Content: string.IsNullOrEmpty(content) ? null : content,
        Author: author,
        PublishedAt: publishedAt,
        UpdatedAt: updatedAt,
        Categories: categories.Count > 0 ? categories : null,
        Enclosures: enclosures.Count > 0 ? enclosures : null));
    }

    return new ParsedFeed(feed, items);
  }

  private static ParsedFeed ParseRdf(XDocument doc, bool sanitize)
  {
    var rdf = doc.Root != null && (QualName(doc.Root) is "rdf:RDF" or "RDF") ? doc.Root : null;
    var channel = Child(rdf, "channel");

    var feed = new NormalizedFeed(
      Title: TextOf(Child(channel, "title")) ?? "",
      Format: "rdf-1.0",
      Description: TextOf(Child(channel, "description")),
      Link: FirstText(channel, "link"),
      Language: TextOf(Child(channel, "dc:language")) ?? TextOf(Child(channel, "language")),
      UpdatedAt: ToIsoDate(TextOf(Child(channel, "dc:date")) ?? TextOf(Child(channel, "lastBuildDate"))),
      Author: TextOf(Child(channel, "dc:creator")) ?? TextOf(Child(channel, "managingEditor")),
      Copyright: TextOf(Child(channel, "dc:rights")) ?? TextOf(Child(channel, "copyright")));

    List<NormalizedFeedItem> items = [];
    foreach (var raw in Children(rdf, "item"))
    {
      var title = TextOf(Child(raw, "title")) ?? "";
      var link = FirstText(raw, "link");
      var publishedAt = ToIsoDate(TextOf(Child(raw, "dc:date")) ?? TextOf(Child(raw, "pubDate")));
      var rawSummary = TextOf(Child(raw, "description"));
      var rawContent = TextOf(Child(raw, "content:encoded"));
      var summary = sanitize ? SanitizeHtml(rawSummary) : rawSummary;
      var content = sanitize ? SanitizeHtml(rawContent) : rawContent;
      var author = TextOf(Child(raw, "dc:creator"));

      List<string> categories = [];
      foreach (var cat in Children(raw, "dc:subject"))
        if (TextOf(cat) is { } t) categories.Add(t);
      foreach (var cat in Children(raw, "category"))
        if (TextOf(cat) is { } t) categories.Add(t);

      var id = link ?? SynthesizeItemId(title, publishedAt);
      items.Add(new NormalizedFeedItem(
        Id: id,
        Title: title,
        Link: link,
        Summary: string.IsNullOrEmpty(summary) ? null : summary,
        Content: string.IsNullOrEmpty(content) ? null : content,
        Author: author,
        PublishedAt: publishedAt,
        Categories: categories.Count > 0 ? categories : null));
    }

    return new ParsedFeed(feed, items);
  }

  private static string? JsonStr(JsonElement obj, string prop)
  {
    if (!obj.TryGetProperty(prop, out var el) || el.ValueKind != JsonValueKind.String) return null;
    var trimmed = el.GetString()?.Trim();
    return string.IsNullOrEmpty(trimmed) ? null : trimmed;
  }

  private static string? ExtractJsonAuthor(JsonElement? el)
  {
    if (el is null) return null;
    var v = el.Value;
    return v.ValueKind switch
    {
      JsonValueKind.Array => v.GetArrayLength() > 0 ? ExtractJsonAuthor(v[0]) : null,
      JsonValueKind.Object => JsonStr(v, "name") ?? JsonStr(v, "url"),
      JsonValueKind.String => string.IsNullOrWhiteSpace(v.GetString()) ? null : v.GetString()!.Trim(),
      _ => null
    };
  }

  private static ParsedFeed ParseJsonFeed(string body, bool sanitize)
  {
    JsonDocument doc;
    try
    {
      doc = JsonDocument.Parse(body);
    }
    catch (Exception ex)
    {
      throw new FeedParseException($"Invalid JSON Feed body: {ex.Message}", "json-feed");
    }

    using (doc)
    {
      if (doc.RootElement.ValueKind != JsonValueKind.Object)
        throw new FeedParseException("JSON Feed body is not an object", "json-feed");

      var obj = doc.RootElement;
      var authorEl = obj.TryGetProperty("author", out var a) ? a
        : obj.TryGetProperty("authors", out var aus) ? aus : (JsonElement?)null;

      var feed = new NormalizedFeed(
        Title: obj.TryGetProperty("title", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString()! : "",
        Format: "json-feed",
        Description: JsonStr(obj, "description"),
        Link: JsonStr(obj, "home_page_url"),
        FeedUrl: JsonStr(obj, "feed_url"),
        Language: JsonStr(obj, "language"),
        Author: ExtractJsonAuthor(authorEl),
        ImageUrl: JsonStr(obj, "icon") ?? JsonStr(obj, "favicon"));

      List<NormalizedFeedItem> items = [];
      if (obj.TryGetProperty("items", out var rawItems) && rawItems.ValueKind == JsonValueKind.Array)
      {
        foreach (var raw in rawItems.EnumerateArray())
        {
          if (raw.ValueKind != JsonValueKind.Object) continue;
          var title = JsonStr(raw, "title") ?? "";
          var link = JsonStr(raw, "url") ?? JsonStr(raw, "external_url");
          var guid = JsonStr(raw, "id");
          var publishedAt = ToIsoDate(JsonStr(raw, "date_published"));
          var updatedAt = ToIsoDate(JsonStr(raw, "date_modified"));

          var rawSummary = JsonStr(raw, "summary");
          var rawContent = JsonStr(raw, "content_html") ?? JsonStr(raw, "content_text");
          var summary = sanitize ? SanitizeHtml(rawSummary) : rawSummary;
          var content = sanitize ? SanitizeHtml(rawContent) : rawContent;

          var itemAuthorEl = raw.TryGetProperty("author", out var ia) ? ia
            : raw.TryGetProperty("authors", out var iaus) ? iaus : (JsonElement?)null;
          var author = ExtractJsonAuthor(itemAuthorEl);

          List<string> tags = [];
          if (raw.TryGetProperty("tags", out var rawTags) && rawTags.ValueKind == JsonValueKind.Array)
          {
            foreach (var tag in rawTags.EnumerateArray())
              if (tag.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(tag.GetString()))
                tags.Add(tag.GetString()!);
          }

          List<ParsedFeedEnclosure> enclosures = [];
          if (raw.TryGetProperty("attachments", out var rawAtts) && rawAtts.ValueKind == JsonValueKind.Array)
          {
            foreach (var att in rawAtts.EnumerateArray())
            {
              if (att.ValueKind != JsonValueKind.Object) continue;
              var url = JsonStr(att, "url");
              if (url is null) continue;
              var mime = JsonStr(att, "mime_type");
              double? sizeBytes = att.TryGetProperty("size_in_bytes", out var sb) && sb.ValueKind == JsonValueKind.Number && sb.TryGetDouble(out var n) && double.IsFinite(n) && n >= 0 ? n : null;
              var attTitle = JsonStr(att, "title");
              double? duration = att.TryGetProperty("duration_in_seconds", out var ds) && ds.ValueKind == JsonValueKind.Number && ds.TryGetDouble(out var d) && double.IsFinite(d) && d >= 0 ? d : null;
              enclosures.Add(new ParsedFeedEnclosure(url, mime, sizeBytes, attTitle, duration));
            }
          }

          var id = guid ?? link ?? SynthesizeItemId(title, publishedAt);
          items.Add(new NormalizedFeedItem(
            Id: id,
            Title: title,
            Link: link,
            Summary: string.IsNullOrEmpty(summary) ? null : summary,
            Content: string.IsNullOrEmpty(content) ? null : content,
            Author: author,
            PublishedAt: publishedAt,
            UpdatedAt: updatedAt,
            Categories: tags.Count > 0 ? tags : null,
            Enclosures: enclosures.Count > 0 ? enclosures : null));
        }
      }

      return new ParsedFeed(feed, items);
    }
  }
}
