package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.function.*;
import java.util.regex.Pattern;

public final class Syndication {
  public record Author(String name, String email, String url, String avatarUrl) {}

  public record Enclosure(
      String url, String type, Double length, String title, Double durationSeconds) {}

  public record ItemItunes(
      Double durationSeconds,
      String imageUrl,
      String author,
      Boolean explicit,
      Double episode,
      Double season,
      String summary) {}

  public record ChannelItunes(
      String author,
      PodcastFeed.Owner owner,
      String imageUrl,
      Boolean explicit,
      List<String> categories,
      String summary,
      String type) {}

  public record Item(
      String id,
      String title,
      String link,
      String summary,
      String content,
      Boolean contentIsHtml,
      List<Author> authors,
      String publishedAt,
      String updatedAt,
      List<String> categories,
      List<Enclosure> enclosures,
      ItemItunes itunes) {}

  public record Feed(
      String title,
      String link,
      String description,
      String feedUrl,
      String language,
      String updatedAt,
      List<Author> authors,
      String copyright,
      String imageUrl,
      List<String> categories,
      ChannelItunes itunes,
      List<Item> items) {}

  public record Options(String xmlDeclaration, Boolean pretty) {}

  public enum Format {
    RSS("rss-2.0", "application/rss+xml"),
    ATOM("atom-1.0", "application/atom+xml"),
    JSON("json-feed", "application/feed+json");
    public final String id, contentType;

    Format(String id, String mime) {
      this.id = id;
      contentType = mime + "; charset=utf-8";
    }
  }

  public static final class FeedSerializeError extends IllegalArgumentException {
    private static final long serialVersionUID = 1L;
    public final Format format;

    FeedSerializeError(String message, Format format) {
      super(message);
      this.format = format;
    }
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String XML = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>";
  private static final Pattern SCHEME = Pattern.compile("^([a-zA-Z][a-zA-Z0-9+.-]*):");
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Clock clock;

  public Syndication() {
    this(Clock.systemUTC());
  }

  public Syndication(Clock clock) {
    this.clock = clock;
  }

  private static boolean has(String v) {
    return v != null && !v.isEmpty();
  }

  private static <T> List<T> list(List<T> l) {
    return l == null ? List.of() : l;
  }

  private static boolean finite(Double n) {
    return n != null && Double.isFinite(n);
  }

  private static String clean(String v) {
    return Objects.toString(v, "").replaceAll("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]", "");
  }

  public static String escapeXml(String v) {
    return PodcastFeed.escapeXml(clean(v));
  }

  public static String escapeAttr(String v) {
    return escapeXml(v);
  }

  public static String wrapCdata(String v) {
    return PodcastFeed.wrapCdata(clean(v));
  }

  public static String escapeUrl(String v) {
    var url = Objects.toString(v, "").strip();
    var m = SCHEME.matcher(url);
    if (m.find()
        && !Set.of("http", "https", "mailto", "ftp", "tel")
            .contains(m.group(1).toLowerCase(Locale.ROOT))) return "about:blank";
    return escapeXml(url);
  }

  public static String toIso(String v) {
    return date(v, ISO);
  }

  public static String toRfc822(String v) {
    return date(v, PodcastFeed.RFC);
  }

  private static String date(String v, DateTimeFormatter fmt) {
    if (!has(v)) return null;
    try {
      return fmt.format(PodcastFeed.parse(v.strip()));
    } catch (IllegalArgumentException ex) {
      return null;
    }
  }

  public static String toHhMmSs(Double n) {
    if (!finite(n) || n < 0) return null;
    return (n < 3600 ? "00:" : "") + PodcastFeed.formatItunesDuration(n);
  }

  public static boolean looksLikeHttpUrl(String s) {
    return s != null && Pattern.compile("(?i)^https?://").matcher(s.strip()).find();
  }

  public static String indent(String body, int n) {
    String prefix = " ".repeat(n);
    return String.join(
        "\n",
        Arrays.stream(body.split("\n", -1))
            .map(line -> line.isEmpty() ? "" : prefix + line)
            .toList());
  }

  public static void assertFeedShape(Feed f, Format fmt) {
    if (f == null) throw new FeedSerializeError("feed must be an object", fmt);
    if (!has(f.title())) throw new FeedSerializeError("feed.title is required", fmt);
    if (!has(f.link())) throw new FeedSerializeError("feed.link is required", fmt);
    if (fmt == Format.RSS && !has(f.description()))
      throw new FeedSerializeError("feed.description is required for RSS 2.0", fmt);
    if (f.items() == null) throw new FeedSerializeError("feed.items must be an array", fmt);
    int n = 0;
    for (var item : f.items()) {
      String prefix = "feed.items[" + (n++) + "]";
      if (item == null) throw new FeedSerializeError(prefix + " must be an object", fmt);
      if (!has(item.id())) throw new FeedSerializeError(prefix + ".id is required", fmt);
      if (item.title() == null)
        throw new FeedSerializeError(prefix + ".title must be a string", fmt);
    }
  }

