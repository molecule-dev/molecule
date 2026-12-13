package dev.molecule;

import static dev.molecule.MarketHttp.number;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Geolocation.*;
import java.time.*;
import java.util.*;

public final class GeoFeeds implements Geolocation.Provider {
  public enum Service {
    GOOGLE("Google Maps", "https://maps.googleapis.com"),
    MAPBOX("Mapbox", "https://api.mapbox.com"),
    NOMINATIM("Nominatim", "https://nominatim.openstreetmap.org"),
    PHOTON("Photon", "https://photon.komoot.io");
    private final String name, url;

    Service(String name, String url) {
      this.name = name;
      this.url = url;
    }
  }

  public record Config(
      String baseUrl,
      String language,
      String region,
      String country,
      List<String> countryCodes,
      String userAgent,
      String email,
      Integer limit,
      Integer timeout,
      String credential) {
    @Override
    public String toString() {
      return "Geolocation provider configuration [REDACTED]";
    }
  }

  private final MarketHttp transport;
  private final Config config;
  private final Service service;
  private final int limit;
  private final Clock clock;

  public GeoFeeds(BondRegistry registry, Service service, Config config, Clock clock) {
    this.config = config;
    this.clock = clock;
    this.service = service;
    var endpoint = Objects.requireNonNullElse(config.baseUrl(), service.url);
    if (service == Service.GOOGLE)
      endpoint = java.net.URI.create(endpoint).resolve("/").toString().replaceFirst("/$", "");
    if (service == Service.PHOTON) endpoint = endpoint.replaceFirst("/+$", "");
    transport =
        new MarketHttp(
            registry, endpoint, service.name, Objects.requireNonNullElse(config.timeout(), 10000));
    int max = Objects.requireNonNullElse(config.limit(), 10);
    limit = service == Service.PHOTON ? Math.clamp(max, 1, 50) : max;
  }

  private static boolean present(String s) {
    return s != null && !s.isEmpty();
  }

  private static String upper(String s) {
    return s == null ? null : s.toUpperCase(Locale.ROOT);
  }

  private static String first(String... choices) {
    for (var s : choices) if (s != null) return s;
    return null;
  }

  private static String join(String sep, String... items) {
    var out = new StringJoiner(sep);
    for (var s : items) if (present(s)) out.add(s);
    return out.toString();
  }

  private static String text(JsonNode n, String key) {
    return n.path(key).textValue();
  }

  private static String value(JsonNode n, String key) {
    var v = n.path(key);
    if (v.isArray()) {
      for (var item : v) if (present(item.textValue())) return item.textValue();
    }
    return present(v.textValue()) ? v.textValue() : null;
  }

  private static Double numeric(JsonNode value) {
    if (value.isMissingNode()) return null;
    var v = value.isNull() ? 0 : value.asDouble(Double.NaN);
    return Double.isFinite(v) ? v : null;
  }

  private static String googleComponent(JsonNode rows, String type, boolean abbreviated) {
    for (var row : rows)
      for (var t : row.path("types"))
        if (type.equals(t.asText())) return text(row, abbreviated ? "short_name" : "long_name");
    return null;
  }

  private static String longName(JsonNode rows, String type) {
    return googleComponent(rows, type, false);
  }

  private static LatLng point(JsonNode p) {
    return new LatLng(p.path("lat").doubleValue(), p.path("lng").doubleValue());
  }

  private static GeoResult google(JsonNode r) {
    var a = r.path("address_components");
    var c =
        new AddressComponents(
            longName(a, "street_number"),
            longName(a, "route"),
            first(longName(a, "locality"), longName(a, "sublocality_level_1")),
            longName(a, "administrative_area_level_1"),
            googleComponent(a, "administrative_area_level_1", true),
            longName(a, "country"),
            googleComponent(a, "country", true),
            longName(a, "postal_code"),
            longName(a, "administrative_area_level_2"),
            longName(a, "neighborhood"));
    var g = r.path("geometry");
    var b = g.hasNonNull("bounds") ? g.get("bounds") : g.path("viewport");
    var location = point(g.path("location"));
    return new GeoResult(
        location.lat(),
        location.lng(),
        text(r, "formatted_address"),
        c,
        text(r, "place_id"),
        b.isObject() ? new Bounds(point(b.path("northeast")), point(b.path("southwest"))) : null);
  }

  private static String name(JsonNode c, String field) {
    return text(c.path(field), "name");
  }

