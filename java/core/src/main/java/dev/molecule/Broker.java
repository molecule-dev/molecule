package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.net.URI;
import java.util.*;

/** Authenticated Molecule hosted services. The bearer key stays on the configured origin. */
public final class Broker {
  public static final String DEFAULT_URL = "https://api.molecule.dev/api/v1/services";
  private static final ObjectMapper JSON =
      new ObjectMapper()
          .setSerializationInclusion(JsonInclude.Include.NON_NULL)
          .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
          .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);
  private static final JsonNode SPECS = load();

  private static JsonNode load() {
    try (var in = Broker.class.getResourceAsStream("broker.json")) {
      return JSON.readTree(in);
    } catch (IOException e) {
      throw new ExceptionInInitializerError(e);
    }
  }

  public static final class Failure extends RuntimeException {
    @Serial private static final long serialVersionUID = 1L;
    public final int status;
    public final String errorKey;
    public final Long retryAfterSeconds;

    Failure(String message, int status, String errorKey) {
      this(message, status, errorKey, null);
    }

    Failure(String message, int status, String errorKey, Long retryAfterSeconds) {
      super(message);
      this.retryAfterSeconds = retryAfterSeconds;
      this.status = status;
      this.errorKey = errorKey;
    }
  }

  static Failure invalid(String text) {
    return new Failure(text, 400, "hostedServices.error.invalidInput");
  }

  static Failure large(String text) {
    return new Failure(text, 413, "hostedServices.error.inputTooLarge");
  }

  private final Http http;
  private final String key, base;
  private final Integer timeout;

  public Broker(Http http, String key, String url, Integer timeout) {
    this(http, key, url, timeout, false);
  }

  public static Broker restricted(Http http, String key, String url, Integer timeout) {
    return new Broker(http, key, url, timeout, true);
  }

  private Broker(Http http, String key, String url, Integer timeout, boolean restricted) {
    this.http = http;
    this.key = key;
    this.timeout = timeout;
    String raw = Objects.requireNonNullElse(url, DEFAULT_URL);
    base = raw.replaceFirst("/+$", "");
    URI uri;
    try {
      uri = URI.create(base);
      if (uri.getHost() == null) throw new IllegalArgumentException();
    } catch (IllegalArgumentException ex) {
      if (restricted)
        throw new IllegalArgumentException("MOLECULE_SERVICES_URL must be an absolute HTTPS URL.");
      throw new IllegalArgumentException(
          "Invalid MOLECULE_SERVICES_URL \""
              + raw
              + "\" — it must be an absolute https URL (default "
              + DEFAULT_URL
              + ").");
    }
    if (uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null)
      throw new IllegalArgumentException(
          "An HTTP(S) base URL without credentials or a query is required");
    String host = uri.getHost().toLowerCase(Locale.ROOT);
    if (!"https".equalsIgnoreCase(uri.getScheme())
        && !("http".equalsIgnoreCase(uri.getScheme()) && privateHost(host))) {
      if (restricted)
        throw new IllegalArgumentException(
            "MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint.");
      throw new IllegalArgumentException(
          "MOLECULE_SERVICES_URL \""
              + raw
              + "\" must use https: the project API key is sent as a Bearer token on every request and must not cross the public internet in cleartext. Point it at "
              + DEFAULT_URL
              + " or a private https endpoint; only loopback and private-network (RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app reaching its own platform.");
    }
  }

  private static boolean privateHost(String host) {
    if (host.equals("localhost") || host.equals("[::1]") || host.endsWith(".docker.internal"))
      return true;
    if (!host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) return false;
    int[] parts = Arrays.stream(host.split("\\.")).mapToInt(Integer::parseInt).toArray();
    return parts[0] == 127
        || parts[0] == 10
        || parts[0] == 172 && parts[1] >= 16 && parts[1] <= 31
        || parts[0] == 192 && parts[1] == 168;
  }

  static String hint(String name, int status) {
    return SPECS.path(name).path("hints").path("" + status).asText("");
  }

  static Map<String, Object> fields(Object input) {
    return JSON.convertValue(
        input, new com.fasterxml.jackson.core.type.TypeReference<Map<String, Object>>() {});
  }

  static <T> T decode(JsonNode value, Class<T> target) {
    return JSON.convertValue(value, target);
  }

  static List<String> choices(String name, String field) {
    return List.of(decode(SPECS.required(name).required("limits").required(field), String[].class));
  }

  static int limit(String name, String field) {
    return SPECS.required(name).required("limits").required(field).intValue();
  }

  boolean hasKey() {
    return key != null && !key.isEmpty();
  }

  JsonNode post(String name, String path, Object payload, int ms) {
    if (key == null || key.isEmpty())
      throw new Failure(
          "MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env.",
          401,
          "hostedServices.error.tokenInvalid");
    boolean bounded =
        Set.of("ocr", "document-text", "ai-embeddings", "ai-summarization").contains(name);
    Http.Response response;
    try {
      response =
          http.post(
              base + "/" + path,
              JSON.valueToTree(payload),
              Map.of(
                  "headers",
                  Map.of("authorization", "Bearer " + key, "content-type", "application/json"),
                  "timeout",
                  timeout == null ? ms : timeout,
                  "responseType",
                  "text",
                  "redirect",
                  "manual",
                  "maxResponseBytes",
                  bounded ? (name.equals("ai-embeddings") ? 64000000 : 8388608) : 0,
                  "maxErrorBytes",
                  bounded ? 8192 : 0));
    } catch (Http.Failure e) {
      if (e.response == null && name.equals("moderation"))
        throw new Failure("The hosted moderation request failed.", 502, null);
      if (e.response == null && bounded) throw failure(name, 502, JSON.createObjectNode(), null);
      if (e.response == null) throw new UncheckedIOException(e);
      response = e.response;
    } catch (IOException e) {
      if (name.equals("moderation"))
        throw new Failure("The hosted moderation request failed.", 502, null);
      if (bounded) throw failure(name, 502, JSON.createObjectNode(), null);
      throw new UncheckedIOException(e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
    int status = response.status();
    var text = (String) response.data();
    if (name.equals("moderation")) {
      JsonNode data;
      try {
        data = JSON.readTree(text);
      } catch (IOException malformed) {
        data = JSON.nullNode();
      }
      if (status < 200 || status >= 300) {
        String code =
            data.hasNonNull("errorKey")
                ? data.get("errorKey").asText()
                : data.path("code").asText("");
        var hint = hint(name, status);
        throw new Failure(
            hint.isEmpty() ? "The hosted moderation service returned HTTP " + status + "." : hint,
            status,
            KEYS.contains(code) ? code : null,
            retrySeconds(response.headers().get("retry-after")));
      }
      if (!data.isObject())
        throw new Failure("The hosted moderation response must be an object.", 502, null);
      return data;
    }
    if (name.equals("ai-translation") && (status < 200 || status >= 300)) {
      JsonNode error;
      try {
        error = JSON.readTree(text);
      } catch (IOException malformed) {
        error = JSON.createObjectNode();
      }
      String reason =
          error
              .path("error")
              .asText(
                  text.isEmpty() ? "no details" : text.substring(0, Math.min(200, text.length())));
      throw new Failure(
          "molecule.dev translation error (" + status + "): " + reason,
          status,
          error.path("errorKey").textValue());
    }
    if (bounded) {
      boolean success = status >= 200 && status < 300;
      JsonNode result;
      try {
        result = JSON.readTree(text);
        if (result.isMissingNode()) throw new IOException("Missing response");
      } catch (IOException ex) {
        result = JSON.createObjectNode();
        if (success) throw failure(name, 502, result, null);
      }
      if (!success) throw failure(name, status, result, response.headers().get("retry-after"));
      return result;
    }
    JsonNode data;
    try {
      data = text.isEmpty() ? JSON.createObjectNode() : JSON.readTree(text);
      if (data.isMissingNode()) throw new IOException("Missing response");
    } catch (IOException ex) {
      throw new Failure("molecule.dev returned " + status + " with a non-JSON body.", status, null);
    }
    if (status < 200 || status >= 300) {
      String hint = hint(name, status);
      throw new Failure(
          "molecule.dev "
              + path
              + " failed ("
              + status
              + "): "
              + data.path("error").asText("error")
              + (hint.isEmpty() ? "" : " " + hint),
          status,
          data.path("errorKey").textValue());
    }
    return data;
  }

  public Geolocation.Provider geolocation() {
    return new Geolocation.Provider() {
      private List<Geolocation.GeoResult> call(String path, Object body) {
        return List.of(
            JSON.convertValue(
                post("geolocation", "geocoding/" + path, body, 15000),
                Geolocation.GeoResult[].class));
      }

      public List<Geolocation.GeoResult> geocode(String address) {
        if (address == null || address.isBlank())
          throw invalid("The address must be non-empty text.");
        if (address.length() > limit("geolocation", "maxAddressChars"))
          throw large(
              "The address is " + address.length() + " characters. " + hint("geolocation", 413));
        return call("geocode", Map.of("address", address));
      }

      public List<Geolocation.GeoResult> reverseGeocode(Double lat, Double lng) {
        if (lat == null || !Double.isFinite(lat) || Math.abs(lat) > 90)
          throw invalid("\"lat\" must be a number between -90 and 90.");
        if (lng == null || !Double.isFinite(lng) || Math.abs(lng) > 180)
          throw invalid("\"lng\" must be a number between -180 and 180.");
        return call("reverse", Map.of("lat", lat, "lng", lng));
      }

      public Double distance(Geolocation.LatLng from, Geolocation.LatLng to, String unit) {
        double lat = (to.lat() - from.lat()) * Math.PI / 180,
            lng = (to.lng() - from.lng()) * Math.PI / 180;
        double a =
            Math.sin(lat / 2) * Math.sin(lat / 2)
                + Math.cos(from.lat() * Math.PI / 180)
                    * Math.cos(to.lat() * Math.PI / 180)
                    * Math.sin(lng / 2)
                    * Math.sin(lng / 2);
        double km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return "mi".equals(unit) ? km * 0.621371 : km;
      }
    };
  }

  public Decisions.Provider decisions() {
    return new Decisions.Provider() {
      public String name() {
        return "molecule";
      }

      public Decisions.Result decide(Decisions.Input input) {
        int n = input.questions() == null ? 0 : input.questions().size();
        if (n == 0) throw invalid("\"questions\" must be a non-empty object keyed by question id.");
        int questions = limit("ai-decisions", "maxQuestions"),
            size = limit("ai-decisions", "maxStateChars");
        if (n > questions)
          throw large(
              n
                  + " questions is over the limit of "
                  + questions
                  + ". "
                  + hint("ai-decisions", 413));
        if (input.state() != null
            && input.state().isTextual()
            && input.state().asText().length() > size)
          throw large(
              "The state is "
                  + input.state().asText().length()
                  + " characters; the limit is "
                  + size
                  + ".");
        var body = (com.fasterxml.jackson.databind.node.ObjectNode) JSON.valueToTree(input);
        body.remove("model");
        return JSON.convertValue(
            post("ai-decisions", "ai-decisions/decide", body, 30000), Decisions.Result.class);
      }
    };
  }

  public WebSearch.Provider webSearch() {
    return new WebSearch.Provider() {
      public String name() {
        return "molecule";
      }

      public WebSearch.Result search(String query, WebSearch.Options options) {
        if (query.length() > limit("web-search", "maxQueryChars"))
          throw large("The query is " + query.length() + " characters. " + hint("web-search", 413));
        var body = JSON.createObjectNode().put("query", query);
        if (options != null) {
          if (options.count() != null) body.put("count", options.count());
          if (options.country() != null && !options.country().isEmpty())
            body.put("country", options.country());
          if (options.searchLang() != null && !options.searchLang().isEmpty())
            body.put("searchLang", options.searchLang());
        }
        return JSON.convertValue(
            post("web-search", "web-search/search", body, 15000), WebSearch.Result.class);
      }
    };
  }

  private static final Set<String> KEYS =
      Set.of(
          "hostedServices.error.invalidInput",
          "hostedServices.error.inputTooLarge",
          "hostedServices.error.tokenInvalid",
          "hostedServices.error.invalidResponse",
          "broker.error.budgetExceeded",
          "broker.error.rateLimited",
          "broker.error.disabled",
          "broker.error.scopeInsufficient");

  static Failure failure(String name, int status, JsonNode data, String retry) {
    var hint = hint(name, status);
    String key = null;
    for (String prop : List.of("errorKey", "code")) {
      String value = data.path(prop).asText("");
      if (KEYS.contains(value)
          || value.equals(
              !name.equals("ai-summarization")
                  ? "broker.error.capacityPaused"
                  : "hostedServices.error.allowance")) {
        key = value;
        break;
      }
    }
    return new Failure(
        hint.isEmpty()
            ? "The hosted "
                + (name.equals("document-text") ? "pdf" : name.replaceFirst("^ai-", ""))
                + " service returned HTTP "
                + status
                + "."
            : hint,
        status,
        key,
        retrySeconds(retry));
  }

  private static Long retrySeconds(String raw) {
    if (raw == null || raw.isBlank()) return null;
    try {
      double s = Double.parseDouble(raw);
      return Double.isFinite(s) && s >= 0 ? (long) Math.ceil(s) : null;
    } catch (NumberFormatException e) {
      try {
        long ms =
            java.time.ZonedDateTime.parse(
                        raw, java.time.format.DateTimeFormatter.RFC_1123_DATE_TIME)
                    .toInstant()
                    .toEpochMilli()
                - System.currentTimeMillis();
        return Math.max(0L, Math.ceilDiv(ms, 1000));
      } catch (java.time.DateTimeException invalid) {
        return null;
      }
    }
  }
}
