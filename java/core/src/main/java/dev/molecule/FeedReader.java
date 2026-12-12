package dev.molecule;

import static dev.molecule.Syndication.toIso;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import java.util.regex.*;
import javax.xml.XMLConstants;
import javax.xml.parsers.*;
import org.w3c.dom.*;
import org.xml.sax.InputSource;
import org.xml.sax.helpers.DefaultHandler;

public final class FeedReader {
  public record Options(String contentType, String format, Boolean sanitizeHtml) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Metadata(
      String title,
      String description,
      String link,
      String feedUrl,
      String language,
      String updatedAt,
      String author,
      String copyright,
      String imageUrl,
      String format) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Enclosure(
      String url, String type, Number length, String title, Number durationSeconds) {
    public Enclosure {
      length = compact(length);
      durationSeconds = compact(durationSeconds);
    }

    private static Number compact(Number n) {
      if (n != null && n.doubleValue() == n.longValue()) {
        if (n.longValue() == n.intValue()) return n.intValue();
        return n.longValue();
      }
      return n;
    }
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Item(
      String id,
      String title,
      String link,
      String summary,
      String content,
      String author,
      String publishedAt,
      String updatedAt,
      List<String> categories,
      List<Enclosure> enclosures) {}

  public record ParsedFeed(Metadata feed, List<Item> items) {}

  public static final class FeedParseError extends IllegalArgumentException {
    private static final long serialVersionUID = 1L;
    public final String format;

    FeedParseError(String message, String format) {
      super(message);
      this.format = format;
    }
  }

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String RSS = "rss-2.0",
      ATOM = "atom-1.0",
      RDF = "rdf-1.0",
      JSON_FEED = "json-feed";

  public static String detectFeedFormat(String body, String contentType) {
    var s = body.stripLeading();
    if (Objects.toString(contentType, "").toLowerCase(Locale.ROOT).contains("json")
        || s.startsWith("{")
        || s.startsWith("[")) return JSON_FEED;
    var head = s.substring(0, Math.min(2048, s.length()));
    if (Pattern.compile("(?i)<rss\\b").matcher(head).find()) return RSS;
    if (Pattern.compile("(?i)<feed\\b").matcher(head).find()) return ATOM;
    return Pattern.compile("(?i)<(?:rdf:)?RDF\\b").matcher(head).find() ? RDF : null;
  }

  /** Matches the package's lightweight cleanup. Treat parsed markup as untrusted. */
  public static String sanitizeHtml(String input) {
    if (input == null) return null;
    String s = input;
    for (String t : List.of("script", "style")) {
      s =
          s.replaceAll("(?is)<" + t + "\\b[^>]*>.*?</" + t + "\\s*>", "")
              .replaceAll("(?i)<" + t + "\\b[^>]*>", "")
              .replaceAll("(?i)</" + t + "\\s*>", "");
    }
    return s.replaceAll("(?i)\\son[a-z]+\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)", "")
        .replaceAll(
            "(?i)(\\s(?:href|src|xlink:href|action|formaction))\\s*=\\s*([\"'])\\s*javascript:[^\"']*\\2",
            "$1=$2#$2");
  }

  private static String clean(String s, boolean sanitize) {
    String out = sanitize ? sanitizeHtml(s) : s;
    return "".equals(out) ? null : out;
  }

  private static String id(String guid, String link, String title, String date) {
    if (guid != null) return guid;
    if (link != null) return link;
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-1")
                  .digest(
                      (title + "\1" + Objects.toString(date, ""))
                          .getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String first(String... values) {
    for (var s : values) if (s != null) return s;
    return null;
  }

  private static String trim(String s) {
    return s == null || s.isBlank() ? null : s.strip();
  }

  private static <T> List<T> some(List<T> l) {
    return l.isEmpty() ? null : l;
  }

  private static String str(JsonNode n, String... fields) {
    for (var field : fields) {
      var v = n.path(field);
      if (v.isTextual() && !v.asText().isBlank()) return v.asText().strip();
    }
    return null;
  }

  private static String author(JsonNode n) {
    var a = n.hasNonNull("author") ? n.path("author") : n.path("authors");
    if (a.isArray()) a = a.path(0);
    return a.isTextual() ? trim(a.asText()) : str(a, "name", "url");
  }

  private static Double size(JsonNode n) {
    return n.isNumber() && Double.isFinite(n.asDouble()) && n.asDouble() >= 0 ? n.asDouble() : null;
  }

  private static ParsedFeed jsonFeed(String body, boolean sanitize) {
    JsonNode root;
    try {
      root = JSON.readTree(body);
    } catch (java.io.IOException e) {
      throw new FeedParseError("Invalid JSON Feed body: " + e.getMessage(), JSON_FEED);
    }
    if (!root.isContainerNode())
      throw new FeedParseError("JSON Feed body is not an object", JSON_FEED);
    var meta =
        new Metadata(
            root.path("title").isTextual() ? root.path("title").asText() : "",
            str(root, "description"),
            str(root, "home_page_url"),
            str(root, "feed_url"),
            str(root, "language"),
            null,
            author(root),
            null,
            str(root, "icon", "favicon"),
            JSON_FEED);
    var items = new ArrayList<Item>();
    if (root.path("items").isArray())
      for (var r : root.path("items")) {
        if (!r.isContainerNode()) continue;
        String title = first(str(r, "title"), ""),
            link = str(r, "url", "external_url"),
            published = toIso(str(r, "date_published"));
        var tags = new ArrayList<String>();
        var enclosures = new ArrayList<Enclosure>();
        if (r.path("tags").isArray())
          for (var tag : r.path("tags"))
            if (tag.isTextual() && !tag.asText().isEmpty()) tags.add(tag.asText());
        if (r.path("attachments").isArray())
          for (var a : r.path("attachments")) {
            String url = str(a, "url");
            if (url != null)
              enclosures.add(
                  new Enclosure(
                      url,
                      str(a, "mime_type"),
                      size(a.path("size_in_bytes")),
                      str(a, "title"),
                      size(a.path("duration_in_seconds"))));
          }
        items.add(
            new Item(
                id(str(r, "id"), link, title, published),
                title,
                link,
                clean(str(r, "summary"), sanitize),
                clean(str(r, "content_html", "content_text"), sanitize),
                author(r),
                published,
                toIso(str(r, "date_modified")),
                some(tags),
                some(enclosures)));
      }
    return new ParsedFeed(meta, items);
  }

  private static List<Element> children(Element n, String name) {
    var nodes = new ArrayList<Element>();
    if (n != null)
      for (var child = n.getFirstChild(); child != null; child = child.getNextSibling())
        if (child instanceof Element e && name.equals(e.getTagName())) nodes.add(e);
    return nodes;
  }

  private static Element child(Element n, String name) {
    return children(n, name).stream().findFirst().orElse(null);
  }

  private static String attr(Element n, String name) {
    return n == null ? null : trim(n.getAttribute(name));
  }

  private static String text(Element n) {
    if (n == null) return null;
    var b = new StringBuilder();
    for (var x = n.getFirstChild(); x != null; x = x.getNextSibling())
      if (x instanceof Text) b.append(x.getNodeValue());
    return trim(b.toString());
  }

  private static String read(Element n, String... names) {
    for (var key : names)
      for (var x : children(n, key)) {
        var t = text(x);
        if (t != null) return t;
      }
    return null;
  }

  private static String atomAuthor(Element n) {
    var a = child(n, "author");
    return first(text(a), read(a, "name", "email"));
  }

  private static String atomLink(Element n, String rel) {
    for (var x : children(n, "link")) {
      if (rel.equals("alternate") && text(x) != null) return text(x);
      if (rel.equals(first(attr(x, "rel"), "alternate")) && attr(x, "href") != null)
        return attr(x, "href");
    }
    return null;
  }

  private static Double duration(String v) {
    if (v == null) return null;
    var parts = v.split(":", -1);
    if (parts.length > 3 || parts.length == 1 && !v.matches("[0-9]+")) return null;
    double total = 0;
    try {
      for (var p : parts) total = total * 60 + (p.isBlank() ? 0 : Double.parseDouble(p.strip()));
      return Double.isFinite(total) ? total : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  private static Double length(String v) {
    if (v == null) return null;
    try {
      double n = Double.parseDouble(v);
      return Double.isFinite(n) && n >= 0 ? n : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  private static Item xmlItem(Element n, String format, boolean sanitize) {
    boolean atom = ATOM.equals(format), rdf = RDF.equals(format);
    var title = first(read(n, "title"), "");
    String link = atom ? atomLink(n, "alternate") : read(n, "link");
    String guid = rdf ? null : read(n, atom ? "id" : "guid");
    String published =
        toIso(
            atom
                ? read(n, "published", "issued")
                : rdf ? read(n, "dc:date", "pubDate") : read(n, "pubDate"));
    String updated =
        rdf
            ? null
            : toIso(
                atom
                    ? read(n, "updated", "modified")
                    : read(n, "atom:updated", "dc:date", "updated"));
    String content =
        atom
            ? read(n, "content")
            : rdf
                ? read(n, "content:encoded")
                : read(n, "content:encoded", "content", "xhtml:body");
    String author =
        atom ? atomAuthor(n) : read(n, "dc:creator", rdf ? "dc:creator" : "itunes:author");
    var categories = new ArrayList<String>();
    var enclosures = new ArrayList<Enclosure>();
    if (rdf) for (var c : children(n, "dc:subject")) categories.add(text(c));
    for (var c : children(n, "category"))
      categories.add(atom ? first(attr(c, "term"), attr(c, "label"), text(c)) : text(c));
    if (RSS.equals(format))
      for (var c : children(n, "itunes:category")) categories.add(attr(c, "text"));
    categories.removeIf(Objects::isNull);
    if (!rdf)
      for (var e : children(n, atom ? "link" : "enclosure")) {
        if (atom && !"enclosure".equals(attr(e, "rel"))) continue;
        String url = attr(e, atom ? "href" : "url");
        if (url != null)
          enclosures.add(
              new Enclosure(
                  url,
                  attr(e, "type"),
                  length(attr(e, "length")),
                  atom ? attr(e, "title") : null,
                  atom ? null : duration(read(n, "itunes:duration"))));
      }
    return new Item(
        id(guid, link, title, published),
        title,
        link,
        clean(read(n, atom ? "summary" : "description"), sanitize),
        clean(content, sanitize),
        author,
        published,
        updated,
        some(categories),
        some(enclosures));
  }

  public ParsedFeed parseFeed(String body, Options options) {
    if (body == null || body.isBlank()) throw new FeedParseError("Feed body is empty", null);
    var opt = options == null ? new Options(null, null, null) : options;
    var format = opt.format() == null ? detectFeedFormat(body, opt.contentType()) : opt.format();
    if (format == null)
      throw new FeedParseError(
          "Unable to detect feed format — pass options.format to override", null);
    boolean sanitize = !Boolean.FALSE.equals(opt.sanitizeHtml());
    if (JSON_FEED.equals(format)) return jsonFeed(body, sanitize);
    Element root;
    try {
      var factory = DocumentBuilderFactory.newInstance();
      factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
      factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
      factory.setAttribute("jdk.xml.maxElementDepth", 256);
      factory.setExpandEntityReferences(false);
      var builder = factory.newDocumentBuilder();
      builder.setErrorHandler(new DefaultHandler());
      root = builder.parse(new InputSource(new java.io.StringReader(body))).getDocumentElement();
    } catch (Exception e) {
      throw new FeedParseError("XML parse error: " + e.getMessage(), format);
    }
    boolean atom = ATOM.equals(format), rdf = RDF.equals(format);
    if (!atom && !rdf && !RSS.equals(format))
      throw new FeedParseError("Unsupported feed format: " + format, null);
    if (!(atom
        ? "feed".equals(root.getTagName())
        : rdf
            ? Set.of("RDF", "rdf:RDF").contains(root.getTagName())
            : "rss".equals(root.getTagName()))) root = null;
    var c = atom ? root : child(root, "channel");
    String title = first(read(c, "title"), "");
    Metadata meta;
    if (atom)
      meta =
          new Metadata(
              title,
              read(c, "subtitle", "summary"),
              atomLink(c, "alternate"),
              atomLink(c, "self"),
              first(attr(c, "xml:lang"), read(c, "language")),
              toIso(read(c, "updated")),
              atomAuthor(c),
              read(c, "rights"),
              read(c, "logo", "icon"),
              format);
    else if (rdf)
      meta =
          new Metadata(
              title,
              read(c, "description"),
              read(c, "link"),
              null,
              read(c, "dc:language", "language"),
              toIso(read(c, "dc:date", "lastBuildDate")),
              read(c, "dc:creator", "managingEditor"),
              read(c, "dc:rights", "copyright"),
              null,
              format);
    else
      meta =
          new Metadata(
              title,
              read(c, "description"),
              read(c, "link"),
              first(attr(child(c, "atom:link"), "href"), attr(child(c, "atom10:link"), "href")),
              read(c, "language"),
              first(toIso(read(c, "lastBuildDate")), toIso(read(c, "pubDate"))),
              read(c, "managingEditor", "itunes:author"),
              read(c, "copyright"),
              first(read(child(c, "image"), "url"), attr(child(c, "itunes:image"), "href")),
              format);
    return new ParsedFeed(
        meta,
        children(rdf ? root : c, atom ? "entry" : "item").stream()
            .map(n -> xmlItem(n, format, sanitize))
            .toList());
  }
}