  private static GeoResult mapbox(JsonNode r) {
    var p = r.path("properties");
    var a = p.path("context");
    var addr = a.path("address");
    var c =
        new AddressComponents(
            first(text(addr, "address_number"), text(addr, "street_number")),
            first(name(a, "street"), name(a, "address")),
            name(a, "place"),
            name(a, "region"),
            text(a.path("region"), "region_code"),
            name(a, "country"),
            upper(text(a.path("country"), "country_code")),
            name(a, "postcode"),
            name(a, "district"),
            name(a, "neighborhood"));
    var b = r.path("bbox");
    return new GeoResult(
        numeric(r.at("/geometry/coordinates/1")),
        numeric(r.at("/geometry/coordinates/0")),
        first(text(p, "full_address"), text(p, "place_formatted"), text(p, "name")),
        c,
        text(p, "mapbox_id"),
        b.isArray()
            ? new Bounds(
                new LatLng(numeric(b.path(3)), numeric(b.path(2))),
                new LatLng(numeric(b.path(1)), numeric(b.path(0))))
            : null);
  }

  private static GeoResult nominatim(JsonNode r) {
    var a = r.path("address");
    var code = a.path("ISO3166-2-lvl4").asText("").split("-", -1);
    var c =
        new AddressComponents(
            text(a, "house_number"),
            text(a, "road"),
            first(text(a, "city"), text(a, "town"), text(a, "village"), text(a, "municipality")),
            text(a, "state"),
            code.length > 1 ? code[1] : null,
            text(a, "country"),
            upper(text(a, "country_code")),
            text(a, "postcode"),
            text(a, "county"),
            first(text(a, "neighbourhood"), text(a, "suburb")));
    var b = r.path("boundingbox");
    return new GeoResult(
        numeric(r.path("lat")),
        numeric(r.path("lon")),
        text(r, "display_name"),
        c,
        r.path("place_id").asText(),
        b.isArray()
            ? new Bounds(
                new LatLng(numeric(b.path(1)), numeric(b.path(3))),
                new LatLng(numeric(b.path(0)), numeric(b.path(2))))
            : null);
  }

  private static GeoResult photon(JsonNode r) {
    var lat = numeric(r.at("/geometry/coordinates/1"));
    var lng = numeric(r.at("/geometry/coordinates/0"));
    if (lat == null || lng == null) return null;
    var p = r.path("properties");
    var c =
        new AddressComponents(
            value(p, "housenumber"),
            value(p, "street"),
            value(p, "city"),
            value(p, "state"),
            null,
            value(p, "country"),
            upper(value(p, "countrycode")),
            value(p, "postcode"),
            value(p, "county"),
            value(p, "district"));
    var line = join(" ", c.streetNumber(), c.street());
    var name = value(p, "name");
    var address =
        join(", ", line.equals(name) ? null : name, line, c.city(), c.state(), c.country());
    var osm = numeric(p.path("osm_id"));
    var type = value(p, "osm_type");
    var place =
        osm != null && type != null
            ? "photon:" + type.toLowerCase(Locale.ROOT) + number(osm)
            : null;
    var b = p.path("extent");
    Bounds bounds = null;
    if (b.isArray() && b.size() == 4 && b.valueStream().allMatch(n -> numeric(n) != null))
      bounds =
          new Bounds(
              new LatLng(numeric(b.path(1)), numeric(b.path(2))),
              new LatLng(numeric(b.path(3)), numeric(b.path(0))));
    return new GeoResult(lat, lng, address, c, place, bounds);
  }

  private static void set(Map<String, String> p, String key, String value) {
    if (present(value)) p.put(key, value);
  }

  private Map<String, String> params() {
    var p = new LinkedHashMap<String, String>();
    switch (service) {
      case GOOGLE -> {
        if (!present(config.credential()))
          throw new IllegalStateException(
              "GOOGLE_MAPS_API_KEY environment variable is required for the Google geolocation provider.");
        p.put("key", config.credential());
        set(p, "language", config.language());
        set(p, "region", config.region());
      }
      case NOMINATIM -> {
        p.put("format", "jsonv2");
        p.put("addressdetails", "1");
        set(p, "accept-language", config.language());
        set(p, "email", config.email());
      }
      case PHOTON -> set(p, "lang", config.language());
      case MAPBOX -> {
        if (!present(config.credential()))
          throw new IllegalStateException(
              "MAPBOX_ACCESS_TOKEN environment variable is required for the Mapbox geolocation provider.");
      }
    }
    return p;
  }

