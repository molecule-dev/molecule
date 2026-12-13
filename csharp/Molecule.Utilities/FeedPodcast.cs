using System.Globalization;
using System.Text;

namespace Molecule.Utilities;

public sealed record PodcastCategory(string Text, string? SubText = null);

public sealed record PodcastOwner(string Name, string Email);

public sealed record PodcastTranscript(string Url, string Type, string? Language = null, string? Rel = null);

public sealed record PodcastEnclosure(string Url, double Length, string Type);

public sealed record PodcastEpisode(
  string Guid,
  string Title,
  PodcastEnclosure Enclosure,
  string? Link = null,
  string? Description = null,
  string? ContentEncoded = null,
  string? Author = null,
  string? ImageUrl = null,
  string? PublishedAt = null,
  double? DurationSeconds = null,
  int? EpisodeNumber = null,
  int? SeasonNumber = null,
  string? EpisodeType = null,
  bool? Explicit = null,
  IReadOnlyList<PodcastTranscript>? Transcripts = null);

public sealed record Podcast(
  string Title,
  string Link,
  string Description,
  IReadOnlyList<PodcastEpisode> Episodes,
  string? Language = null,
  string? Copyright = null,
  string? Author = null,
  string? ImageUrl = null,
  IReadOnlyList<PodcastCategory>? Categories = null,
  bool? Explicit = null,
  string? Type = null,
  PodcastOwner? Owner = null,
  string? FeedUrl = null,
  string? LastBuildDate = null);

public sealed record SerializePodcastRssOptions(bool IncludePodcastNamespace = true, DateTimeOffset? BuildDate = null);

public sealed record PodcastFeedRequest(string Id);

public sealed record PodcastFeedResponse(int Status, IReadOnlyDictionary<string, string> Headers, string Body);

public sealed record CreatePodcastFeedHandlerOptions(
  Func<string, Task<Podcast?>> Load,
  SerializePodcastRssOptions? SerializerOptions = null);

public static class FeedPodcast
{
  private const string ItunesNs = "http://www.itunes.com/dtds/podcast-1.0.dtd";
  private const string PodcastNs = "https://podcastindex.org/namespace/1.0";
  private const string AtomNs = "http://www.w3.org/2005/Atom";
  private const string ContentNs = "http://purl.org/rss/1.0/modules/content/";

