package dev.molecule;

import static dev.molecule.MarketHttp.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Flights.*;
import java.io.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.regex.*;

public final class AmadeusFlights implements Flights.Provider {
  private static final Pattern DURATION = Pattern.compile("PT(?:(\\d+)H)?(?:(\\d+)M)?");
  private static final ObjectMapper JSON = new ObjectMapper();

  public record Config(
      String clientId,
      String clientSecret,
      String baseUrl,
      boolean useProduction,
      Integer timeout,
      Integer offerCacheSize) {
    @Override
    public String toString() {
      return "Amadeus flights [REDACTED]";
    }
  }

  public static final class Failure extends RuntimeException {
    @Serial private static final long serialVersionUID = 1L;
    public final String name;
    public final Integer status;
    public final Long retryAfterSeconds;
    public final String offerId;

    private Failure(
        String name, String message, Integer status, Long retryAfterSeconds, String offerId) {
      super(message);
      this.name = name;
      this.status = status;
      this.retryAfterSeconds = retryAfterSeconds;
      this.offerId = offerId;
    }
  }

  private final Config config;
  private final Clock clock;
  private final Http http;
  private final String base;
  private final LinkedHashMap<String, JsonNode> offers = new LinkedHashMap<>();
  private String token;
  private long expiresAt;

  public AmadeusFlights(BondRegistry registry, Config config, Clock clock) {
    this.config = config;
    this.clock = clock;
    http = new Http(registry);
    base =
        present(config.baseUrl())
            ? config.baseUrl()
            : config.useProduction() ? "https://api.amadeus.com" : "https://test.api.amadeus.com";
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  private static Failure upstream(int status) {
    return new Failure(
        "AmadeusUpstreamError",
        "Amadeus API request failed with status " + status,
        status,
        null,
        null);
  }

  static Long retryAfter(String header, Clock clock) {
    if (header == null || header.isBlank()) return null;
    var trimmed = header.strip();
    try {
      var seconds = Double.parseDouble(trimmed);
      if (Double.isFinite(seconds) && seconds >= 0) return (long) seconds;
    } catch (NumberFormatException ignored) {
      /* Also accepts RFC 7231 dates. */
    }
    try {
      return Math.max(
          0L,
          (ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME)
                      .toInstant()
                      .toEpochMilli()
                  - clock.millis()
                  + 999)
              / 1000);
    } catch (DateTimeException e) {
      return null;
    }
  }

  private synchronized String authorize() {
    long now = clock.millis();
    if (token != null && now < expiresAt) return token;
    if (!present(config.clientId()) || !present(config.clientSecret()))
      throw new Failure(
          "AmadeusMissingCredentialsError",
          "Amadeus provider is missing client credentials. Set AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET, or pass clientId/clientSecret to createProvider().",
          null,
          null,
          null);
    var result =
        call(
            "/v1/security/oauth2/token",
            params(
                "grant_type",
                "client_credentials",
                "client_id",
                config.clientId(),
                "client_secret",
                config.clientSecret()),
            true);
    token = result.required("access_token").textValue();
    expiresAt = now + Math.max(0, (result.path("expires_in").asLong() - 30) * 1000);
    return token;
  }