  private JsonNode fetch(String path, Map<String, String> p) {
    var query = new StringJoiner("&");
    p.forEach((key, v) -> query.add(MarketHttp.encode(key) + "=" + MarketHttp.encode(v)));
    var result =
        transport.get(
            path,
            query.toString(),
            service == Service.NOMINATIM
                ? Map.of(
                    "User-Agent", Objects.requireNonNullElse(config.userAgent(), "molecule-app"))
                : Map.of());
    if (service == Service.GOOGLE) {
      var status = result.path("status").asText("undefined");
      String type =
          path.contains("/timezone/")
              ? "Timezone"
              : path.contains("autocomplete") ? "Places Autocomplete" : "Geocoding";
      if (!status.equals("OK") && (!status.equals("ZERO_RESULTS") || type.equals("Timezone")))
        throw new IllegalStateException(
            "Google "
                + type
                + " API error: "
                + status
                + " — "
                + result.path("error_message").asText("Unknown error"));
    }
    return result;
  }

  private static void countries(Map<String, String> p, List<String> countries) {
    if (countries != null && !countries.isEmpty())
      p.put("countrycodes", String.join(",", countries).toLowerCase(Locale.ROOT));
  }

  private List<GeoResult> decode(JsonNode data, boolean reverse, List<String> countries) {
    if (service == Service.NOMINATIM && reverse)
      return data.has("error") ? List.of() : List.of(nominatim(data));
    var rows =
        switch (service) {
          case GOOGLE -> data.path("results");
          case NOMINATIM -> data;
          default -> data.path("features");
        };
    var out = new ArrayList<GeoResult>();
    for (var r : rows) {
      var item =
          switch (service) {
            case GOOGLE -> google(r);
            case MAPBOX -> mapbox(r);
            case NOMINATIM -> nominatim(r);
            case PHOTON -> photon(r);
          };
      if (item == null) continue;
      if (service == Service.PHOTON
          && !reverse
          && countries != null
          && !countries.isEmpty()
          && countries.stream().noneMatch(c -> c.equalsIgnoreCase(item.components().countryCode())))
        continue;
      out.add(item);
    }
    return out;
  }

  @Override
  public List<GeoResult> geocode(String query) {
    var p = params();
    String path =
        switch (service) {
          case GOOGLE -> {
            set(p, "address", query);
            yield "/maps/api/geocode/json";
          }
          case MAPBOX -> {
            p.put("q", query);
            p.put("access_token", config.credential());
            set(p, "language", config.language());
            set(p, "country", config.country());
            yield "/search/geocode/v6/forward";
          }
          case NOMINATIM, PHOTON -> {
            p.put("q", query);
            p.put("limit", Integer.toString(limit));
            if (service == Service.NOMINATIM) countries(p, config.countryCodes());
            yield service == Service.NOMINATIM ? "/search" : "/api";
          }
        };
    return decode(fetch(path, p), false, config.countryCodes());
  }

  @Override
  public List<GeoResult> reverseGeocode(Double lat, Double lng) {
    var p = params();
    String path =
        switch (service) {
          case GOOGLE -> {
            p.put("latlng", number(lat) + "," + number(lng));
            yield "/maps/api/geocode/json";
          }
          case MAPBOX -> {
            p.put("longitude", number(lng));
            p.put("latitude", number(lat));
            p.put("access_token", config.credential());
            set(p, "language", config.language());
            yield "/search/geocode/v6/reverse";
          }
          case NOMINATIM, PHOTON -> {
            p.put("lat", number(lat));
            p.put("lon", number(lng));
            if (service == Service.PHOTON) p.put("limit", "1");
            yield "/reverse";
          }
        };
    return decode(fetch(path, p), true, null);
  }

  @Override
  public TimezoneInfo getTimezone(Double lat, Double lng) {
    if (service != Service.GOOGLE) return Geolocation.Provider.super.getTimezone(lat, lng);
    var p = params();
    p.put("location", number(lat) + "," + number(lng));
    p.put("timestamp", Long.toString(clock.instant().getEpochSecond()));
    var n = fetch("/maps/api/timezone/json", p);
    return new TimezoneInfo(
        text(n, "timeZoneId"),
        text(n, "timeZoneName"),
        numeric(n.path("rawOffset")),
        numeric(n.path("dstOffset")));
  }

  private static double radians(double d) {
    return d * Math.PI / 180;
  }

