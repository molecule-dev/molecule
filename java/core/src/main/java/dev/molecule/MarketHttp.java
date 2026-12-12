package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.math.BigDecimal;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

/** Common JSON transport for data feeds. Keep request credentials out of exceptions. */
final class MarketHttp {
  private static final ObjectMapper JSON = new ObjectMapper();
  private final Http http;
  private final String endpoint, name;
  private final int timeout;

  MarketHttp(BondRegistry registry, String endpoint, String name, int timeout) {
    this.http = new Http(registry);
    this.endpoint = endpoint;
    this.name = name;
    this.timeout = timeout;
  }

  static String number(double n) {
    return BigDecimal.valueOf(n).stripTrailingZeros().toPlainString();
  }

  static String encode(String v) {
    return URLEncoder.encode(v, StandardCharsets.UTF_8);
  }

  static String params(String... pairs) {
    var query = new StringJoiner("&");
    for (int i = 0; i < pairs.length; i += 2)
      if (pairs[i + 1] != null) query.add(encode(pairs[i]) + "=" + encode(pairs[i + 1]));
    return query.toString();
  }

  JsonNode get(String path, String params, Map<String, String> headers) {
    return get(path, params, headers, "manual");
  }

  JsonNode get(String path, String params, Map<String, String> headers, String redirect) {
    var h = new LinkedHashMap<String, String>();
    h.put("Accept", "application/json");
    h.putAll(headers);
    try {
      var reply =
          http.get(
              endpoint + path + (params.isEmpty() ? "" : "?" + params),
              Map.of(
                  "redirect",
                  redirect,
                  "timeout",
                  timeout,
                  "headers",
                  h,
                  "maxResponseBytes",
                  16777216,
                  "maxErrorBytes",
                  4096));
      if (reply.status() < 200 || reply.status() > 299) throw new Status(name, reply);
      if (reply.data() == null) throw new IllegalStateException(name + " returned invalid JSON");
      return JSON.valueToTree(reply.data());
    } catch (Http.Failure failure) {
      if (failure.response != null) throw new Status(name, failure.response);
      throw error(null);
    } catch (IOException failure) {
      throw error(null);
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      throw error(null);
    }
  }

  static final class Status extends IllegalStateException {
    private static final long serialVersionUID = 1L;
    final int status;
    final String retryAfter;

    Status(String provider, Http.Response response) {
      super(provider + " API request failed with status " + response.status());
      status = response.status();
      retryAfter =
          response.headers().entrySet().stream()
              .filter(e -> "retry-after".equalsIgnoreCase(e.getKey()))
              .map(Map.Entry::getValue)
              .findFirst()
              .orElse(null);
    }
  }

  private IllegalStateException error(Integer status) {
    return new IllegalStateException(
        name + " API request failed" + (status == null ? "" : " with status " + status));
  }
}
