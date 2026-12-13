package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.PageFetch.*;
import java.io.*;
import java.util.*;
import java.util.regex.*;
import okhttp3.HttpUrl;

public final class OEmbed {
  public static final String DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; oEmbedBot/1.0)";
  private static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

  public record Provider(String name, Pattern match, String endpoint) {}

  private static Provider builtin(String name, String regex, String endpoint) {
    return new Provider(
        name,
        Pattern.compile("^https?://" + regex, Pattern.CASE_INSENSITIVE),
        "https://" + endpoint);
  }

  public static final List<Provider> BUILTIN_PROVIDERS =
      List.of(
          builtin(
              "YouTube",
              "(?:www\\.)?youtube\\.com/(?:watch\\?|embed/|shorts/|playlist\\?)",
              "www.youtube.com/oembed?format=json"),
          builtin("YouTube", "youtu\\.be/", "www.youtube.com/oembed?format=json"),
          builtin(
              "Vimeo",
              "(?:www\\.)?vimeo\\.com/(?:\\d+|channels/|groups/)",
              "vimeo.com/api/oembed.json"),
          builtin(
              "Twitter",
              "(?:www\\.)?(?:twitter\\.com|x\\.com)/[^/]+/status/\\d+",
              "publish.twitter.com/oembed?format=json"),
          builtin(
              "SoundCloud", "(?:www\\.)?soundcloud\\.com/", "soundcloud.com/oembed?format=json"),
          builtin(
              "Spotify",
              "open\\.spotify\\.com/(?:track|album|artist|playlist|episode|show)/",
              "open.spotify.com/oembed"),
          builtin(
              "CodePen",
              "codepen\\.io/[^/]+/(?:pen|details|full)/",
              "codepen.io/api/oembed?format=json"));

  public static Provider findProvider(String url, List<Provider> custom) {
    if (custom != null) for (var item : custom) if (item.match().matcher(url).find()) return item;
    for (var item : BUILTIN_PROVIDERS) if (item.match().matcher(url).find()) return item;
    return null;
  }

  public static String buildProviderEndpoint(
      Provider provider, String url, Integer maxWidth, Integer maxHeight) {
    return provider.endpoint()
        + (provider.endpoint().contains("?") ? "&" : "?")
        + MarketHttp.params(
            "url",
            url,
            "maxwidth",
            Objects.toString(maxWidth, null),
            "maxheight",
            Objects.toString(maxHeight, null));
  }

  public static String discoverOembedUrl(String html, String base) {
    return LinkPreview.discover(LinkPreview.head(html), base, false);
  }

  /**
   * Matches the provider's basic cleanup. Treat the result as untrusted HTML and render in a
   * sandbox.
   */
  public static String sanitizeHtml(String raw) {
    return raw.replaceAll("(?is)<script\\b[^>]*>.*?</script\\s*>", "")
        .replaceAll("(?i)<script\\b[^>]*>", "")
        .replaceAll("(?i)\\s+on[a-z]+\\s*=\\s*\"[^\"]*\"", "")
        .replaceAll("(?i)\\s+on[a-z]+\\s*=\\s*'[^']*'", "")
        .replaceAll("(?i)\\s+on[a-z]+\\s*=\\s*[^\\s>]+", "")
        .replaceAll(
            "(?i)(\\s(?:href|src)\\s*=\\s*)([\"'])\\s*javascript:[^\"']*\\2", "$1$2about:blank$2")
        .replaceAll("(?i)(\\s(?:href|src)\\s*=\\s*)javascript:[^\\s>]+", "$1about:blank");
  }

  static ObjectNode parse(String input, String url) throws Failure {
    JsonNode value;
    try {
      value = JSON.readTree(input);
    } catch (IOException ex) {
      throw new Failure("invalid-oembed-payload", "oEmbed payload is not valid JSON", url);
    }
    if (value.isMissingNode())
      throw new Failure("invalid-oembed-payload", "oEmbed payload is not valid JSON", url);
    if (!(value instanceof ObjectNode obj))
      throw new Failure("invalid-oembed-payload", "oEmbed payload is not a JSON object", url);
    var type = obj.path("type");
    if (!type.isTextual() || !Set.of("photo", "video", "rich", "link").contains(type.textValue()))
      throw new Failure(
          "invalid-oembed-payload",
          "oEmbed payload has invalid type: "
              + (type.isMissingNode() ? "undefined" : type.asText()),
          url);
    if (!obj.path("version").isTextual()) obj.put("version", "1.0");
    if (obj.path("html").isTextual()) obj.put("html", sanitizeHtml(obj.get("html").textValue()));
    else obj.remove("html");
    for (var key : List.of("width", "height", "thumbnail_width", "thumbnail_height", "cache_age")) {
      var field = obj.path(key);
      if (field.isTextual() && field.textValue().matches("[0-9]+")) {
        double number = Double.parseDouble(field.textValue());
        if (number <= Integer.MAX_VALUE) obj.put(key, (int) number);
        else if (number <= 9007199254740991L) obj.put(key, (long) number);
        else if (Double.isFinite(number)) obj.put(key, number);
        else obj.putNull(key);
      }
    }
    return obj;
  }

  public ObjectNode oembed(String url) throws Failure {
    return oembed(url, null, null, null, null, null, null);
  }

  public ObjectNode oembed(
      String url,
      Options options,
      List<Provider> custom,
      Integer width,
      Integer height,
      PageFetch.Cache<ObjectNode> cache,
      Long ttlMs)
      throws Failure {
    if (cache != null) {
      var value = cache.get(url);
      if (value != null) return value;
    }
    PageFetch.validateUrl(url, options != null && options.allowPrivateNetworks());
    var provider = findProvider(url, custom);
    String endpoint;
    if (provider != null) endpoint = buildProviderEndpoint(provider, url, width, height);
    else {
      var page =
          PageFetch.fetch(
              url, options, DEFAULT_USER_AGENT, LinkPreview.HTML, LinkPreview.TYPES, 1048576);
      endpoint = discoverOembedUrl(page.body(), page.finalUrl());
      if (endpoint == null)
        throw new Failure("no-oembed-endpoint", "No oEmbed discovery link found on page", url);
      if (width != null || height != null) {
        var parsed = HttpUrl.parse(endpoint);
        if (parsed != null) {
          var builder = parsed.newBuilder();
          if (width != null) builder.setQueryParameter("maxwidth", width.toString());
          if (height != null) builder.setQueryParameter("maxheight", height.toString());
          endpoint = builder.build().toString();
        }
      }
    }
    var page =
        PageFetch.fetch(
            endpoint,
            options,
            DEFAULT_USER_AGENT,
            "application/json,*/*;q=0.1",
            List.of("application/json", "text/javascript", "application/javascript"),
            262144);
    var result = parse(page.body(), endpoint);
    if (cache != null) cache.set(url, result, ttlMs == null ? 600000 : ttlMs);
    return result;
  }
}