  @Override
  public Double distance(LatLng from, LatLng to, String unit) {
    double lat = Math.sin(radians(to.lat() - from.lat()) / 2),
        lng = Math.sin(radians(to.lng() - from.lng()) / 2);
    double a = lat * lat + Math.cos(radians(from.lat())) * Math.cos(radians(to.lat())) * lng * lng;
    double km = 6371 * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
    return "mi".equals(unit) ? km * 0.621371 : km;
  }

  private static String viewbox(LatLng center, double radius) {
    double dy = radius / 111320, dx = radius / (111320 * Math.cos(radians(center.lat())));
    return String.join(
        ",",
        number(center.lng() - dx),
        number(center.lat() - dy),
        number(center.lng() + dx),
        number(center.lat() + dy));
  }

  @Override
  public List<PlaceSuggestion> autocomplete(String query, AutocompleteOptions options) {
    var o = options == null ? new AutocompleteOptions(null, null, null, null, null, null) : options;
    var p = params();
    var loc = o.location();
    var selected = o.countries() != null && !o.countries().isEmpty();
    var result = new ArrayList<PlaceSuggestion>();
    if (service == Service.GOOGLE) {
      set(p, "input", query);
      if (loc != null) p.put("location", number(loc.lat()) + "," + number(loc.lng()));
      if (o.radius() != null) p.put("radius", number(o.radius()));
      if (selected) p.put("components", "country:" + String.join("|country:", o.countries()));
      set(p, "language", o.language());
      set(p, "sessiontoken", o.sessionToken());
      var rows = fetch("/maps/api/place/autocomplete/json", p).path("predictions");
      int max = rows.size();
      if (o.limit() != null && o.limit() != 0)
        max =
            o.limit() < 0
                ? Math.max(0, rows.size() + o.limit().intValue())
                : Math.min(rows.size(), o.limit().intValue());
      for (int i = 0; i < max; i++) {
        var r = rows.get(i);
        var f = r.path("structured_formatting");
        result.add(
            new PlaceSuggestion(
                text(r, "place_id"),
                text(f, "main_text"),
                text(f, "secondary_text"),
                text(r, "description"),
                null));
      }
      return result;
    }
    p.put("q", query);
    if (service == Service.MAPBOX) {
      p.put("access_token", config.credential());
      set(p, "language", first(o.language(), config.language()));
      set(p, "country", selected ? String.join(",", o.countries()) : config.country());
      if (loc != null) p.put("proximity", number(loc.lng()) + "," + number(loc.lat()));
      if (o.limit() != null) p.put("limit", number(Math.min(o.limit(), 10)));
      set(p, "session_token", o.sessionToken());
      for (var r : fetch("/search/searchbox/v1/suggest", p).path("suggestions")) {
        var full = text(r, "full_address");
        var place = text(r, "place_formatted");
        var name = text(r, "name");
        result.add(
            new PlaceSuggestion(
                text(r, "mapbox_id"),
                name,
                first(place, full, ""),
                first(full, place, name),
                null));
      }
      return result;
    }
    if (service == Service.NOMINATIM) {
      p.put("limit", number(o.limit() == null ? Math.min(limit, 10) : o.limit()));
      set(p, "accept-language", o.language());
      countries(p, selected ? o.countries() : config.countryCodes());
      if (loc != null) {
        p.put("viewbox", viewbox(loc, Objects.requireNonNullElse(o.radius(), 50000d)));
        p.put("bounded", "0");
      }
      for (var n : fetch("/search", p)) result.add(suggest(nominatim(n), text(n, "name")));
    } else {
      p.put("limit", number(Math.min(o.limit() == null ? limit : o.limit(), 50)));
      set(p, "lang", o.language());
      if (loc != null) {
        p.put("lat", number(loc.lat()));
        p.put("lon", number(loc.lng()));
        if (o.radius() != null && o.radius() > 0)
          p.put(
              "zoom",
              Integer.toString(
                  Math.clamp(Math.round(Math.log(40075016 / o.radius()) / Math.log(2)), 1, 16)));
      }
      for (var r :
          decode(
              fetch("/api", p),
              false,
              o.countries() == null ? config.countryCodes() : o.countries()))
        result.add(suggest(r, null));
    }
    return result;
  }

  private static PlaceSuggestion suggest(GeoResult r, String name) {
    var c = r.components();
    return new PlaceSuggestion(
        first(r.placeId(), "photon:" + number(r.lat()) + "," + number(r.lng())),
        first(name, c.street(), r.formattedAddress().split(",", -1)[0]),
        join(", ", c.city(), first(c.state(), c.stateCode()), c.country()),
        r.formattedAddress(),
        new LatLng(r.lat(), r.lng()));
  }
}