  private static String tag(String name, String raw) {
    return "<" + name + ">" + raw + "</" + name + ">";
  }

  private static String attr(String name, String raw) {
    return " " + name + "=\"" + escapeAttr(raw) + "\"";
  }

  private static String block(String name, String attributes, List<String> rows, boolean pretty) {
    return "<"
        + name
        + attributes
        + ">"
        + (pretty ? "\n" + indent(String.join("\n", rows), 2) + "\n" : String.join("", rows))
        + "</"
        + name
        + ">";
  }

  private static void text(List<String> rows, String key, String value) {
    if (has(value)) rows.add(tag(key, escapeXml(value)));
  }

  private static String mime(Enclosure e) {
    return Objects.requireNonNullElse(e.type(), "application/octet-stream");
  }

  private static String decl(Options opt, boolean pretty) {
    return (opt == null ? XML : Objects.requireNonNullElse(opt.xmlDeclaration(), XML))
        + (pretty ? "\n" : "");
  }

  private static void authors(List<String> rows, List<Author> authors, boolean pretty) {
    for (var author : list(authors)) {
      var parts = new ArrayList<String>();
      text(parts, "name", has(author.name()) ? author.name() : "Anonymous");
      text(parts, "email", author.email());
      if (has(author.url())) parts.add(tag("uri", escapeUrl(author.url())));
      rows.add(block("author", "", parts, pretty));
    }
  }

  public String serializeAtom1(Feed f, Options opt) {
    assertFeedShape(f, Format.ATOM);
    boolean pretty = opt == null || !Boolean.FALSE.equals(opt.pretty());
    String updated =
        Objects.requireNonNullElseGet(toIso(f.updatedAt()), () -> ISO.format(clock.instant()));
    var root = new ArrayList<String>();
    root.add(tag("id", escapeXml(Objects.requireNonNullElse(f.feedUrl(), f.link()))));
    text(root, "title", f.title());
    text(root, "subtitle", f.description());
    text(root, "updated", updated);
    root.add("<link rel=\"alternate\"" + attr("href", f.link()) + "/>");
    if (has(f.feedUrl()))
      root.add(
          "<link rel=\"self\"" + attr("href", f.feedUrl()) + " type=\"application/atom+xml\"/>");
    if (has(f.imageUrl())) {
      root.add(tag("logo", escapeUrl(f.imageUrl())));
      root.add(tag("icon", escapeUrl(f.imageUrl())));
    }
    text(root, "rights", f.copyright());
    authors(root, f.authors(), pretty);
    for (var i : f.items()) {
      var x = new ArrayList<String>();
      text(x, "id", i.id());
      x.add(tag("title", escapeXml(i.title())));
      if (has(i.link())) x.add("<link rel=\"alternate\"" + attr("href", i.link()) + "/>");
      var published = toIso(i.publishedAt());
      text(
          x,
          "updated",
          Objects.requireNonNullElse(
              toIso(i.updatedAt()), Objects.requireNonNullElse(published, updated)));
      text(x, "published", published);
      authors(x, i.authors(), pretty);
      for (var c : list(i.categories())) x.add("<category" + attr("term", c) + "/>");
      if (i.summary() != null)
        x.add("<summary type=\"html\">" + wrapCdata(i.summary()) + "</summary>");
      if (i.content() != null)
        x.add(
            (Boolean.FALSE.equals(i.contentIsHtml())
                    ? "<content type=\"text\">" + escapeXml(i.content())
                    : "<content type=\"html\">" + wrapCdata(i.content()))
                + "</content>");
      for (var e : list(i.enclosures()))
        x.add(
            "<link rel=\"enclosure\""
                + attr("href", e.url())
                + attr("type", mime(e))
                + (finite(e.length()) ? attr("length", MarketHttp.number(e.length())) : "")
                + (has(e.title()) ? attr("title", e.title()) : "")
                + "/>");
      root.add(block("entry", "", x, pretty));
    }
    return decl(opt, pretty)
        + block(
            "feed",
            " xmlns=\"http://www.w3.org/2005/Atom\""
                + (has(f.language()) ? attr("xml:lang", f.language()) : ""),
            root,
            pretty);
  }

