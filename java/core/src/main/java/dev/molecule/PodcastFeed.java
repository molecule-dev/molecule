package dev.molecule;

import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.function.Function;

public final class PodcastFeed {
  public record Category(String text, String subText) {}

  public record Owner(String name, String email) {}

  public record Transcript(String url, String type, String language, String rel) {}

  public record Enclosure(String url, double length, String type) {}

  public record Episode(
      String guid,
      String title,
      String link,
      String description,
      String contentEncoded,
      String author,
      String imageUrl,
      String publishedAt,
      Double durationSeconds,
      Double episodeNumber,
      Double seasonNumber,
      String episodeType,
      Boolean explicit,
      Enclosure enclosure,
      List<Transcript> transcripts) {}

  public record Podcast(
      String title,
      String link,
      String description,
      String language,
      String copyright,
      String author,
      String imageUrl,
      List<Category> categories,
      Boolean explicit,
      String type,
      Owner owner,
      String feedUrl,
      String lastBuildDate,
      List<Episode> episodes) {}

  public record Options(Boolean includePodcastNamespace, Instant buildDate) {}

  public record Response(int status, Map<String, String> headers, String body) {}

  private final Clock clock;

  public PodcastFeed() {
    this(Clock.systemUTC());
  }

  public PodcastFeed(Clock clock) {
    this.clock = clock;
  }

  public Function<String, Response> createPodcastFeedHandler(
      Function<String, Podcast> load, Options options) {
    return id -> {
      var podcast = load.apply(id);
      return podcast == null
          ? new Response(
              404, Map.of("Content-Type", "text/plain; charset=utf-8"), "Podcast not found")
          : new Response(
              200,
              Map.of("Content-Type", "application/rss+xml; charset=utf-8"),
              serializePodcastRss(podcast, options));
    };
  }

  public static String escapeXml(String value) {
    return Objects.toString(value, "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&apos;");
  }

  public static String wrapCdata(String value) {
    return "<![CDATA[" + Objects.toString(value, "").replace("]]>", "]]]]><![CDATA[>") + "]]>";
  }

  public static String formatItunesDuration(double seconds) {
    if (!Double.isFinite(seconds) || seconds < 0)
      throw new IllegalArgumentException(
          "formatItunesDuration: seconds must be a non-negative finite number, got "
              + (Double.isFinite(seconds) ? MarketHttp.number(seconds) : Double.toString(seconds)));
    long total = (long) seconds;
    return (total >= 3600 ? String.format(Locale.ROOT, "%02d:", total / 3600) : "")
        + String.format(Locale.ROOT, "%02d:%02d", total / 60 % 60, total % 60);
  }

  static final DateTimeFormatter RFC =
      DateTimeFormatter.ofPattern("EEE, dd MMM uuuu HH:mm:ss 'GMT'", Locale.US)
          .withZone(ZoneOffset.UTC);

  public static String formatRfc822(Instant date) {
    return RFC.format(date);
  }