  public static string EscapeXml(string? value)
  {
    if (value == null) return "";
    var sb = new StringBuilder(value.Length);
    foreach (var ch in value)
    {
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

  public static string WrapCdata(string? value)
  {
    if (value == null) return "<![CDATA[]]>";
    var safe = value.Replace("]]>", "]]]]><![CDATA[>", StringComparison.Ordinal);
    return $"<![CDATA[{safe}]]>";
  }

  public static string FormatItunesDuration(double seconds)
  {
    if (!double.IsFinite(seconds) || seconds < 0)
      throw new ArgumentOutOfRangeException(nameof(seconds), $"formatItunesDuration: seconds must be a non-negative finite number, got {seconds}");
    var total = (long)Math.Floor(seconds);
    var hours = total / 3600;
    var minutes = (total % 3600) / 60;
    var secs = total % 60;
    return hours > 0 ? $"{hours:D2}:{minutes:D2}:{secs:D2}" : $"{minutes:D2}:{secs:D2}";
  }

  public static string FormatRfc822(DateTimeOffset input) =>
    input.ToUniversalTime().ToString("ddd, dd MMM yyyy HH:mm:ss 'GMT'", CultureInfo.InvariantCulture);

  public static string FormatRfc822(string input)
  {
    if (string.IsNullOrWhiteSpace(input) || !DateTimeOffset.TryParse(input, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
      throw new ArgumentOutOfRangeException(nameof(input), $"formatRfc822: invalid date input \"{input}\"");
    return FormatRfc822(dto);
  }

  public static string SerializePodcastRss(Podcast podcast, SerializePodcastRssOptions? options = null, TimeProvider? clock = null)
  {
    var includePodcastNs = options?.IncludePodcastNamespace ?? true;
    var buildDate = options?.BuildDate is { } explicitDate
      ? FormatRfc822(explicitDate)
      : !string.IsNullOrEmpty(podcast.LastBuildDate)
        ? FormatRfc822(podcast.LastBuildDate)
        : FormatRfc822((clock ?? TimeProvider.System).GetUtcNow());

    List<string> namespaces =
    [
      $"xmlns:itunes=\"{ItunesNs}\"",
      $"xmlns:atom=\"{AtomNs}\"",
      $"xmlns:content=\"{ContentNs}\""
    ];
    if (includePodcastNs) namespaces.Add($"xmlns:podcast=\"{PodcastNs}\"");

    List<string> channelLines =
    [
      $"<title>{EscapeXml(podcast.Title)}</title>",
      $"<link>{EscapeXml(podcast.Link)}</link>",
      $"<description>{WrapCdata(podcast.Description)}</description>",
      $"<language>{EscapeXml(podcast.Language ?? "en")}</language>",
      $"<lastBuildDate>{EscapeXml(buildDate)}</lastBuildDate>",
      "<generator>@molecule/api-feed-podcast</generator>"
    ];

    if (!string.IsNullOrEmpty(podcast.Copyright))
      channelLines.Add($"<copyright>{EscapeXml(podcast.Copyright)}</copyright>");

    if (!string.IsNullOrEmpty(podcast.FeedUrl))
      channelLines.Add($"<atom:link href=\"{EscapeXml(podcast.FeedUrl)}\" rel=\"self\" type=\"application/rss+xml\"/>");

    if (!string.IsNullOrEmpty(podcast.Author))
      channelLines.Add($"<itunes:author>{EscapeXml(podcast.Author)}</itunes:author>");

    channelLines.Add($"<itunes:summary>{WrapCdata(podcast.Description)}</itunes:summary>");

    if (!string.IsNullOrEmpty(podcast.ImageUrl))
    {
      channelLines.Add($"<itunes:image href=\"{EscapeXml(podcast.ImageUrl)}\"/>");
      channelLines.Add("<image>");
      channelLines.Add($"<url>{EscapeXml(podcast.ImageUrl)}</url>");
      channelLines.Add($"<title>{EscapeXml(podcast.Title)}</title>");
      channelLines.Add($"<link>{EscapeXml(podcast.Link)}</link>");
      channelLines.Add("</image>");
    }

    if (podcast.Categories != null)
    {
      foreach (var category in podcast.Categories)
      {
        if (!string.IsNullOrEmpty(category.SubText))
        {
          channelLines.Add($"<itunes:category text=\"{EscapeXml(category.Text)}\">");
          channelLines.Add($"<itunes:category text=\"{EscapeXml(category.SubText)}\"/>");
          channelLines.Add("</itunes:category>");
        }
        else
        {
          channelLines.Add($"<itunes:category text=\"{EscapeXml(category.Text)}\"/>");
        }
      }
    }

    channelLines.Add($"<itunes:explicit>{(podcast.Explicit == true ? "true" : "false")}</itunes:explicit>");

    if (!string.IsNullOrEmpty(podcast.Type))
      channelLines.Add($"<itunes:type>{EscapeXml(podcast.Type)}</itunes:type>");

    if (podcast.Owner != null)
    {
      channelLines.Add("<itunes:owner>");
      channelLines.Add($"<itunes:name>{EscapeXml(podcast.Owner.Name)}</itunes:name>");
      channelLines.Add($"<itunes:email>{EscapeXml(podcast.Owner.Email)}</itunes:email>");
      channelLines.Add("</itunes:owner>");
    }

    foreach (var episode in podcast.Episodes)
      channelLines.AddRange(RenderEpisode(episode, includePodcastNs));

    List<string> xmlLines =
    [
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
      $"<rss version=\"2.0\" {string.Join(' ', namespaces)}>",
      "<channel>"
    ];
    xmlLines.AddRange(channelLines);
    xmlLines.Add("</channel>");
    xmlLines.Add("</rss>");
    return string.Join('\n', xmlLines);
  }

  private static IEnumerable<string> RenderEpisode(PodcastEpisode episode, bool includePodcastNs)
  {
    List<string> lines =
    [
      "<item>",
      $"<title>{EscapeXml(episode.Title)}</title>",
      $"<guid isPermaLink=\"false\">{EscapeXml(episode.Guid)}</guid>"
    ];

    if (!string.IsNullOrEmpty(episode.Link))
      lines.Add($"<link>{EscapeXml(episode.Link)}</link>");

    if (!string.IsNullOrEmpty(episode.PublishedAt))
      lines.Add($"<pubDate>{EscapeXml(FormatRfc822(episode.PublishedAt))}</pubDate>");

    if (!string.IsNullOrEmpty(episode.Author))
      lines.Add($"<itunes:author>{EscapeXml(episode.Author)}</itunes:author>");

    if (episode.Description != null)
    {
      lines.Add($"<description>{WrapCdata(episode.Description)}</description>");
      lines.Add($"<itunes:summary>{WrapCdata(episode.Description)}</itunes:summary>");
    }

    if (episode.ContentEncoded != null)
      lines.Add($"<content:encoded>{WrapCdata(episode.ContentEncoded)}</content:encoded>");

    if (!string.IsNullOrEmpty(episode.ImageUrl))
      lines.Add($"<itunes:image href=\"{EscapeXml(episode.ImageUrl)}\"/>");

    if (episode.DurationSeconds.HasValue)
      lines.Add($"<itunes:duration>{EscapeXml(FormatItunesDuration(episode.DurationSeconds.Value))}</itunes:duration>");

    if (episode.EpisodeNumber.HasValue)
      lines.Add($"<itunes:episode>{episode.EpisodeNumber.Value}</itunes:episode>");

    if (episode.SeasonNumber.HasValue)
      lines.Add($"<itunes:season>{episode.SeasonNumber.Value}</itunes:season>");

    lines.Add($"<itunes:episodeType>{EscapeXml(episode.EpisodeType ?? "full")}</itunes:episodeType>");

    if (episode.Explicit.HasValue)
      lines.Add($"<itunes:explicit>{(episode.Explicit.Value ? "true" : "false")}</itunes:explicit>");

    var length = Math.Max(0, (long)Math.Floor(episode.Enclosure.Length));
    lines.Add($"<enclosure url=\"{EscapeXml(episode.Enclosure.Url)}\" length=\"{length}\" type=\"{EscapeXml(episode.Enclosure.Type)}\"/>");

    if (includePodcastNs && episode.Transcripts != null)
      foreach (var transcript in episode.Transcripts)
        lines.Add(RenderTranscript(transcript));

    lines.Add("</item>");
    return lines;
  }

  private static string RenderTranscript(PodcastTranscript transcript)
  {
    List<string> attrs =
    [
      $"url=\"{EscapeXml(transcript.Url)}\"",
      $"type=\"{EscapeXml(transcript.Type)}\""
    ];
    if (!string.IsNullOrEmpty(transcript.Language))
      attrs.Add($"language=\"{EscapeXml(transcript.Language)}\"");
    if (!string.IsNullOrEmpty(transcript.Rel))
      attrs.Add($"rel=\"{EscapeXml(transcript.Rel)}\"");
    return $"<podcast:transcript {string.Join(' ', attrs)}/>";
  }

  public static Func<PodcastFeedRequest, Task<PodcastFeedResponse>> CreatePodcastFeedHandler(
    CreatePodcastFeedHandlerOptions options,
    TimeProvider? clock = null)
  {
    return async req =>
    {
      var podcast = await options.Load(req.Id);
      if (podcast is null)
      {
        return new PodcastFeedResponse(
          404,
          new Dictionary<string, string> { ["Content-Type"] = "text/plain; charset=utf-8" },
          "Podcast not found");
      }
      var xml = SerializePodcastRss(podcast, options.SerializerOptions, clock);
      return new PodcastFeedResponse(
        200,
        new Dictionary<string, string> { ["Content-Type"] = "application/rss+xml; charset=utf-8" },
        xml);
    };
  }
}
