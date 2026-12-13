package dev.molecule;

import static java.nio.charset.StandardCharsets.UTF_8;

import com.fasterxml.jackson.databind.*;
import dev.molecule.MessagingChannel.*;
import java.io.*;
import java.security.*;
import java.time.*;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.SecretKeySpec;

abstract class ChannelTransport implements MessagingChannel.Provider {
  static final ObjectMapper JSON = new ObjectMapper();
  final Clock clock;
  final String token, secret;
  private final Http http;
  private final String label;

  ChannelTransport(BondRegistry registry, Clock clock, String name, String token, String secret) {
    this.clock = Objects.requireNonNull(clock);
    this.http = new Http(registry);
    this.label = name;
    this.token = token;
    this.secret = secret;
  }

  public String name() {
    return label.toLowerCase(Locale.ROOT);
  }

  public Features listSupportedFeatures() {
    return new Features(true, true, true, true, true);
  }

  static boolean has(String text) {
    return text != null && !text.isEmpty();
  }

  static boolean some(List<?> items) {
    return items != null && !items.isEmpty();
  }

  static String header(Map<String, String> headers, String key) {
    for (var e : headers.entrySet()) if (e.getKey().equalsIgnoreCase(key)) return e.getValue();
    return null;
  }

  static boolean equal(String a, String b) {
    return a != null && b != null && MessageDigest.isEqual(a.getBytes(UTF_8), b.getBytes(UTF_8));
  }

  String mac(String prefix, byte[] body) {
    try {
      var mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(secret.getBytes(UTF_8), "HmacSHA256"));
      mac.update(prefix.getBytes(UTF_8));
      return HexFormat.of().formatHex(mac.doFinal(body));
    } catch (GeneralSecurityException invalid) {
      throw new IllegalStateException(invalid);
    }
  }

  String now() {
    return JsonOutput.iso(clock.instant());
  }

  String seconds(String raw) {
    try {
      double value = Double.parseDouble(raw);
      if (Double.isFinite(value))
        return JsonOutput.iso(Instant.ofEpochMilli((long) (value * 1000)));
    } catch (NumberFormatException ignored) {
      /* Missing platform time defaults to delivery time. */
    }
    return now();
  }

  JsonNode post(String url, String authorization, Object body) throws IOException {
    var headers = new LinkedHashMap<String, String>();
    headers.put("Content-Type", "application/json");
    if (authorization != null) headers.put("Authorization", authorization);
    Http.Response response;
    try {
      response =
          http.post(
              url,
              body,
              Map.of(
                  "headers",
                  headers,
                  "redirect",
                  "manual",
                  "timeout",
                  10000,
                  "maxResponseBytes",
                  4194304,
                  "maxErrorBytes",
                  4096));
    } catch (Http.Failure failure) {
      if (failure.response == null) throw failed();
      response = failure.response;
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      throw failed();
    } catch (IOException | RuntimeException e) {
      throw failed();
    }
    if (response.status() < 200 || response.status() > 299)
      throw new IOException(label + " channel request returned HTTP " + response.status() + ".");
    JsonNode result = JSON.valueToTree(response.data());
    if (result.isTextual()) throw new IOException(label + " channel returned invalid JSON.");
    if (!result.isObject()) throw new IOException(label + " channel returned an invalid response.");
    return result;
  }

  private IOException failed() {
    return new IOException(label + " channel request failed (Error).");
  }
}
