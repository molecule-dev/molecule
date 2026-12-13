package dev.molecule;

import dev.molecule.Sitemap.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.stream.Collectors;

public final class XmlSitemap implements Sitemap.Provider {
  private static final String XML = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
      NS = "xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\"";
  private final List<SitemapUrl> urls = new ArrayList<>();
  private final String indent, nl, xsl;

  public XmlSitemap(boolean pretty, String xslUrl) {
    indent = pretty ? "  " : "";
    nl = pretty ? "\n" : "";
    xsl =
        present(xslUrl)
            ? nl + "<?xml-stylesheet type=\"text/xsl\" href=\"" + escapeXml(xslUrl) + "\"?>"
            : "";
  }

  public XmlSitemap() {
    this(false, null);
  }

  private static boolean present(String text) {
    return text != null && !text.isEmpty();
  }

  public static String escapeXml(String value) {
    return value
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&apos;");
  }

  private static String attributes(Map<String, String> attrs) {
    return attrs.entrySet().stream()
        .map(e -> e.getKey() + "=\"" + escapeXml(e.getValue()) + "\"")
        .collect(Collectors.joining(" "));
  }

  public static String xmlElement(String tag, String content, Map<String, String> attrs) {
    if (!present(content)) return "";
    return "<"
        + tag
        + (attrs == null ? "" : " " + attributes(attrs))
        + ">"
        + escapeXml(content)
        + "</"
        + tag
        + ">";
  }

  public static String xmlSelfClosing(String tag, Map<String, String> attrs) {
    return "<" + tag + " " + attributes(attrs) + "/>";
  }

  private static String el(String tag, String value) {
    return xmlElement(tag, value, null);
  }

  public static String toISODate(Object date) {
    if (date instanceof Instant instant)
      return new DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(instant);
    return (String) date;
  }

