package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.time.*;
import java.util.*;

public final class AmadeusClient {
  private static final ObjectMapper JSON = new ObjectMapper();

  public record Config(
      String clientId,
      String clientSecret,
      String baseUrl,
      boolean useProduction,
      Integer timeout,
      Integer tokenSkewSeconds) {
    @Override
    public String toString() {
      return "Amadeus settings [REDACTED]";
    }
  }

  public static final class Failure extends RuntimeException {
    @Serial private static final long serialVersionUID = 1L;
    public final String code, name;
    public final Integer status;

    Failure(String message, String code, String name, Integer status) {
      super(message);
      this.code = code;
      this.name = name;
      this.status = status;
    }
  }

  private final Config config;
  private final Clock clock;
  private final Http http;
  private final String base;
  private final boolean travel;
  private String token;
  private long expiresAt;

  AmadeusClient(BondRegistry registry, Config config, Clock clock, boolean travel) {
    this.config = config;
    this.clock = clock;
    this.travel = travel;
    http = new Http(registry);
    base =
        present(config.baseUrl())
            ? config.baseUrl()
            : config.useProduction() ? "https://api.amadeus.com" : "https://test.api.amadeus.com";
  }

  static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  static String text(JsonNode node) {
    return present(node.textValue()) ? node.textValue() : null;
  }

  static Double numeric(JsonNode value) {
    return value.isNumber() ? value.doubleValue() : null;
  }

  static Double parse(JsonNode node) {
    if (node.isNumber()) return node.doubleValue();
    var val = text(node);
    if (val == null) return null;
    try {
      double n = val.isBlank() ? 0 : Double.parseDouble(val);
      return Double.isFinite(n) ? n : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  static String optional(Double value) {
    return value == null ? null : MarketHttp.number(value);
  }

  private Failure mint(String msg, Integer status) {
    return new Failure(
        msg,
        travel ? null : "TOKEN_MINT_FAILED",
        travel ? "AmadeusTravelTokenMintError" : "Error",
        travel ? status : null);
  }

  static Failure hotelError(String msg) {
    return new Failure(msg, "UPSTREAM_ERROR", "Error", null);
  }

  static Failure upstream(int status, String detail) {
    return new Failure(
        "Amadeus API request failed with status " + status + (present(detail) ? ": " + detail : ""),
        null,
        "AmadeusTravelUpstreamError",
        status);
  }

  synchronized String authorize() {
    long now = clock.millis();
    if (token != null && now < expiresAt) return token;
    if (!present(config.clientId()) || !present(config.clientSecret()))
      throw new Failure(
          (travel
                  ? "Amadeus travel provider is missing client credentials."
                  : "Amadeus credentials not configured.")
              + " Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().",
          travel ? null : "MISSING_CREDENTIALS",
          travel ? "AmadeusTravelMissingCredentialsError" : "Error",
          null);
    var result =
        call(
            "/v1/security/oauth2/token",
            MarketHttp.params(
                "grant_type",
                "client_credentials",
                "client_id",
                config.clientId(),
                "client_secret",
                config.clientSecret()),
            null);
    token = text(result.path("access_token"));
    if (token == null) throw mint("Amadeus token mint returned no access_token", null);
    expiresAt =
        now
            + (result.path("expires_in").asLong()
                    - Objects.requireNonNullElse(config.tokenSkewSeconds(), 30))
                * 1000;
    return token;
  }

  JsonNode call(String path, String params, String bearer) {
    boolean auth = bearer == null;
    var headers = new LinkedHashMap<String, String>();
    headers.put("Accept", "application/json");
    var options = new LinkedHashMap<String, Object>();
    options.put("method", auth ? "POST" : "GET");
    options.put("timeout", Objects.requireNonNullElse(config.timeout(), travel ? 15000 : 10000));
    options.put("redirect", "manual");
    options.put("headers", headers);
    if (auth) {
      headers.put("Content-Type", "application/x-www-form-urlencoded");
      options.put("body", params);
    } else headers.put("Authorization", "Bearer " + bearer);
    try {
      Http.Response reply;
      try {
        reply = http.request(base + path + (auth || params.isEmpty() ? "" : "?" + params), options);
      } catch (Http.Failure e) {
        if (e.response == null) throw e;
        reply = e.response;
      }
      int status = reply.status();
      boolean ok = status >= 200 && status < 300;
      if (!ok && auth) throw mint("Amadeus token mint failed with status " + status, status);
      JsonNode data;
      try {
        data = reply.data() instanceof String s ? JSON.readTree(s) : JSON.valueToTree(reply.data());
      } catch (IOException e) {
        if (ok) throw e;
        data = JSON.createObjectNode();
      }
      var error = data.at("/errors/0");
      String detail = error.path("detail").asText(error.path("title").textValue());
      if (!ok) {
        if (travel) throw upstream(status, detail);
        throw hotelError(
            "Amadeus request to "
                + path
                + " failed with status "
                + status
                + (present(detail) ? ": " + detail : ""));
      }
      if (!error.isMissingNode()) {
        if (auth)
          throw mint(
              "Amadeus token mint failed: "
                  + Objects.requireNonNullElse(detail, "Token mint rejected"),
              null);
        detail = Objects.requireNonNullElse(detail, "Unknown Amadeus error");
        if (travel) throw upstream(error.path("status").asInt(502), detail);
        throw hotelError("Amadeus rejected the request: " + detail);
      }
      return data;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }
}
