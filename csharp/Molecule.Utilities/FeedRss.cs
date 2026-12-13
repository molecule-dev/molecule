using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public enum FeedOutputFormat
{
  Rss2,
  Atom1,
  JsonFeed
}

public sealed record FeedItemItunes(
  double? DurationSeconds = null,
  string? ImageUrl = null,
  string? Author = null,
  bool? Explicit = null,
  double? Episode = null,
  double? Season = null,
  string? Summary = null);

public sealed record FeedChannelItunesOwner(string Name, string Email);

public sealed record FeedChannelItunes(
  string? Author = null,
  FeedChannelItunesOwner? Owner = null,
  string? ImageUrl = null,
  bool? Explicit = null,
  IReadOnlyList<string>? Categories = null,
  string? Summary = null,
  string? Type = null);

public sealed record FeedItemEnclosure(
  string Url,
  string? Type = null,
  double? Length = null,
  string? Title = null,
  double? DurationSeconds = null);

public sealed record FeedAuthor(
  string Name,
  string? Email = null,
  string? Url = null,
  string? AvatarUrl = null);

public sealed record FeedItem(
  string Id,
  string Title,
  string? Link = null,
  string? Summary = null,
  string? Content = null,
  bool? ContentIsHtml = null,
  IReadOnlyList<FeedAuthor>? Authors = null,
  string? PublishedAt = null,
  string? UpdatedAt = null,
  IReadOnlyList<string>? Categories = null,
  IReadOnlyList<FeedItemEnclosure>? Enclosures = null,
  FeedItemItunes? Itunes = null);

public sealed record Feed(
  string Title,
  string Link,
  string Description,
  IReadOnlyList<FeedItem> Items,
  string? FeedUrl = null,
  string? Language = null,
  string? UpdatedAt = null,
  IReadOnlyList<FeedAuthor>? Authors = null,
  string? Copyright = null,
  string? ImageUrl = null,
  IReadOnlyList<string>? Categories = null,
  FeedChannelItunes? Itunes = null);

public sealed record SerializeRss2Options(string? XmlDeclaration = null, bool Pretty = true);

public sealed record SerializeAtom1Options(string? XmlDeclaration = null, bool Pretty = true);

public sealed record SerializeJsonFeedOptions(bool Pretty = false);

public sealed class FeedSerializeException(string message, string? format = null) : Exception(message)
{
  public string? Format { get; } = format;
}

public sealed record CreateFeedHandlerOptions(
  Func<Task<Feed>> LoadFeed,
  long CacheTtlMs = 60_000,
  IReadOnlyDictionary<string, FeedOutputFormat>? Extensions = null,
  Action<Exception>? OnError = null,
  TimeProvider? Clock = null);

public sealed record FeedRequest(string Extension, string? IfNoneMatch = null);

public sealed record FeedResponse(int Status, IReadOnlyDictionary<string, string> Headers, string Body);

public static partial class FeedRss
{
  private const string AtomNs = "http://www.w3.org/2005/Atom";
  private const string ContentNs = "http://purl.org/rss/1.0/modules/content/";
  private const string ItunesNs = "http://www.itunes.com/dtds/podcast-1.0.dtd";
  private const string JsonFeedVersion = "https://jsonfeed.org/version/1.1";
  private const string DefaultXmlDeclaration = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>";

  private static readonly HashSet<string> AllowedUrlSchemes = new(StringComparer.Ordinal)
  {
    "http", "https", "mailto", "ftp", "tel"
  };

