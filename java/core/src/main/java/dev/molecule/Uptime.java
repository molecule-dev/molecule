package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.net.*;
import java.util.*;
import java.util.stream.*;
import okhttp3.HttpUrl;

public final class Uptime {
  public static final Map<String, Integer> LIMITS =
      Map.of(
          "maxUrlChars",
          2048,
          "minTimeoutMs",
          1000,
          "maxTimeoutMs",
          30000,
          "defaultTimeoutMs",
          10000,
          "maxExpectTextChars",
          256,
          "defaultDegradedLatencyMs",
          2000,
          "maxDegradedLatencyMs",
          30000,
          "maxRedirects",
          3,
          "maxBodyBytes",
          1000000);

  public enum Method {
    GET,
    HEAD
  }

  public enum Status {
    operational,
    degraded,
    down
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Spec(
      String url,
      Method method,
      int timeoutMs,
      Integer expectStatus,
      String expectText,
      int degradedLatencyMs) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Validation(boolean ok, Spec spec, String message) {
    public Spec require() {
      if (!ok) throw new IllegalArgumentException(message);
      return spec;
    }
  }

  public record Observation(
      String failure, Integer httpStatus, Boolean expectTextMatched, Long latencyMs) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Verdict(Status status, String message) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record TlsInfo(String subject, String issuer, String validTo, long daysRemaining) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Result(
      Status status,
      String checkedAt,
      String url,
      Method method,
      String finalUrl,
      Integer redirects,
      Integer httpStatus,
      Long latencyMs,
      TlsInfo tls,
      Map<String, String> headers,
      Integer bodyBytesRead,
      Boolean expectTextMatched,
      String message) {}

  public interface Provider {
    Result probe(Spec spec);
  }

  private final BondRegistry registry;

  public Uptime(BondRegistry registry) {
    this.registry = registry;
    registry.expectBond("uptime");
  }

  public void setProvider(Provider value) {
    registry.bond("uptime", value);
  }

  public boolean hasProvider() {
    return registry.isBonded("uptime");
  }