  static Instant parse(String value) {
    try {
      return Instant.parse(value);
    } catch (DateTimeException e) {
      try {
        return LocalDate.parse(value).atStartOfDay().toInstant(ZoneOffset.UTC);
      } catch (DateTimeException noDay) {
        try {
          return ZonedDateTime.parse(value, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant();
        } catch (DateTimeException noZone) {
          try {
            return LocalDateTime.parse(value).toInstant(ZoneOffset.UTC);
          } catch (DateTimeException invalid) {
            throw new IllegalArgumentException(
                "formatRfc822: invalid date input "
                    + new com.fasterxml.jackson.databind.node.TextNode(value));
          }
        }
      }
    }
  }

  public static String formatRfc822(String value) {
    return formatRfc822(parse(value));
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  private static String tag(String name, String raw) {
    return "<" + name + ">" + raw + "</" + name + ">";
  }

  private static void optional(List<String> lines, String name, String value) {
    if (present(value)) lines.add(tag(name, escapeXml(value)));
  }

  private static String attr(String name, String value) {
    return " " + name + "=\"" + escapeXml(value) + "\"";
  }

  private static String image(String url) {
    return "<itunes:image" + attr("href", url) + "/>";
  }

  public String serializePodcastRss(Podcast p, Options options) {
    boolean ns = options == null || !Boolean.FALSE.equals(options.includePodcastNamespace());
    var date =
        options != null && options.buildDate() != null
            ? options.buildDate()
            : present(p.lastBuildDate()) ? parse(p.lastBuildDate()) : clock.instant();
    var lines = new ArrayList<String>();
    lines.add("<?xml version=\"1.0\" encoding=\"UTF-8\"?>");
    lines.add(
        "<rss version=\"2.0\" xmlns:itunes=\"http://www.itunes.com/dtds/podcast-1.0.dtd\" xmlns:atom=\"http://www.w3.org/2005/Atom\" xmlns:content=\"http://purl.org/rss/1.0/modules/content/\""
            + (ns ? " xmlns:podcast=\"https://podcastindex.org/namespace/1.0\"" : "")
            + ">");
    lines.add("<channel>");
    String title = tag("title", escapeXml(p.title())), link = tag("link", escapeXml(p.link()));
    lines.add(title);
    lines.add(link);
    lines.add(tag("description", wrapCdata(p.description())));
    lines.add(tag("language", escapeXml(Objects.requireNonNullElse(p.language(), "en"))));
    lines.add(tag("lastBuildDate", formatRfc822(date)));
    lines.add(tag("generator", "@molecule/api-feed-podcast"));
    optional(lines, "copyright", p.copyright());
    if (present(p.feedUrl()))
      lines.add(
          "<atom:link"
              + attr("href", p.feedUrl())
              + " rel=\"self\" type=\"application/rss+xml\"/>");
    optional(lines, "itunes:author", p.author());
    lines.add(tag("itunes:summary", wrapCdata(p.description())));
    if (present(p.imageUrl()))
      Collections.addAll(
          lines,
          image(p.imageUrl()),
          "<image>",
          tag("url", escapeXml(p.imageUrl())),
          title,
          link,
          "</image>");
    if (p.categories() != null)
      for (var category : p.categories()) {
        String start = "<itunes:category" + attr("text", category.text());
        if (present(category.subText()))
          Collections.addAll(
              lines,
              start + ">",
              "<itunes:category" + attr("text", category.subText()) + "/>",
              "</itunes:category>");
        else lines.add(start + "/>");
      }
    lines.add(tag("itunes:explicit", Boolean.toString(Boolean.TRUE.equals(p.explicit()))));
    optional(lines, "itunes:type", p.type());
    if (p.owner() != null)
      Collections.addAll(
          lines,
          "<itunes:owner>",
          tag("itunes:name", escapeXml(p.owner().name())),
          tag("itunes:email", escapeXml(p.owner().email())),
          "</itunes:owner>");
    for (var ep : p.episodes()) episode(lines, ep, ns);
    Collections.addAll(lines, "</channel>", "</rss>");
    return String.join("\n", lines);
  }

  private static void episode(List<String> lines, Episode e, boolean ns) {
    lines.add("<item>");
    lines.add(tag("title", escapeXml(e.title())));
    lines.add("<guid isPermaLink=\"false\">" + escapeXml(e.guid()) + "</guid>");
    optional(lines, "link", e.link());
    if (present(e.publishedAt())) lines.add(tag("pubDate", formatRfc822(e.publishedAt())));
    optional(lines, "itunes:author", e.author());
    if (e.description() != null) {
      lines.add(tag("description", wrapCdata(e.description())));
      lines.add(tag("itunes:summary", wrapCdata(e.description())));
    }
    if (e.contentEncoded() != null)
      lines.add(tag("content:encoded", wrapCdata(e.contentEncoded())));
    if (present(e.imageUrl())) lines.add(image(e.imageUrl()));
    if (e.durationSeconds() != null)
      lines.add(tag("itunes:duration", formatItunesDuration(e.durationSeconds())));
    if (e.episodeNumber() != null)
      lines.add(tag("itunes:episode", MarketHttp.number(e.episodeNumber())));
    if (e.seasonNumber() != null)
      lines.add(tag("itunes:season", MarketHttp.number(e.seasonNumber())));
    lines.add(
        tag("itunes:episodeType", escapeXml(Objects.requireNonNullElse(e.episodeType(), "full"))));
    if (e.explicit() != null) lines.add(tag("itunes:explicit", e.explicit().toString()));
    var en = e.enclosure();
    lines.add(
        "<enclosure"
            + attr("url", en.url())
            + attr("length", MarketHttp.number(Math.max(0, Math.floor(en.length()))))
            + attr("type", en.type())
            + "/>");
    if (ns && e.transcripts() != null)
      for (var t : e.transcripts())
        lines.add(
            "<podcast:transcript"
                + attr("url", t.url())
                + attr("type", t.type())
                + (present(t.language()) ? attr("language", t.language()) : "")
                + (present(t.rel()) ? attr("rel", t.rel()) : "")
                + "/>");
    lines.add("</item>");
  }
}