  private JsonNode call(String path, Object body, boolean auth) {
    var headers = new LinkedHashMap<String, String>();
    headers.put("Accept", "application/json");
    if (!auth) headers.put("Authorization", "Bearer " + authorize());
    var options = new LinkedHashMap<String, Object>();
    options.put("method", body == null ? "GET" : "POST");
    options.put("timeout", Objects.requireNonNullElse(config.timeout(), 15000));
    options.put("redirect", "manual");
    options.put("headers", headers);
    try {
      if (body != null) {
        headers.put(
            "Content-Type",
            auth ? "application/x-www-form-urlencoded" : "application/vnd.amadeus+json");
        options.put("body", auth ? body : JSON.writeValueAsString(body));
      }
      Http.Response reply;
      try {
        reply = http.request(base + path, options);
      } catch (Http.Failure e) {
        if (e.response == null) throw e;
        reply = e.response;
      }
      if (reply.status() == 429) {
        var after =
            reply.headers().entrySet().stream()
                .filter(e -> e.getKey().equalsIgnoreCase("retry-after"))
                .map(Map.Entry::getValue)
                .findFirst()
                .orElse(null);
        throw new Failure(
            "AmadeusRateLimitedError",
            auth
                ? "Amadeus OAuth token request rate limited (HTTP 429)"
                : "Amadeus API rate limit exceeded (HTTP 429)",
            null,
            retryAfter(after, clock),
            null);
      }
      if (reply.status() < 200 || reply.status() >= 300) throw upstream(reply.status());
      return reply.data() instanceof String s ? JSON.readTree(s) : JSON.valueToTree(reply.data());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static SegmentEndpoint endpoint(JsonNode node) {
    return new SegmentEndpoint(
        node.required("iataCode").textValue(),
        node.required("at").textValue(),
        node.path("terminal").textValue());
  }

  private static double total(JsonNode raw) {
    var price = raw.required("price");
    return Double.parseDouble(price.path("grandTotal").asText(price.path("total").asText()));
  }

  private static String currency(JsonNode raw) {
    return raw.at("/price/currency").textValue();
  }

  static FlightOffer map(JsonNode raw) {
    var segments = new ArrayList<Segment>();
    long minutes = 0;
    for (var it : raw.required("itineraries")) {
      var m = DURATION.matcher(it.path("duration").asText(""));
      if (m.matches()) {
        if (m.group(1) != null) minutes += Long.parseLong(m.group(1)) * 60;
        if (m.group(2) != null) minutes += Long.parseLong(m.group(2));
      }
      for (var s : it.required("segments"))
        segments.add(
            new Segment(
                endpoint(s.required("departure")),
                endpoint(s.required("arrival")),
                s.path("carrierCode").textValue(),
                s.path("number").textValue(),
                s.at("/aircraft/code").textValue(),
                s.path("duration").textValue()));
    }
    var duration =
        "PT"
            + (minutes >= 60 ? minutes / 60 + "H" : "")
            + (minutes == 0 || minutes % 60 != 0 ? minutes % 60 + "M" : "");
    return new FlightOffer(
        raw.required("id").textValue(), total(raw), currency(raw), segments, duration);
  }

  private static String cabin(JsonNode row) {
    var fares = row.path("fareDetailsBySegment");
    var first = fares.at("/0/cabin").asText("");
    for (var fare : fares) if (!fare.path("cabin").asText("").equals(first)) return null;
    return switch (first) {
      case "ECONOMY", "PREMIUM_ECONOMY", "BUSINESS", "FIRST" ->
          first.toLowerCase(Locale.ROOT).replace('_', '-');
      default -> null;
    };
  }

  private static List<TravelerPricing> travelers(JsonNode raw) {
    if (!raw.hasNonNull("travelerPricings")) return null;
    var result = new ArrayList<TravelerPricing>();
    for (var row : raw.get("travelerPricings")) {
      var type =
          switch (row.path("travelerType").asText("")) {
            case "CHILD" -> "child";
            case "HELD_INFANT" -> "held-infant";
            case "SEATED_INFANT" -> "seated-infant";
            default -> "adult";
          };
      result.add(
          new TravelerPricing(
              row.path("travelerId").textValue(),
              type,
              row.at("/price/total").asDouble(),
              cabin(row)));
    }
    return result;
  }

  private static String positive(Double value) {
    return value != null && value > 0 ? number(value) : null;
  }

  @Override
  public List<FlightOffer> searchFlights(SearchFlightsOptions o) {
    String query =
        params(
            "originLocationCode",
            o.origin(),
            "destinationLocationCode",
            o.destination(),
            "departureDate",
            o.departureDate(),
            "adults",
            number(Objects.requireNonNullElse(o.adults(), 1d)),
            "travelClass",
            Objects.requireNonNullElse(o.cabin(), "economy")
                .toUpperCase(Locale.ROOT)
                .replace('-', '_'),
            "nonStop",
            "false",
            "returnDate",
            present(o.returnDate()) ? o.returnDate() : null,
            "children",
            positive(o.children()),
            "infants",
            positive(o.infants()),
            "max",
            positive(o.maxResults()));
    var data = call("/v2/shopping/flight-offers?" + query, null, false).required("data");
    synchronized (offers) {
      int max = Math.max(0, Objects.requireNonNullElse(config.offerCacheSize(), 1000));
      for (var item : data) {
        offers.putLast(item.required("id").textValue(), item);
        while (offers.size() > max) offers.pollFirstEntry();
      }
    }
    return data.valueStream().map(AmadeusFlights::map).toList();
  }

  private JsonNode lookup(String id) {
    JsonNode offer;
    synchronized (offers) {
      offer = offers.get(id);
    }
    if (offer == null)
      throw new Failure(
          "AmadeusUnknownOfferError",
          "Amadeus offer '"
              + id
              + "' is not in the local cache. Call searchFlights() before getOffer()/priceOffer().",
          null,
          null,
          id);
    var result =
        call(
                "/v1/shopping/flight-offers/pricing",
                Map.of(
                    "data",
                    Map.of("type", "flight-offers-pricing", "flightOffers", List.of(offer))),
                false)
            .at("/data/flightOffers/0");
    if (result.isMissingNode() || result.isNull()) throw upstream(502);
    return result;
  }

  @Override
  public FlightOfferDetail getOffer(String id) {
    var raw = lookup(id);
    var baseOffer = map(raw);
    return new FlightOfferDetail(
        baseOffer.id(),
        baseOffer.price(),
        baseOffer.currency(),
        baseOffer.segments(),
        baseOffer.duration(),
        travelers(raw));
  }

  @Override
  public PricingResult priceOffer(String id) {
    var raw = lookup(id);
    return new PricingResult(id, total(raw), currency(raw), travelers(raw), clock.instant());
  }
}