  private static void editor(List<String> rows, List<Author> authors, boolean channel) {
    if (list(authors).isEmpty()) return;
    var a = authors.getFirst();
    if (has(a.email()))
      text(
          rows,
          channel ? "managingEditor" : "author",
          a.email() + (has(a.name()) ? " (" + a.name() + ")" : ""));
    else if (!channel) text(rows, "dc:creator", a.name());
  }

  private static void explicit(List<String> x, Boolean flag, String url) {
    if (flag != null) text(x, "itunes:explicit", flag.toString());
    if (has(url)) x.add("<itunes:image" + attr("href", url) + "/>");
  }

  private static String rssItem(Item i, boolean podcast, boolean pretty) {
    var x = new ArrayList<String>();
    x.add(tag("title", escapeXml(i.title())));
    if (has(i.link())) x.add(tag("link", escapeUrl(i.link())));
    x.add(
        "<guid isPermaLink=\"" + looksLikeHttpUrl(i.id()) + "\">" + escapeXml(i.id()) + "</guid>");
    text(x, "pubDate", toRfc822(i.publishedAt()));
    editor(x, i.authors(), false);
    for (var c : list(i.categories())) x.add(tag("category", escapeXml(c)));
    if (i.summary() != null) x.add(tag("description", wrapCdata(i.summary())));
    if (i.content() != null) x.add(tag("content:encoded", wrapCdata(i.content())));
    for (var e : list(i.enclosures()))
      x.add(
          "<enclosure"
              + attr("url", e.url())
              + attr("length", finite(e.length()) ? MarketHttp.number(e.length()) : "0")
              + attr("type", mime(e))
              + "/>");
    var it = i.itunes();
    if (podcast && it != null) {
      text(x, "itunes:author", it.author());
      text(x, "itunes:duration", toHhMmSs(it.durationSeconds()));
      explicit(x, it.explicit(), it.imageUrl());
      if (finite(it.episode())) text(x, "itunes:episode", MarketHttp.number(it.episode()));
      if (finite(it.season())) text(x, "itunes:season", MarketHttp.number(it.season()));
      if (has(it.summary())) x.add(tag("itunes:summary", wrapCdata(it.summary())));
    }
    return block("item", "", x, pretty);
  }

  public String serializeRss2(Feed f, Options opt) {
    assertFeedShape(f, Format.RSS);
    boolean pretty = opt == null || !Boolean.FALSE.equals(opt.pretty());
    var it = f.itunes();
    String ns =
        " version=\"2.0\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:content=\"http://purl.org/rss/1.0/modules/content/\" xmlns:atom=\"http://www.w3.org/2005/Atom\""
            + (it != null ? " xmlns:itunes=\"http://www.itunes.com/dtds/podcast-1.0.dtd\"" : "");
    var x = new ArrayList<String>();
    String title = tag("title", escapeXml(f.title())), link = tag("link", escapeUrl(f.link()));
    x.add(title);
    x.add(link);
    text(x, "description", f.description());
    text(x, "language", f.language());
    text(x, "copyright", f.copyright());
    editor(x, f.authors(), true);
    text(x, "lastBuildDate", toRfc822(f.updatedAt()));
    if (has(f.feedUrl()))
      x.add(
          "<atom:link"
              + attr("href", f.feedUrl())
              + " rel=\"self\" type=\"application/rss+xml\"/>");
    if (has(f.imageUrl()))
      x.add(block("image", "", List.of(tag("url", escapeUrl(f.imageUrl())), title, link), pretty));
    for (var c : list(f.categories())) x.add(tag("category", escapeXml(c)));
    if (it != null) {
      text(x, "itunes:author", it.author());
      if (has(it.summary())) x.add(tag("itunes:summary", wrapCdata(it.summary())));
      explicit(x, it.explicit(), it.imageUrl());
      text(x, "itunes:type", it.type());
      if (it.owner() != null)
        x.add(
            block(
                "itunes:owner",
                "",
                List.of(
                    tag("itunes:name", escapeXml(it.owner().name())),
                    tag("itunes:email", escapeXml(it.owner().email()))),
                pretty));
      for (var c : list(it.categories())) x.add("<itunes:category" + attr("text", c) + "/>");
    }
    for (var i : f.items()) x.add(rssItem(i, it != null, pretty));
    return decl(opt, pretty) + block("rss", ns, List.of(block("channel", "", x, pretty)), pretty);
  }

  private static void put(ObjectNode n, String k, String v) {
    if (has(v)) n.put(k, v);
  }