  public Provider getProvider() {
    return registry
        .get("uptime", Provider.class)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    new I18n(registry)
                        .t(
                            "uptime.error.noProvider",
                            null,
                            new I18n.Options(
                                "Uptime provider not configured. Call setProvider() first.",
                                null,
                                null))));
  }

  public Result probe(Spec spec) {
    return getProvider().probe(spec);
  }

  private static Validation fail(String message) {
    return new Validation(false, null, message);
  }

  private static boolean valid(Object n, int min, int max) {
    return n instanceof Number value
        && value.doubleValue() == value.intValue()
        && value.intValue() >= min
        && value.intValue() <= max;
  }

  public static Validation validateProbeSpec(Object input) {
    if (!(input instanceof Map<?, ?> raw))
      return fail("\"spec\" must be an object with a \"url\".");
    if (!(raw.get("url") instanceof String url) || url.isEmpty() || url.length() > 2048)
      return fail("\"url\" must be 1-2048 characters.");
    if (HttpUrl.parse(url) == null) return fail("\"url\" must be an absolute http(s) URL.");
    String method = raw.containsKey("method") ? Objects.toString(raw.get("method")) : "GET";
    if (!method.equals("GET") && !method.equals("HEAD"))
      return fail("\"method\" must be \"GET\" or \"HEAD\".");
    Object timeout = raw.containsKey("timeoutMs") ? raw.get("timeoutMs") : 10000;
    if (!valid(timeout, 1000, 30000))
      return fail("\"timeoutMs\" must be an integer from 1000 to 30000.");
    if (raw.containsKey("expectStatus") && !valid(raw.get("expectStatus"), 100, 599))
      return fail("\"expectStatus\" must be an integer from 100 to 599.");
    if (raw.containsKey("expectText")) {
      if (!(raw.get("expectText") instanceof String text) || text.isEmpty() || text.length() > 256)
        return fail("\"expectText\" must be 1-256 characters.");
      if (method.equals("HEAD"))
        return fail("\"expectText\" needs the body — HEAD carries none; use GET.");
    }
    Object degraded = raw.containsKey("degradedLatencyMs") ? raw.get("degradedLatencyMs") : 2000;
    if (!valid(degraded, 0, 30000))
      return fail("\"degradedLatencyMs\" must be an integer from 0 to 30000.");
    return new Validation(
        true,
        new Spec(
            url,
            Method.valueOf(method),
            ((Number) timeout).intValue(),
            raw.get("expectStatus") instanceof Number n ? n.intValue() : null,
            (String) raw.get("expectText"),
            ((Number) degraded).intValue()),
        null);
  }

  public static Verdict deriveProbeStatus(Observation obs, Spec spec) {
    if (obs.failure != null) return new Verdict(Status.down, obs.failure);
    if (obs.httpStatus == null) return new Verdict(Status.down, "No response arrived.");
    int code = obs.httpStatus;
    String message = null;
    Status status = Status.operational;
    if (spec.expectStatus != null) {
      if (spec.expectStatus != code) {
        status = Status.down;
        message = "\"expectStatus\" wanted " + spec.expectStatus + ", got " + code + ".";
      }
    } else if (code >= 300 && code <= 399) {
      status = Status.degraded;
      message = "Ended on a redirect status (" + code + ").";
    } else if (code < 200 || code > 299) {
      status = Status.down;
      message = "HTTP " + code + ".";
    }
    if (spec.expectText != null && Boolean.FALSE.equals(obs.expectTextMatched))
      return new Verdict(
          Status.down,
          "\"expectText\" not found in the first 1000000 bytes"
              + (message == null ? "" : " — " + message)
              + ".");
    if (status == Status.operational
        && obs.latencyMs != null
        && obs.latencyMs > spec.degradedLatencyMs)
      return new Verdict(
          Status.degraded,
          "Responded in "
              + obs.latencyMs
              + "ms (degraded threshold "
              + spec.degradedLatencyMs
              + "ms).");
    return new Verdict(status, message);
  }

  public record Address(String address, int family) {}

  private static int[] quad(String ip) {
    if (ip == null || !ip.matches("[0-9]{1,3}(?:\\.[0-9]{1,3}){3}")) return null;
    var values = Arrays.stream(ip.split("\\.")).mapToInt(Integer::parseInt).toArray();
    for (int value : values) if (value > 255) return null;
    return values;
  }

  public static boolean isPublicIpv4(String ip) {
    int[] q = quad(ip);
    if (q == null) return false;
    int a = q[0], b = q[1], c = q[2];
    return !(a == 0
        || a == 10
        || a == 127
        || a >= 224
        || a == 100 && b >= 64 && b <= 127
        || a == 169 && b == 254
        || a == 172 && b >= 16 && b <= 31
        || a == 192 && (b == 168 || b == 0 && (c == 0 || c == 2))
        || a == 198 && (b == 18 || b == 19 || b == 51 && c == 100)
        || a == 203 && b == 0 && c == 113);
  }

  private static List<Integer> groups(String text) {
    var values = new ArrayList<Integer>();
    if (text.isEmpty()) return values;
    String[] parts = text.split(":", -1);
    for (int i = 0; i < parts.length; i++) {
      String part = parts[i];
      if (part.contains(".") && i == parts.length - 1) {
        int[] bytes = quad(part);
        if (bytes == null) return null;
        for (int value : bytes) values.add(value);
      } else {
        if (!part.matches("[0-9A-Fa-f]{1,4}")) return null;
        int number = Integer.parseInt(part, 16);
        values.add(number >> 8);
        values.add(number & 255);
      }
    }
    return values;
  }

  public static int[] ipv6ToBytes(String address) {
    if (address == null || !address.contains(":")) return null;
    int split = address.indexOf("::");
    if (split >= 0 && address.indexOf("::", split + 1) >= 0) return null;
    var head = groups(split < 0 ? address : address.substring(0, split));
    var tail = groups(split < 0 ? "" : address.substring(split + 2));
    if (head == null
        || tail == null
        || (split < 0 ? head.size() != 16 : head.size() + tail.size() >= 16)) return null;
    int[] bytes = new int[16];
    for (int i = 0; i < head.size(); i++) bytes[i] = head.get(i);
    for (int i = 0; i < tail.size(); i++) bytes[16 - tail.size() + i] = tail.get(i);
    return bytes;
  }

  public static boolean isPublicIpv6(String ip) {
    int[] b = ipv6ToBytes(ip);
    if (b == null) return false;
    if (Arrays.stream(b, 0, 10).allMatch(n -> n == 0) && b[10] == 255 && b[11] == 255)
      return isPublicIpv4(b[12] + "." + b[13] + "." + b[14] + "." + b[15]);
    return (b[0] & 224) == 32
        && !(b[0] == 32
            && (b[1] == 2 || b[1] == 1 && (b[2] == 13 && b[3] == 184 || b[2] == 0 && b[3] <= 3)));
  }

  public static boolean isDialable(List<Address> addresses) {
    return addresses.stream()
        .allMatch(a -> a.family == 6 ? isPublicIpv6(a.address) : isPublicIpv4(a.address));
  }

  public static Optional<Address> resolvePublicAddress(String host) throws UnknownHostException {
    if (host == null || host.isBlank()) return Optional.empty();
    if (quad(host) != null)
      return isPublicIpv4(host) ? Optional.of(new Address(host, 4)) : Optional.empty();
    if (host.contains(":"))
      return isPublicIpv6(host) ? Optional.of(new Address(host, 6)) : Optional.empty();
    var all =
        Arrays.stream(InetAddress.getAllByName(host))
            .map(ip -> new Address(ip.getHostAddress(), ip instanceof Inet6Address ? 6 : 4))
            .toList();
    return isDialable(all) ? all.stream().findFirst() : Optional.empty();
  }
}