  public static String toRFC822(Object date) {
    try {
      Instant instant;
      if (date instanceof Instant value) instant = value;
      else {
        var text = (String) date;
        try {
          instant = Instant.parse(text);
        } catch (DateTimeException e) {
          try {
            instant = LocalDate.parse(text).atStartOfDay().toInstant(ZoneOffset.UTC);
          } catch (DateTimeException ignored) {
            instant = ZonedDateTime.parse(text, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant();
          }
        }
      }
      return DateTimeFormatter.ofPattern("EEE, dd MMM uuuu HH:mm:ss 'GMT'", Locale.ENGLISH)
          .withZone(ZoneOffset.UTC)
          .format(instant);
    } catch (DateTimeException invalid) {
      return "Invalid Date";
    }
  }

  public static String joinLines(List<String> lines, String indent, int level) {
    return lines.stream()
        .filter(XmlSitemap::present)
        .map(s -> indent.repeat(level) + s)
        .collect(Collectors.joining("\n"));
  }

  private String wrap(String tag, int level, List<String> lines, boolean leading) {
    String pad = indent.repeat(level);
    return (leading ? pad : "")
        + "<"
        + tag
        + ">"
        + nl
        + joinLines(lines, indent, level + 1)
        + nl
        + pad
        + "</"
        + tag
        + ">";
  }

  private String url(SitemapUrl url) {
    var lines =
        new ArrayList<>(
            List.of(
                el("loc", url.loc()),
                el("lastmod", toISODate(url.lastmod())),
                el("changefreq", url.changefreq()),
                el(
                    "priority",
                    url.priority() == null
                        ? null
                        : java.math.BigDecimal.valueOf(url.priority())
                            .stripTrailingZeros()
                            .toPlainString())));
    if (url.alternates() != null)
      for (var alt : url.alternates()) {
        var attrs = new LinkedHashMap<String, String>();
        attrs.put("rel", "alternate");
        attrs.put("hreflang", alt.hreflang());
        attrs.put("href", alt.href());
        lines.add(xmlSelfClosing("xhtml:link", attrs));
      }
    if (url.images() != null)
      for (var image : url.images())
        lines.add(
            wrap(
                "image:image",
                3,
                List.of(
                    el("image:loc", image.loc()),
                    el("image:caption", image.caption()),
                    el("image:title", image.title())),
                false));
    return wrap("url", 1, lines, true);
  }

  public synchronized void addUrl(SitemapUrl url) {
    urls.add(url);
  }

  public synchronized String generate() {
    String namespaces = NS;
    if (urls.stream().anyMatch(u -> u.alternates() != null && !u.alternates().isEmpty()))
      namespaces += " xmlns:xhtml=\"http://www.w3.org/1999/xhtml\"";
    if (urls.stream().anyMatch(u -> u.images() != null && !u.images().isEmpty()))
      namespaces += " xmlns:image=\"http://www.google.com/schemas/sitemap-image/1.1\"";
    var entries = urls.stream().map(this::url).collect(Collectors.joining(nl));
    urls.clear();
    return XML + xsl + nl + "<urlset " + namespaces + ">" + nl + entries + nl + "</urlset>";
  }

  public String generateIndex(List<String> maps) {
    var entries =
        maps.stream()
            .map(s -> wrap("sitemap", 1, List.of(el("loc", s)), true))
            .collect(Collectors.joining(nl));
    return XML + nl + "<sitemapindex " + NS + ">" + nl + entries + nl + "</sitemapindex>";
  }

  public String rss(RSSFeed feed) {
    var content =
        joinLines(
            List.of(
                el("title", feed.title()),
                el("description", feed.description()),
                el("link", feed.link()),
                el("language", feed.language())),
            indent,
            2);
    var items = new StringBuilder();
    for (var item : feed.items()) {
      var lines =
          new ArrayList<>(
              List.of(
                  el("title", item.title()),
                  el("description", item.description()),
                  el("link", item.link()),
                  el(
                      "pubDate",
                      item.pubDate() == null || item.pubDate().equals("")
                          ? null
                          : toRFC822(item.pubDate())),
                  el("guid", Objects.requireNonNullElse(item.guid(), item.link())),
                  el("author", item.author())));
      if (item.categories() != null)
        for (var cat : item.categories()) lines.add(el("category", cat));
      items.append(nl).append(wrap("item", 2, lines, true));
    }
    return XML
        + nl
        + "<rss version=\"2.0\">"
        + nl
        + indent
        + "<channel>"
        + nl
        + content
        + items
        + nl
        + indent
        + "</channel>"
        + nl
        + "</rss>";
  }

  private String author(AtomAuthor author, int level) {
    return author == null
        ? ""
        : wrap(
            "author",
            level,
            List.of(
                el("name", author.name()), el("email", author.email()), el("uri", author.uri())),
            false);
  }

  public String atom(AtomFeed feed) {
    var content =
        joinLines(
            List.of(
                el("title", feed.title()),
                el("subtitle", feed.subtitle()),
                xmlSelfClosing("link", Map.of("href", feed.link())),
                el("id", feed.id()),
                el("updated", toISODate(feed.updated())),
                author(feed.author(), 1)),
            indent,
            1);
    var entries = new StringBuilder();
    for (var item : feed.entries()) {
      var lines =
          new ArrayList<>(
              List.of(
                  el("title", item.title()),
                  xmlSelfClosing("link", Map.of("href", item.link())),
                  el("id", Objects.requireNonNullElse(item.id(), item.link())),
                  el("updated", toISODate(item.updated())),
                  el("summary", item.summary()),
                  xmlElement("content", item.content(), Map.of("type", "html")),
                  author(item.author(), 3)));
      if (item.categories() != null)
        for (var cat : item.categories())
          lines.add(xmlSelfClosing("category", Map.of("term", cat)));
      entries.append(nl).append(wrap("entry", 1, lines, true));
    }
    return XML
        + nl
        + "<feed xmlns=\"http://www.w3.org/2005/Atom\">"
        + nl
        + content
        + entries
        + nl
        + "</feed>";
  }
}