  private static void jsonAuthors(ObjectNode n, List<Author> authors) {
    if (list(authors).isEmpty()) return;
    var array = n.putArray("authors");
    for (var a : authors) {
      var row = array.addObject();
      put(row, "name", a.name());
      put(row, "url", a.url());
      put(row, "avatar", a.avatarUrl());
    }
  }

  private static void number(ObjectNode n, String k, Double v) {
    if (finite(v)) {
      if (v == v.longValue()) n.put(k, v.longValue());
      else n.put(k, v);
    }
  }

  public String serializeJsonFeed(Feed f, Options opt) {
    assertFeedShape(f, Format.JSON);
    var root =
        JSON.createObjectNode()
            .put("version", "https://jsonfeed.org/version/1.1")
            .put("title", f.title())
            .put("home_page_url", f.link());
    put(root, "feed_url", f.feedUrl());
    put(root, "description", f.description());
    put(root, "language", f.language());
    put(root, "icon", f.imageUrl());
    put(root, "favicon", f.imageUrl());
    jsonAuthors(root, f.authors());
    var items = root.putArray("items");
    for (var i : f.items()) {
      var x = items.addObject().put("id", i.id()).put("title", i.title());
      put(x, "url", i.link());
      put(x, "external_url", i.link());
      if (i.summary() != null) x.put("summary", i.summary());
      if (i.content() != null)
        x.put(
            Boolean.FALSE.equals(i.contentIsHtml()) ? "content_text" : "content_html", i.content());
      put(x, "date_published", toIso(i.publishedAt()));
      put(x, "date_modified", toIso(i.updatedAt()));
      jsonAuthors(x, i.authors());
      if (!list(i.categories()).isEmpty()) x.set("tags", JSON.valueToTree(i.categories()));
      if (!list(i.enclosures()).isEmpty()) {
        var files = x.putArray("attachments");
        for (var e : i.enclosures()) {
          var a = files.addObject().put("url", e.url()).put("mime_type", mime(e));
          number(a, "size_in_bytes", e.length());
          number(a, "duration_in_seconds", e.durationSeconds());
          put(a, "title", e.title());
        }
      }
    }
    try {
      return opt != null && Boolean.TRUE.equals(opt.pretty())
          ? JsonOutput.pretty(root, "")
          : JSON.writeValueAsString(root);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  public String serializeFeed(Feed f, Format format) {
    return switch (format) {
      case RSS -> serializeRss2(f, null);
      case ATOM -> serializeAtom1(f, null);
      case JSON -> serializeJsonFeed(f, null);
    };
  }

  public record Request(String extension, String ifNoneMatch) {}

  public record Response(int status, Map<String, String> headers, String body) {}

  private record Cached(String body, String etag, long generated) {}

  public Function<Request, Response> createFeedHandler(
      Supplier<Feed> load,
      Long cacheTtlMs,
      Map<String, Format> aliases,
      Consumer<Exception> onError) {
    long ttl = Objects.requireNonNullElse(cacheTtlMs, 60000L);
    var formats =
        new HashMap<>(Map.of("rss", Format.RSS, "atom", Format.ATOM, "json", Format.JSON));
    if (aliases != null) formats.putAll(aliases);
    var cache = new java.util.concurrent.ConcurrentHashMap<Format, Cached>();
    return req -> {
      var fmt = formats.get(Objects.toString(req.extension(), "").toLowerCase(Locale.ROOT));
      if (fmt == null) return new Response(404, Map.of(), "");
      var entry = cache.get(fmt);
      long now = clock.millis();
      if (entry == null || ttl <= 0 || now - entry.generated() > ttl) {
        try {
          var body = serializeFeed(load.get(), fmt);
          int hash = 5381;
          for (int i = 0; i < body.length(); i++) hash = (hash * 33) ^ body.charAt(i);
          entry = new Cached(body, "\"" + Integer.toUnsignedString(hash, 36) + "\"", now);
          if (ttl > 0) cache.put(fmt, entry);
        } catch (RuntimeException failure) {
          if (onError != null) onError.accept(failure);
          return new Response(503, Map.of(), "");
        }
      }
      if (entry.etag().equals(req.ifNoneMatch()))
        return new Response(304, Map.of("ETag", entry.etag()), "");
      return new Response(
          200,
          Map.of(
              "Content-Type",
              fmt.contentType,
              "ETag",
              entry.etag(),
              "Cache-Control",
              ttl > 0 ? "public, max-age=" + ttl / 1000 : "no-store"),
          entry.body());
    };
  }
}
