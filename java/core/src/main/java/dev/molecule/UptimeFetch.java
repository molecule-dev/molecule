package dev.molecule;

import dev.molecule.Uptime.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.cert.X509Certificate;
import java.time.*;
import java.time.format.DateTimeFormatterBuilder;
import java.util.*;
import javax.naming.InvalidNameException;
import javax.naming.ldap.LdapName;
import okhttp3.*;

/** Restrict every redirect hop to a vetted address and retain normal hostname verification. */
public final class UptimeFetch implements Uptime.Provider {
  private static final String AGENT = "molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)";
  private static final Set<Integer> REDIRECTS = Set.of(301, 302, 303, 307, 308);

  @FunctionalInterface
  public interface Resolver {
    Optional<InetAddress> resolve(String host) throws UnknownHostException;
  }

  private final boolean allowPrivate;
  private final String agent;
  private final Resolver resolver;

  public UptimeFetch() {
    this(false, AGENT, null);
  }

  public UptimeFetch(boolean allowPrivate, String userAgent) {
    this(allowPrivate, userAgent, null);
  }

  public UptimeFetch(boolean allowPrivate, String userAgent, Resolver resolver) {
    this.allowPrivate = allowPrivate;
    agent = Objects.requireNonNullElse(userAgent, AGENT);
    this.resolver = resolver;
  }

  private static String timestamp(Instant now) {
    return new DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(now);
  }

  private static String attr(String dn, String key) {
    try {
      for (var part : new LdapName(dn).getRdns())
        if (key.equalsIgnoreCase(part.getType())) return part.getValue().toString();
    } catch (InvalidNameException ignored) {
      return null;
    }
    return null;
  }

  private static TlsInfo tls(Response res) {
    var handshake = res.handshake();
    if (handshake == null
        || handshake.peerCertificates().isEmpty()
        || !(handshake.peerCertificates().getFirst() instanceof X509Certificate cert)) return null;
    var expiry = cert.getNotAfter().toInstant();
    return new TlsInfo(
        attr(cert.getSubjectX500Principal().getName(), "CN"),
        attr(cert.getIssuerX500Principal().getName(), "O"),
        timestamp(expiry),
        Math.floorDiv(expiry.toEpochMilli() - System.currentTimeMillis(), 86400000L));
  }

  private static Result failed(
      Spec spec, Method method, HttpUrl url, int redirects, String message) {
    return new Result(
        Status.down,
        timestamp(Instant.now()),
        spec.url(),
        method,
        redirects > 0 ? url.toString() : null,
        redirects > 0 ? redirects : null,
        null,
        null,
        null,
        null,
        null,
        null,
        message);
  }

  public Result probe(Spec spec) {
    var raw = new HashMap<String, Object>();
    raw.put("url", spec.url());
    raw.put("method", spec.method());
    raw.put("timeoutMs", spec.timeoutMs());
    raw.put("degradedLatencyMs", spec.degradedLatencyMs());
    if (spec.expectText() != null) raw.put("expectText", spec.expectText());
    if (spec.expectStatus() != null) raw.put("expectStatus", spec.expectStatus());
    Uptime.validateProbeSpec(raw).require();
    var current = HttpUrl.get(spec.url());
    Method method = spec.method();
    long start = System.nanoTime();
    String timedOut = "Timed out after " + spec.timeoutMs() + "ms.";
    for (int redirects = 0; ; redirects++) {
      String host = current.host();
      InetAddress ip = null;
      if (!allowPrivate) {
        try {
          if (resolver != null) {
            var resolved = resolver.resolve(host);
            if (resolved.isPresent()) {
              String addr = resolved.get().getHostAddress();
              if (!PageFetch.isPrivateAddress(addr)) ip = resolved.get();
            }
          } else {
            var address = Uptime.resolvePublicAddress(host);
            if (address.isPresent()) ip = InetAddress.getByName(address.get().address());
          }
        } catch (UnknownHostException ignored) {
          ip = null;
        }
        if (ip == null)
          return failed(
              spec,
              method,
              current,
              redirects,
              "\""
                  + (host.contains(":") ? "[" + host + "]" : host)
                  + "\" does not resolve to a public address — refused.");
      }
      long remaining = spec.timeoutMs() - Duration.ofNanos(System.nanoTime() - start).toMillis();
      if (remaining <= 0) return failed(spec, method, current, redirects, timedOut);
      var client =
          new OkHttpClient.Builder()
              .proxy(Proxy.NO_PROXY)
              .followRedirects(false)
              .followSslRedirects(false)
              .retryOnConnectionFailure(false)
              .callTimeout(Duration.ofMillis(remaining))
              .readTimeout(Duration.ofMillis(remaining))
              .connectTimeout(Duration.ofMillis(remaining));
      if (ip != null) {
        var pinned = List.of(ip);
        client.dns(ignored -> pinned);
      }
      var request =
          new Request.Builder()
              .url(current)
              .method(method.name(), null)
              .header("User-Agent", agent)
              .header("Connection", "close")
              .header("Accept", "*/*")
              .header("Accept-Encoding", "identity")
              .build();
      try (var response = client.build().newCall(request).execute()) {
        int status = response.code();
        var location = response.header("Location");
        if (REDIRECTS.contains(status)
            && location != null
            && !location.isEmpty()
            && redirects < 3) {
          var target = current.resolve(location);
          if (target == null) {
            String scheme = location.split(":", 2)[0];
            if (location.contains(":")
                && scheme.matches("[A-Za-z][A-Za-z0-9+.-]*")
                && !Set.of("http", "https").contains(scheme.toLowerCase(Locale.ROOT)))
              return failed(
                  spec,
                  method,
                  current,
                  redirects,
                  "Redirect to a non-http(s) URL ("
                      + scheme.toLowerCase(Locale.ROOT)
                      + ":) — refused.");
            return failed(
                spec,
                method,
                current,
                redirects,
                "Redirect to an invalid URL: \"" + location + "\".");
          }
          if (status == 303) method = Method.GET;
          current = target;
          continue;
        }
        byte[] bytes;
        try {
          bytes =
              response.body() == null
                  ? new byte[0]
                  : response.body().byteStream().readNBytes(1000000);
        } catch (IOException bodyError) {
          if (bodyError instanceof InterruptedIOException)
            return failed(spec, method, current, redirects, timedOut);
          return failed(
              spec,
              method,
              current,
              redirects,
              "Response body failed to read: "
                  + Objects.requireNonNullElse(bodyError.getMessage(), "IO error"));
        }
        long latency = Duration.ofNanos(System.nanoTime() - start).toMillis();
        var headers = new TreeMap<String, String>();
        for (String key : List.of("content-type", "server", "content-length", "location"))
          if (response.header(key) != null) headers.put(key, response.header(key));
        Boolean matched =
            spec.expectText() == null
                ? null
                : new String(bytes, StandardCharsets.UTF_8).contains(spec.expectText());
        var verdict =
            Uptime.deriveProbeStatus(new Observation(null, status, matched, latency), spec);
        return new Result(
            verdict.status(),
            timestamp(Instant.now()),
            spec.url(),
            method,
            redirects > 0 ? current.toString() : null,
            redirects,
            status,
            latency,
            tls(response),
            headers.isEmpty() ? null : headers,
            bytes.length,
            matched,
            verdict.message());
      } catch (IOException ex) {
        String message =
            ex instanceof InterruptedIOException
                ? timedOut
                : ex instanceof ConnectException
                    ? "ECONNREFUSED"
                    : ex instanceof UnknownHostException ? "ENOTFOUND" : ex.getMessage();
        return failed(spec, method, current, redirects, message);
      }
    }
  }
}