  private static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    WriteIndented = false
  };

  private static readonly JsonSerializerOptions PrettyJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    WriteIndented = true,
    IndentSize = 2,
    NewLine = "\n"
  };

  public static readonly IReadOnlyDictionary<FeedOutputFormat, string> ContentTypes =
    new Dictionary<FeedOutputFormat, string>
    {
      [FeedOutputFormat.Rss2] = "application/rss+xml; charset=utf-8",
      [FeedOutputFormat.Atom1] = "application/atom+xml; charset=utf-8",
      [FeedOutputFormat.JsonFeed] = "application/feed+json; charset=utf-8"
    };

  [GeneratedRegex(@"^([a-zA-Z][a-zA-Z0-9+.-]*):")]
  private static partial Regex SchemeRegex();

  [GeneratedRegex(@"^https?://", RegexOptions.IgnoreCase)]
  private static partial Regex HttpUrlRegex();

  public static string FormatKey(FeedOutputFormat format) => format switch
  {
    FeedOutputFormat.Rss2 => "rss-2.0",
    FeedOutputFormat.Atom1 => "atom-1.0",
    FeedOutputFormat.JsonFeed => "json-feed",
    _ => throw new ArgumentOutOfRangeException(nameof(format), format, null)
  };

  public static string EscapeXml(string? value)
  {
    if (string.IsNullOrEmpty(value)) return "";
    var sb = new StringBuilder(value.Length);
    foreach (var ch in value)
    {
      if (ch < 0x20 && ch != 0x09 && ch != 0x0a && ch != 0x0d) continue;
      sb.Append(ch switch
      {
        '&' => "&amp;",
        '<' => "&lt;",
        '>' => "&gt;",
        '"' => "&quot;",
        '\'' => "&apos;",
        _ => ch.ToString()
      });
    }
    return sb.ToString();
  }

  public static string EscapeAttr(string? value) => EscapeXml(value);

  public static string WrapCdata(string? value)
  {
    if (string.IsNullOrEmpty(value)) return "<![CDATA[]]>";
    var cleaned = new StringBuilder(value.Length);
    foreach (var ch in value)
    {
      if (ch < 0x20 && ch != 0x09 && ch != 0x0a && ch != 0x0d) continue;
      cleaned.Append(ch);
    }
    var safe = cleaned.ToString().Replace("]]>", "]]]]><![CDATA[>", StringComparison.Ordinal);
    return $"<![CDATA[{safe}]]>";
  }

  public static string EscapeUrl(string? value)
  {
    if (value == null) return "";
    var s = value.Trim();
    if (s.Length == 0) return "";
    var match = SchemeRegex().Match(s);
    if (match.Success && !AllowedUrlSchemes.Contains(match.Groups[1].Value.ToLowerInvariant()))
      return "about:blank";
    return EscapeXml(s);
  }

  public static string? ToIso(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return null;
    if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
      return null;
    return dto.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  }

  public static string? ToIso(DateTimeOffset? value) =>
    value?.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  public static string? ToRfc822(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return null;
    if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
      return null;
    return FormatUtcRfc822(dto);
  }

  public static string FormatUtcRfc822(DateTimeOffset dto) =>
    dto.ToUniversalTime().ToString("ddd, dd MMM yyyy HH:mm:ss 'GMT'", CultureInfo.InvariantCulture);

  public static string? ToHhMmSs(double? seconds)
  {
    if (!seconds.HasValue || !double.IsFinite(seconds.Value) || seconds.Value < 0) return null;
    var total = (long)Math.Floor(seconds.Value);
    var h = total / 3600;
    var m = (total % 3600) / 60;
    var s = total % 60;
    return $"{h:D2}:{m:D2}:{s:D2}";
  }

  private static string Indent(string body, int pad)
  {
    if (body.Length == 0) return "";
    var prefix = new string(' ', pad);
    var lines = body.Split('\n');
    for (var i = 0; i < lines.Length; i++)
      if (lines[i].Length > 0) lines[i] = prefix + lines[i];
    return string.Join('\n', lines);
  }

  private static bool LooksLikeHttpUrl(string? value) =>
    !string.IsNullOrEmpty(value) && HttpUrlRegex().IsMatch(value.Trim());

  private static string FormatNumber(double value) =>
    value.ToString("G17", CultureInfo.InvariantCulture);

  private static void AssertFeedShape(Feed? feed, FeedOutputFormat format)
  {
    var key = FormatKey(format);
    if (feed is null) throw new FeedSerializeException("feed must be an object", key);
    if (string.IsNullOrEmpty(feed.Title)) throw new FeedSerializeException("feed.title is required", key);
    if (string.IsNullOrEmpty(feed.Link)) throw new FeedSerializeException("feed.link is required", key);
    if (format == FeedOutputFormat.Rss2 && string.IsNullOrEmpty(feed.Description))
      throw new FeedSerializeException("feed.description is required for RSS 2.0", key);
    if (feed.Items is null) throw new FeedSerializeException("feed.items must be an array", key);
    for (var i = 0; i < feed.Items.Count; i++)
    {
      var item = feed.Items[i];
      if (item is null) throw new FeedSerializeException($"feed.items[{i}] must be an object", key);
      if (string.IsNullOrEmpty(item.Id)) throw new FeedSerializeException($"feed.items[{i}].id is required", key);
      if (item.Title is null) throw new FeedSerializeException($"feed.items[{i}].title must be a string", key);
    }
  }

  private static string RenderRssItem(FeedItem item, bool podcastMode, bool pretty)
  {
    List<string> lines = [$"<title>{EscapeXml(item.Title)}</title>"];
    if (!string.IsNullOrEmpty(item.Link))
      lines.Add($"<link>{EscapeUrl(item.Link)}</link>");
    lines.Add($"<guid isPermaLink=\"{(LooksLikeHttpUrl(item.Id) ? "true" : "false")}\">{EscapeXml(item.Id)}</guid>");

    var pubDate = ToRfc822(item.PublishedAt);
    if (pubDate != null) lines.Add($"<pubDate>{EscapeXml(pubDate)}</pubDate>");

    if (item.Authors is { Count: > 0 })
    {
      var author = item.Authors[0];
      if (!string.IsNullOrEmpty(author.Email) && !string.IsNullOrEmpty(author.Name))
        lines.Add($"<author>{EscapeXml($"{author.Email} ({author.Name})")}</author>");
      else if (!string.IsNullOrEmpty(author.Email))
        lines.Add($"<author>{EscapeXml(author.Email)}</author>");
      else if (!string.IsNullOrEmpty(author.Name))
        lines.Add($"<dc:creator>{EscapeXml(author.Name)}</dc:creator>");
    }

    if (item.Categories != null)
      foreach (var cat in item.Categories)
        lines.Add($"<category>{EscapeXml(cat)}</category>");

    if (item.Summary != null)
      lines.Add($"<description>{WrapCdata(item.Summary)}</description>");

    if (item.Content != null)
      lines.Add($"<content:encoded>{WrapCdata(item.Content)}</content:encoded>");

    if (item.Enclosures != null)
    {
      foreach (var enc in item.Enclosures)
      {
        var url = EscapeAttr(enc.Url);
        var type = EscapeAttr(enc.Type ?? "application/octet-stream");
        var length = enc.Length.HasValue && double.IsFinite(enc.Length.Value) ? FormatNumber(enc.Length.Value) : "0";
        lines.Add($"<enclosure url=\"{url}\" length=\"{EscapeAttr(length)}\" type=\"{type}\"/>");
      }
    }

    if (podcastMode && item.Itunes != null)
    {
      var it = item.Itunes;
      if (!string.IsNullOrEmpty(it.Author)) lines.Add($"<itunes:author>{EscapeXml(it.Author)}</itunes:author>");
      var dur = ToHhMmSs(it.DurationSeconds);
      if (dur != null) lines.Add($"<itunes:duration>{EscapeXml(dur)}</itunes:duration>");
      if (it.Explicit.HasValue) lines.Add($"<itunes:explicit>{(it.Explicit.Value ? "true" : "false")}</itunes:explicit>");
      if (!string.IsNullOrEmpty(it.ImageUrl)) lines.Add($"<itunes:image href=\"{EscapeAttr(it.ImageUrl)}\"/>");
      if (it.Episode.HasValue && double.IsFinite(it.Episode.Value))
        lines.Add($"<itunes:episode>{EscapeXml(FormatNumber(it.Episode.Value))}</itunes:episode>");
      if (it.Season.HasValue && double.IsFinite(it.Season.Value))
        lines.Add($"<itunes:season>{EscapeXml(FormatNumber(it.Season.Value))}</itunes:season>");
      if (!string.IsNullOrEmpty(it.Summary))
        lines.Add($"<itunes:summary>{WrapCdata(it.Summary)}</itunes:summary>");
    }

    var inner = string.Join(pretty ? "\n" : "", lines);
    return pretty ? $"<item>\n{Indent(inner, 2)}\n</item>" : $"<item>{inner}</item>";
  }

  public static string SerializeRss2(Feed feed, SerializeRss2Options? options = null)
  {
    AssertFeedShape(feed, FeedOutputFormat.Rss2);
    var pretty = options?.Pretty ?? true;
    var xmlDecl = options?.XmlDeclaration ?? DefaultXmlDeclaration;
    var podcastMode = feed.Itunes != null;

    List<string> nsAttrs =
    [
      "version=\"2.0\"",
      "xmlns:dc=\"http://purl.org/dc/elements/1.1/\"",
      $"xmlns:content=\"{ContentNs}\"",
      $"xmlns:atom=\"{AtomNs}\""
    ];
    if (podcastMode) nsAttrs.Add($"xmlns:itunes=\"{ItunesNs}\"");

    List<string> channel =
    [
      $"<title>{EscapeXml(feed.Title)}</title>",
      $"<link>{EscapeUrl(feed.Link)}</link>",
      $"<description>{EscapeXml(feed.Description)}</description>"
    ];

    if (!string.IsNullOrEmpty(feed.Language)) channel.Add($"<language>{EscapeXml(feed.Language)}</language>");
    if (!string.IsNullOrEmpty(feed.Copyright)) channel.Add($"<copyright>{EscapeXml(feed.Copyright)}</copyright>");
    if (feed.Authors is { Count: > 0 })
    {
      var a = feed.Authors[0];
      if (!string.IsNullOrEmpty(a.Email) && !string.IsNullOrEmpty(a.Name))
        channel.Add($"<managingEditor>{EscapeXml($"{a.Email} ({a.Name})")}</managingEditor>");
      else if (!string.IsNullOrEmpty(a.Email))
        channel.Add($"<managingEditor>{EscapeXml(a.Email)}</managingEditor>");
    }

    var lastBuild = ToRfc822(feed.UpdatedAt);
    if (lastBuild != null) channel.Add($"<lastBuildDate>{EscapeXml(lastBuild)}</lastBuildDate>");

    if (!string.IsNullOrEmpty(feed.FeedUrl))
      channel.Add($"<atom:link href=\"{EscapeAttr(feed.FeedUrl)}\" rel=\"self\" type=\"application/rss+xml\"/>");

    if (!string.IsNullOrEmpty(feed.ImageUrl))
    {
      channel.Add(pretty
        ? $"<image>\n  <url>{EscapeUrl(feed.ImageUrl)}</url>\n  <title>{EscapeXml(feed.Title)}</title>\n  <link>{EscapeUrl(feed.Link)}</link>\n</image>"
        : $"<image><url>{EscapeUrl(feed.ImageUrl)}</url><title>{EscapeXml(feed.Title)}</title><link>{EscapeUrl(feed.Link)}</link></image>");
    }

    if (feed.Categories != null)
      foreach (var cat in feed.Categories)
        channel.Add($"<category>{EscapeXml(cat)}</category>");

    if (podcastMode && feed.Itunes != null)
    {
      var it = feed.Itunes;
      if (!string.IsNullOrEmpty(it.Author)) channel.Add($"<itunes:author>{EscapeXml(it.Author)}</itunes:author>");
      if (!string.IsNullOrEmpty(it.Summary)) channel.Add($"<itunes:summary>{WrapCdata(it.Summary)}</itunes:summary>");
      if (it.Explicit.HasValue) channel.Add($"<itunes:explicit>{(it.Explicit.Value ? "true" : "false")}</itunes:explicit>");
      if (!string.IsNullOrEmpty(it.ImageUrl)) channel.Add($"<itunes:image href=\"{EscapeAttr(it.ImageUrl)}\"/>");
      if (!string.IsNullOrEmpty(it.Type)) channel.Add($"<itunes:type>{EscapeXml(it.Type)}</itunes:type>");
      if (it.Owner != null)
      {
        channel.Add(pretty
          ? $"<itunes:owner>\n  <itunes:name>{EscapeXml(it.Owner.Name)}</itunes:name>\n  <itunes:email>{EscapeXml(it.Owner.Email)}</itunes:email>\n</itunes:owner>"
          : $"<itunes:owner><itunes:name>{EscapeXml(it.Owner.Name)}</itunes:name><itunes:email>{EscapeXml(it.Owner.Email)}</itunes:email></itunes:owner>");
      }
      if (it.Categories != null)
        foreach (var cat in it.Categories)
          channel.Add($"<itunes:category text=\"{EscapeAttr(cat)}\"/>");
    }

    foreach (var item in feed.Items)
      channel.Add(RenderRssItem(item, podcastMode, pretty));

    if (!pretty)
      return $"{xmlDecl}<rss {string.Join(' ', nsAttrs)}><channel>{string.Join("", channel)}</channel></rss>";

    return $"{xmlDecl}\n<rss {string.Join(' ', nsAttrs)}>\n  <channel>\n{Indent(string.Join('\n', channel), 4)}\n  </channel>\n</rss>";
  }

  private static string RenderAtomAuthor(FeedAuthor author, bool pretty)
  {
    var name = string.IsNullOrEmpty(author.Name) ? "Anonymous" : author.Name;
    List<string> parts = [$"<name>{EscapeXml(name)}</name>"];
    if (!string.IsNullOrEmpty(author.Email)) parts.Add($"<email>{EscapeXml(author.Email)}</email>");
    if (!string.IsNullOrEmpty(author.Url)) parts.Add($"<uri>{EscapeUrl(author.Url)}</uri>");
    return pretty
      ? $"<author>\n{Indent(string.Join('\n', parts), 2)}\n</author>"
      : $"<author>{string.Join("", parts)}</author>";
  }

  private static string RenderAtomEntry(FeedItem item, string feedUpdated, bool pretty)
  {
    List<string> lines =
    [
      $"<id>{EscapeXml(item.Id)}</id>",
      $"<title>{EscapeXml(item.Title)}</title>"
    ];
    if (!string.IsNullOrEmpty(item.Link))
      lines.Add($"<link rel=\"alternate\" href=\"{EscapeAttr(item.Link)}\"/>");

    var updated = ToIso(item.UpdatedAt) ?? ToIso(item.PublishedAt) ?? feedUpdated;
    lines.Add($"<updated>{EscapeXml(updated)}</updated>");

    var published = ToIso(item.PublishedAt);
    if (published != null) lines.Add($"<published>{EscapeXml(published)}</published>");

    if (item.Authors != null)
      foreach (var author in item.Authors)
        lines.Add(RenderAtomAuthor(author, pretty));

    if (item.Categories != null)
      foreach (var cat in item.Categories)
        lines.Add($"<category term=\"{EscapeAttr(cat)}\"/>");

    if (item.Summary != null)
      lines.Add($"<summary type=\"html\">{WrapCdata(item.Summary)}</summary>");

    if (item.Content != null)
    {
      if (item.ContentIsHtml != false)
        lines.Add($"<content type=\"html\">{WrapCdata(item.Content)}</content>");
      else
        lines.Add($"<content type=\"text\">{EscapeXml(item.Content)}</content>");
    }

    if (item.Enclosures != null)
    {
      foreach (var enc in item.Enclosures)
      {
        List<string> attrs =
        [
          "rel=\"enclosure\"",
          $"href=\"{EscapeAttr(enc.Url)}\"",
          $"type=\"{EscapeAttr(enc.Type ?? "application/octet-stream")}\""
        ];
        if (enc.Length.HasValue && double.IsFinite(enc.Length.Value))
          attrs.Add($"length=\"{EscapeAttr(FormatNumber(enc.Length.Value))}\"");
        if (!string.IsNullOrEmpty(enc.Title))
          attrs.Add($"title=\"{EscapeAttr(enc.Title)}\"");
        lines.Add($"<link {string.Join(' ', attrs)}/>");
      }
    }

    return pretty
      ? $"<entry>\n{Indent(string.Join('\n', lines), 2)}\n</entry>"
      : $"<entry>{string.Join("", lines)}</entry>";
  }

  public static string SerializeAtom1(Feed feed, SerializeAtom1Options? options = null, TimeProvider? clock = null)
  {
    AssertFeedShape(feed, FeedOutputFormat.Atom1);
    var pretty = options?.Pretty ?? true;
    var xmlDecl = options?.XmlDeclaration ?? DefaultXmlDeclaration;
    var feedUpdated = ToIso(feed.UpdatedAt) ?? ToIso((clock ?? TimeProvider.System).GetUtcNow())!;

    List<string> root =
    [
      $"<id>{EscapeXml(feed.FeedUrl ?? feed.Link)}</id>",
      $"<title>{EscapeXml(feed.Title)}</title>"
    ];
    if (!string.IsNullOrEmpty(feed.Description))
      root.Add($"<subtitle>{EscapeXml(feed.Description)}</subtitle>");
    root.Add($"<updated>{EscapeXml(feedUpdated)}</updated>");
    root.Add($"<link rel=\"alternate\" href=\"{EscapeAttr(feed.Link)}\"/>");
    if (!string.IsNullOrEmpty(feed.FeedUrl))
      root.Add($"<link rel=\"self\" href=\"{EscapeAttr(feed.FeedUrl)}\" type=\"application/atom+xml\"/>");
    if (!string.IsNullOrEmpty(feed.ImageUrl))
    {
      root.Add($"<logo>{EscapeUrl(feed.ImageUrl)}</logo>");
      root.Add($"<icon>{EscapeUrl(feed.ImageUrl)}</icon>");
    }
    if (!string.IsNullOrEmpty(feed.Copyright))
      root.Add($"<rights>{EscapeXml(feed.Copyright)}</rights>");
    if (feed.Authors != null)
      foreach (var author in feed.Authors)
        root.Add(RenderAtomAuthor(author, pretty));

    foreach (var item in feed.Items)
      root.Add(RenderAtomEntry(item, feedUpdated, pretty));

    var langAttr = !string.IsNullOrEmpty(feed.Language) ? $" xml:lang=\"{EscapeAttr(feed.Language)}\"" : "";
    return pretty
      ? $"{xmlDecl}\n<feed xmlns=\"{AtomNs}\"{langAttr}>\n{Indent(string.Join('\n', root), 2)}\n</feed>"
      : $"{xmlDecl}<feed xmlns=\"{AtomNs}\"{langAttr}>{string.Join("", root)}</feed>";
  }

  private static JsonObject JsonAuthor(FeedAuthor author)
  {
    var obj = new JsonObject();
    if (!string.IsNullOrEmpty(author.Name)) obj["name"] = author.Name;
    if (!string.IsNullOrEmpty(author.Url)) obj["url"] = author.Url;
    if (!string.IsNullOrEmpty(author.AvatarUrl)) obj["avatar"] = author.AvatarUrl;
    return obj;
  }

  public static string SerializeJsonFeed(Feed feed, SerializeJsonFeedOptions? options = null)
  {
    AssertFeedShape(feed, FeedOutputFormat.JsonFeed);
    var outObj = new JsonObject
    {
      ["version"] = JsonFeedVersion,
      ["title"] = feed.Title,
      ["home_page_url"] = feed.Link
    };
    if (!string.IsNullOrEmpty(feed.FeedUrl)) outObj["feed_url"] = feed.FeedUrl;
    if (!string.IsNullOrEmpty(feed.Description)) outObj["description"] = feed.Description;
    if (!string.IsNullOrEmpty(feed.Language)) outObj["language"] = feed.Language;
    if (!string.IsNullOrEmpty(feed.ImageUrl))
    {
      outObj["icon"] = feed.ImageUrl;
      outObj["favicon"] = feed.ImageUrl;
    }
    if (feed.Authors is { Count: > 0 })
      outObj["authors"] = new JsonArray(feed.Authors.Select(JsonAuthor).ToArray<JsonNode?>());

    var itemsArr = new JsonArray();
    foreach (var item in feed.Items)
    {
      var obj = new JsonObject
      {
        ["id"] = item.Id,
        ["title"] = item.Title
      };
      if (!string.IsNullOrEmpty(item.Link))
      {
        obj["url"] = item.Link;
        obj["external_url"] = item.Link;
      }
      if (item.Summary != null) obj["summary"] = item.Summary;
      if (item.Content != null)
      {
        if (item.ContentIsHtml != false) obj["content_html"] = item.Content;
        else obj["content_text"] = item.Content;
      }
      var datePublished = ToIso(item.PublishedAt);
      if (datePublished != null) obj["date_published"] = datePublished;
      var dateModified = ToIso(item.UpdatedAt);
      if (dateModified != null) obj["date_modified"] = dateModified;

      if (item.Authors is { Count: > 0 })
        obj["authors"] = new JsonArray(item.Authors.Select(JsonAuthor).ToArray<JsonNode?>());
      if (item.Categories is { Count: > 0 })
        obj["tags"] = new JsonArray(item.Categories.Select(c => JsonValue.Create(c)).ToArray<JsonNode?>());
      if (item.Enclosures is { Count: > 0 })
      {
        var atts = new JsonArray();
        foreach (var enc in item.Enclosures)
        {
          var att = new JsonObject
          {
            ["url"] = enc.Url,
            ["mime_type"] = enc.Type ?? "application/octet-stream"
          };
          if (enc.Length.HasValue && double.IsFinite(enc.Length.Value))
            att["size_in_bytes"] = enc.Length.Value == Math.Truncate(enc.Length.Value) ? (long)enc.Length.Value : enc.Length.Value;
          if (enc.DurationSeconds.HasValue && double.IsFinite(enc.DurationSeconds.Value))
            att["duration_in_seconds"] = enc.DurationSeconds.Value == Math.Truncate(enc.DurationSeconds.Value) ? (long)enc.DurationSeconds.Value : enc.DurationSeconds.Value;
          if (!string.IsNullOrEmpty(enc.Title)) att["title"] = enc.Title;
          atts.Add(att);
        }
        obj["attachments"] = atts;
      }
      itemsArr.Add(obj);
    }
    outObj["items"] = itemsArr;
    return outObj.ToJsonString(options?.Pretty == true ? PrettyJson : CompactJson);
  }

  public static string SerializeFeed(Feed feed, FeedOutputFormat format, TimeProvider? clock = null) => format switch
  {
    FeedOutputFormat.Rss2 => SerializeRss2(feed),
    FeedOutputFormat.Atom1 => SerializeAtom1(feed, clock: clock),
    FeedOutputFormat.JsonFeed => SerializeJsonFeed(feed),
    _ => throw new ArgumentOutOfRangeException(nameof(format), format, null)
  };

  private static string ToBase36(uint value)
  {
    const string digits = "0123456789abcdefghijklmnopqrstuvwxyz";
    if (value == 0) return "0";
    Span<char> buffer = stackalloc char[8];
    var i = buffer.Length;
    while (value > 0)
    {
      buffer[--i] = digits[(int)(value % 36)];
      value /= 36;
    }
    return new string(buffer[i..]);
  }

  public static string ComputeEtagHash(string body)
  {
    var h = 5381;
    foreach (var ch in body)
      h = unchecked((int)(h * 33L) ^ ch);
    return ToBase36(unchecked((uint)h));
  }

  private sealed record CacheEntry(string Body, string ContentType, long GeneratedAt, string Etag);

  public static Func<FeedRequest, Task<FeedResponse>> CreateFeedHandler(CreateFeedHandlerOptions options)
  {
    var ttl = options.CacheTtlMs;
    var clock = options.Clock ?? TimeProvider.System;
    var extMap = new Dictionary<string, FeedOutputFormat>(StringComparer.Ordinal)
    {
      ["rss"] = FeedOutputFormat.Rss2,
      ["atom"] = FeedOutputFormat.Atom1,
      ["json"] = FeedOutputFormat.JsonFeed
    };
    if (options.Extensions != null)
      foreach (var pair in options.Extensions)
        extMap[pair.Key] = pair.Value;

    var cache = new Dictionary<FeedOutputFormat, CacheEntry>();
    var gate = new object();

    return async req =>
    {
      var ext = (req.Extension ?? "").ToLowerInvariant();
      if (!extMap.TryGetValue(ext, out var format))
        return new FeedResponse(404, new Dictionary<string, string>(), "");

      var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
      CacheEntry? entry;
      lock (gate) cache.TryGetValue(format, out entry);

      if (entry is null || (ttl > 0 && now - entry.GeneratedAt > ttl) || ttl == 0)
      {
        try
        {
          var feed = await options.LoadFeed();
          var body = SerializeFeed(feed, format, clock);
          entry = new CacheEntry(body, ContentTypes[format], now, $"\"{ComputeEtagHash(body)}\"");
          lock (gate)
          {
            if (ttl > 0) cache[format] = entry;
            else cache.Remove(format);
          }
        }
        catch (Exception ex)
        {
          options.OnError?.Invoke(ex);
          return new FeedResponse(503, new Dictionary<string, string>(), "");
        }
      }

      if (!string.IsNullOrEmpty(req.IfNoneMatch) && req.IfNoneMatch == entry.Etag)
      {
        return new FeedResponse(304, new Dictionary<string, string> { ["ETag"] = entry.Etag }, "");
      }

      return new FeedResponse(200, new Dictionary<string, string>
      {
        ["Content-Type"] = entry.ContentType,
        ["ETag"] = entry.Etag,
        ["Cache-Control"] = ttl > 0 ? $"public, max-age={ttl / 1000}" : "no-store"
      }, entry.Body);
    };
  }
}
