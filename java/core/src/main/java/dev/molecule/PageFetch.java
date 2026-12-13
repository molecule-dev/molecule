package dev.molecule;

import java.io.*;
import java.net.*;
import java.time.*;
import java.util.*;
import okhttp3.*;

public final class PageFetch {
  private PageFetch() {}

  public interface Cache<T> {
    T get(String url);

    void set(String url, T value, long ttlMs);
  }

  public record Options(
      String userAgent,
      Long timeoutMs,
      Integer maxBodyBytes,
      Integer maxRedirects,
      boolean allowPrivateNetworks) {
    public Options {
      if (timeoutMs != null && (timeoutMs <= 0 || timeoutMs > Integer.MAX_VALUE)
          || maxBodyBytes != null && maxBodyBytes < 0
          || maxRedirects != null && maxRedirects < 0)
        throw new IllegalArgumentException("Invalid fetch limits");
    }

    public Options() {
      this(null, null, null, null, false);
    }
  }

  public record Page(String body, String finalUrl) {}

  public static class Failure extends IOException {
    @Serial private static final long serialVersionUID = 1L;
    public final String code, url;

    Failure(String code, String message, String url) {
      super(message);
      this.code = code;
      this.url = url;
    }
  }

  private static Failure blocked(HttpUrl url) {
    String host = url.host();
    return new Failure(
        "private-network-blocked",
        "Refusing to fetch private/loopback host: "
            + (host.contains(":") ? "[" + host + "]" : host),
        url.toString());
  }

  public static boolean isIpLiteral(String host) {
    if (host == null || host.isEmpty()) return false;
    String h =
        host.startsWith("[") && host.endsWith("]") ? host.substring(1, host.length() - 1) : host;
    return h.contains(":") || h.matches("[0-9]+(\\.[0-9]+){3}");
  }

  public static boolean isPrivateIPv4(String ip) {
    return ip != null && ip.matches("[0-9]+(\\.[0-9]+){3}") && !Uptime.isPublicIpv4(ip);
  }

  public static boolean isPrivateIPv6(String ip) {
    if (ip == null) return false;
    String bare = ip.startsWith("[") && ip.endsWith("]") ? ip.substring(1, ip.length() - 1) : ip;
    return bare.contains(":") && !Uptime.isPublicIpv6(bare);
  }

  public static boolean isPrivateAddress(String ip) {
    return isPrivateIPv4(ip) || isPrivateIPv6(ip);
  }

  public static boolean isPrivateHost(String host) {
    if (host == null || host.isEmpty()) return true;
    String h = host.toLowerCase(Locale.ROOT).replaceFirst("\\.$", "");
    return h.equals("localhost")
        || h.equals("broadcasthost")
        || h.matches(".*\\.(localhost|intranet|internal|local)")
        || isPrivateAddress(h);
  }

  public static boolean hostResolvesToPrivate(String host) {
    try {
      return Uptime.resolvePublicAddress(host).isEmpty();
    } catch (UnknownHostException ex) {
      return true;
    }
  }

  public static boolean isHostBlocked(String host) {
    return isPrivateHost(host) || hostResolvesToPrivate(host);
  }

  public static HttpUrl validateUrl(String raw, boolean allowPrivate) throws Failure {
    var scheme =
        java.util.regex.Pattern.compile("^([a-zA-Z][a-zA-Z0-9+.-]*:)").matcher(raw.strip());
    if (scheme.find()
        && !Set.of("http:", "https:").contains(scheme.group(1).toLowerCase(Locale.ROOT)))
      throw new Failure(
          "unsupported-protocol",
          "Unsupported URL protocol: " + scheme.group(1).toLowerCase(Locale.ROOT),
          raw);
    var url = HttpUrl.parse(raw);
    if (url == null) throw new Failure("invalid-url", "Invalid URL: " + raw, raw);
    if (!url.username().isEmpty() || !url.password().isEmpty())
      throw new Failure("invalid-url", "Credentials in URLs are not supported", null);
    String host = url.host().replaceFirst("\\.$", "");
    if (!allowPrivate
        && (host.equals("localhost")
            || host.equals("broadcasthost")
            || host.matches(".*\\.(localhost|intranet|internal|local)")
            || host.contains(":") && !Uptime.isPublicIpv6(host)
            || host.matches("[0-9]+(\\.[0-9]+){3}") && !Uptime.isPublicIpv4(host)))
      throw blocked(url);
    return url;
  }

