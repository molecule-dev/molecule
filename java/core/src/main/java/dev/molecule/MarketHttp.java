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
    var h = new LinkedHashMap<String, String>();
    h.put("Accept", "application/json");
    h.putAll(headers);
    try {
      var reply =
          http.get(
              endpoint + path + (params.isEmpty() ? "" : "?" + params),
              Map.of(
                  "timeout",
                  timeout,
                  "headers",
                  h,
                  "maxResponseBytes",
                  16777216,
                  "maxErrorBytes",
                  4096));
      if (reply.status() < 200 || reply.status() > 299) throw error(reply.status());
      if (reply.data() == null) throw new IllegalStateException(name + " returned invalid JSON");
      return JSON.valueToTree(reply.data());
    } catch (Http.Failure failure) {
      if (failure.response != null) throw error(failure.response.status());
      throw error(null);
    } catch (IOException failure) {
      throw error(null);
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      throw error(null);
    }
  }

  private IllegalStateException error(Integer status) {
    return new IllegalStateException(
        name + " API request failed" + (status == null ? "" : " with status " + status));
  }
}
