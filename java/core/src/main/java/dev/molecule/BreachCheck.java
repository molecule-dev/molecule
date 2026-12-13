package dev.molecule;

import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.Duration;
import java.util.*;
import java.util.regex.Pattern;

/** Only the first five hexadecimal characters of the digest leave this process. */
public final class BreachCheck {
  private BreachCheck() {}

  private static final Pattern COUNT = Pattern.compile("^[+-]?[0-9]+");

  public record Split(String prefix, String suffix) {}

  public record Result(boolean pwned, long count) {}

  public interface Cache {
    Optional<String> get(String key);

    void set(String key, String body, long ttlMillis);
  }

  public record Options(
      URI apiUrl, String userAgent, boolean padding, long cacheTtlMs, long timeoutMs) {
    public Options() {
      this(
          URI.create("https://api.pwnedpasswords.com/range"),
          "molecule-api-breach-check",
          true,
          60000,
          5000);
    }
  }

  public record Response(int status, String statusText, String text) {}

  @FunctionalInterface
  public interface Fetch {
    Response send(HttpRequest request) throws IOException, InterruptedException;
  }

  public static Split sha1Split(String input) {
    try {
      var digest =
          HexFormat.of()
              .withUpperCase()
              .formatHex(
                  MessageDigest.getInstance("SHA-1")
                      .digest(input.getBytes(StandardCharsets.UTF_8)));
      return new Split(digest.substring(0, 5), digest.substring(5));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  public static long findCountForSuffix(String body, String suffix) {
    for (String line : body.split("\\r?\\n")) {
      int split = line.indexOf(':');
      if (split < 0 || !line.substring(0, split).equalsIgnoreCase(suffix)) continue;
      var match = COUNT.matcher(line.substring(split + 1).strip());
      if (!match.find()) return 0;
      double count = Double.parseDouble(match.group());
      return Double.isFinite(count) && count > 0 ? (long) count : 0;
    }
    return 0;
  }

  public static Result checkPassword(String text) throws IOException, InterruptedException {
    var client = HttpClient.newHttpClient();
    return checkPassword(
        text,
        new Options(),
        null,
        request -> {
          var response = client.send(request, HttpResponse.BodyHandlers.ofString());
          return new Response(response.statusCode(), "", response.body());
        });
  }

  public static Result checkPassword(String text, Options options, Cache cache, Fetch fetch)
      throws IOException, InterruptedException {
    var parts = sha1Split(text);
    var key = "breach-check:" + parts.prefix() + (options.padding() ? ":padded" : ":plain");
    var body = cache == null ? null : cache.get(key).orElse(null);
    if (body == null) {
      var uri =
          URI.create(options.apiUrl().toString().replaceFirst("/+$", "") + "/" + parts.prefix());
      var builder =
          HttpRequest.newBuilder(uri)
              .timeout(Duration.ofMillis(options.timeoutMs()))
              .header("User-Agent", options.userAgent());
      if (options.padding()) builder.header("Add-Padding", "true");
      var response = fetch.send(builder.GET().build());
      if (response.status() < 200 || response.status() >= 300)
        throw new IOException(
            "breach-check: HIBP API returned " + response.status() + " " + response.statusText());
      body = response.text();
      if (cache != null) cache.set(key, body, options.cacheTtlMs());
    }
    long count = findCountForSuffix(body, parts.suffix());
    return new Result(count > 0, count);
  }
}