  public static Page fetch(
      String input,
      Options options,
      String bot,
      String accept,
      List<String> allowed,
      int defaultBytes)
      throws Failure {
    Options opts = options == null ? new Options() : options;
    var url = validateUrl(input, opts.allowPrivateNetworks());
    long timeout = Objects.requireNonNullElse(opts.timeoutMs(), 5000L);
    long start = System.nanoTime();
    int limit = Objects.requireNonNullElse(opts.maxBodyBytes(), defaultBytes),
        max = Objects.requireNonNullElse(opts.maxRedirects(), 5);
    for (int hops = 0; ; hops++) {
      var client =
          new OkHttpClient.Builder()
              .proxy(Proxy.NO_PROXY)
              .followRedirects(false)
              .followSslRedirects(false)
              .retryOnConnectionFailure(false);
      String current = url.toString();
      String timeoutMessage = "Request timed out after " + timeout + "ms";
      try {
        if (!opts.allowPrivateNetworks()) {
          var address = Uptime.resolvePublicAddress(url.host());
          if (address.isEmpty()) throw blocked(url);
          var pinned = List.of(InetAddress.getByName(address.get().address()));
          client.dns(ignored -> pinned);
        }
        long remaining = timeout - Duration.ofNanos(System.nanoTime() - start).toMillis();
        if (remaining <= 0) throw new Failure("timeout", timeoutMessage, current);
        var request =
            new Request.Builder()
                .url(url)
                .header("User-Agent", Objects.requireNonNullElse(opts.userAgent(), bot))
                .header("Accept", accept)
                .header("Accept-Language", "en;q=0.9, *;q=0.5")
                .header("Connection", "close")
                .build();
        var duration = Duration.ofMillis(remaining);
        try (var res =
            client
                .callTimeout(duration)
                .connectTimeout(duration)
                .readTimeout(duration)
                .build()
                .newCall(request)
                .execute()) {
          int status = res.code();
          if (status >= 300 && status < 400) {
            String location = res.header("location");
            if (location == null || location.isEmpty())
              throw new Failure(
                  "http-error", "HTTP " + status + " without Location header", current);
            if (hops >= max)
              throw new Failure("too-many-redirects", "Exceeded " + max + " redirects", current);
            var next = url.resolve(location);
            if (next == null)
              throw new Failure("http-error", "Invalid redirect target: " + location, current);
            url = validateUrl(next.toString(), opts.allowPrivateNetworks());
            continue;
          }
          if (!res.isSuccessful()) throw new Failure("http-error", "HTTP " + status, current);
          var type =
              res.header("Content-Type", "").split(";", 2)[0].strip().toLowerCase(Locale.ROOT);
          if (type.isEmpty()
              || allowed.stream().noneMatch(t -> type.startsWith(t.toLowerCase(Locale.ROOT))))
            throw new Failure(
                "unsupported-content-type",
                "Unsupported content-type: " + (type.isEmpty() ? "(none)" : type),
                current);
          byte[] data = Objects.requireNonNull(res.body()).byteStream().readNBytes(limit);
          return new Page(
              new String(data, java.nio.charset.StandardCharsets.UTF_8)
                  .replaceFirst("^\\uFEFF", ""),
              current);
        }
      } catch (Failure f) {
        throw f;
      } catch (InterruptedIOException interrupted) {
        throw new Failure("timeout", timeoutMessage, current);
      } catch (IOException e) {
        throw new Failure("fetch-failed", "Fetch failed: " + e.getClass().getSimpleName(), current);
      }
    }
  }
}
