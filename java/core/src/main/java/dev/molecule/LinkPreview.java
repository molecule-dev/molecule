package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import dev.molecule.PageFetch.*;
import java.util.*;
import java.util.regex.*;
import okhttp3.HttpUrl;

public final class LinkPreview {
  public static final String DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)";
  static final String HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";
  static final List<String> TYPES = List.of("text/html", "application/xhtml+xml");

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Preview(
      String title,
      String description,
      String image,
      String siteName,
      String url,
      String type,
      String oembedUrl) {}

  private static final Pattern END = Pattern.compile("(?i)</head\\s*>");
  private static final Pattern LINK =
      Pattern.compile("(?i)<link\\s[^>]*?type\\s*=\\s*[\"']application/json\\+oembed[\"'][^>]*>");
  private static final Pattern HREF = Pattern.compile("(?i)href\\s*=\\s*[\"']([^\"']+)[\"']");
  private static final Pattern TITLE = Pattern.compile("(?is)<title[^>]*>(.*?)</title>");
  private static final Pattern DECIMAL = Pattern.compile("&#([0-9]+);");
  private static final Pattern HEX = Pattern.compile("(?i)&#x([a-f0-9]+);");

  private static String entities(String value, boolean numeric) {
    String s =
        value
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&apos;", "'")
            .replace("&nbsp;", " ");
    if (numeric)
      for (var pattern : List.of(DECIMAL, HEX))
        s =
            pattern
                .matcher(s)
                .replaceAll(
                    m ->
                        Matcher.quoteReplacement(
                            Character.toString(
                                Integer.parseInt(m.group(1), pattern == HEX ? 16 : 10))));
    return s.strip();
  }

  static String head(String html) {
    var end = END.matcher(html);
    return html.substring(
        0, end.find() && end.start() > 0 ? end.start() : Math.min(html.length(), 262144));
  }

  public static String resolveUrl(String relative, String base) {
    if (relative == null || relative.isEmpty()) return null;
    var url = HttpUrl.parse(base);
    if (url == null) return null;
    var result = url.resolve(relative);
    return result == null ? null : result.toString();
  }

  static String discover(String head, String base, boolean numeric) {
    var link = LINK.matcher(head);
    if (!link.find()) return null;
    var href = HREF.matcher(link.group());
    return href.find() ? resolveUrl(entities(href.group(1), numeric), base) : null;
  }

  private static String meta(String head, String... keys) {
    for (String key : keys) {
      String property =
          (key.startsWith("og:") ? "property" : "name")
              + "\\s*=\\s*[\"']"
              + Pattern.quote(key)
              + "[\"']";
      String content = "content\\s*=\\s*[\"']([^\"']*)[\"']";
      for (String pair : List.of(property + "[^>]*?" + content, content + "[^>]*?" + property)) {
        var match = Pattern.compile("(?i)<meta\\s[^>]*?" + pair).matcher(head);
        if (match.find() && !match.group(1).isEmpty()) return entities(match.group(1), true);
      }
    }
    return null;
  }

  public static Preview parseHtml(String html, String finalUrl) {
    String h = head(html);
    String title = meta(h, "og:title", "twitter:title");
    if (title == null) {
      var m = TITLE.matcher(h);
      if (m.find()) {
        title = entities(m.group(1), true);
        if (title.isEmpty()) title = null;
      }
    }
    String description = meta(h, "og:description", "twitter:description", "description");
    String image =
        meta(
            h,
            "og:image",
            "og:image:url",
            "og:image:secure_url",
            "twitter:image",
            "twitter:image:src");
    String site = meta(h, "og:site_name");
    if (site == null || site.isEmpty()) {
      var url = HttpUrl.parse(finalUrl);
      site = url == null ? null : url.host();
      if (site != null && site.contains(":")) site = "[" + site + "]";
    }
    return new Preview(
        title,
        description,
        resolveUrl(image, finalUrl),
        site,
        finalUrl,
        Objects.requireNonNullElse(meta(h, "og:type"), "website"),
        discover(h, finalUrl, true));
  }

  public static Page fetchHtml(String url, Options options, List<String> types) throws Failure {
    return PageFetch.fetch(
        url, options, DEFAULT_USER_AGENT, HTML, types == null ? TYPES : types, 1048576);
  }

  public Preview getLinkPreview(String url) throws Failure {
    return getLinkPreview(url, null, null, null);
  }

  public Preview getLinkPreview(
      String url, Options options, PageFetch.Cache<Preview> cache, Long ttlMs) throws Failure {
    if (cache != null) {
      var value = cache.get(url);
      if (value != null) return value;
    }
    var page = fetchHtml(url, options, null);
    var result = parseHtml(page.body(), page.finalUrl());
    if (cache != null) cache.set(url, result, ttlMs == null ? 600000 : ttlMs);
    return result;
  }
}
