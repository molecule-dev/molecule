package dev.molecule;

import static dev.molecule.MarketHttp.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Weather.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;

public final class WeatherFeeds implements Weather.Provider {
  public enum Feed {
    OPEN_METEO,
    OPENWEATHER
  }

  private final MarketHttp client;
  private final boolean meteo;
  private final String apiKey, zone;
  private static final String HOURLY =
      "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code";
  private static final String DAILY =
      "temperature_2m_min,temperature_2m_max,apparent_temperature_min,apparent_temperature_max,relative_humidity_2m_mean,precipitation_sum,wind_speed_10m_max,wind_direction_10m_dominant,wind_gusts_10m_max,weather_code";

  public WeatherFeeds(BondRegistry registry, Feed feed, String apiKey) {
    this(
        registry,
        feed,
        apiKey,
        feed == Feed.OPEN_METEO
            ? "https://api.open-meteo.com/v1"
            : "https://api.openweathermap.org/data/3.0",
        "auto",
        10000);
  }

  public WeatherFeeds(
      BondRegistry registry,
      Feed feed,
      String apiKey,
      String endpoint,
      String defaultTimezone,
      int timeout) {
    this.apiKey = apiKey;
    this.zone = defaultTimezone;
    meteo = feed == Feed.OPEN_METEO;
    client = new MarketHttp(registry, endpoint, meteo ? "Open-Meteo" : "OpenWeather", timeout);
  }

  public static int owmCodeToWmoCode(int code) {
    if (code >= 200 && code < 300) return 95;
    if (code >= 300 && code < 400)
      return switch (code) {
        case 300, 310, 313 -> 51;
        case 302, 312, 314 -> 55;
        default -> 53;
      };
    if (code >= 500 && code < 600)
      return switch (code) {
        case 500 -> 61;
        case 502, 503, 504 -> 65;
        case 511 -> 66;
        case 520 -> 80;
        case 521 -> 81;
        case 522, 531 -> 82;
        default -> 63;
      };
    if (code >= 600 && code < 700)
      return switch (code) {
        case 600 -> 71;
        case 602 -> 75;
        case 611, 612, 613, 615, 616 -> 67;
        case 620 -> 85;
        case 621, 622 -> 86;
        default -> 73;
      };
    if (code >= 700 && code < 800) return 45;
    return switch (code) {
      case 801 -> 1;
      case 802 -> 2;
      case 803, 804 -> 3;
      default -> 0;
    };
  }

  public static String summarizeWmoCode(int code) {
    return switch (code) {
      case 0 -> "Clear sky";
      case 1 -> "Mainly clear";
      case 2 -> "Partly cloudy";
      case 3 -> "Overcast";
      case 45, 48 -> "Fog";
      case 51 -> "Light drizzle";
      case 53 -> "Moderate drizzle";
      case 55 -> "Dense drizzle";
      case 56, 57 -> "Freezing drizzle";
      case 61 -> "Light rain";
      case 63 -> "Moderate rain";
      case 65 -> "Heavy rain";
      case 66, 67 -> "Freezing rain";
      case 71 -> "Light snow";
      case 73 -> "Moderate snow";
      case 75 -> "Heavy snow";
      case 77 -> "Snow grains";
      case 80 -> "Light rain showers";
      case 81 -> "Moderate rain showers";
      case 82 -> "Violent rain showers";
      case 85 -> "Light snow showers";
      case 86 -> "Heavy snow showers";
      case 95 -> "Thunderstorm";
      case 96, 99 -> "Thunderstorm with hail";
      default -> "Unknown";
    };
  }

  private JsonNode fetch(WeatherLocation location, String kind, double count) {
    String lat = number(location.lat()), lon = number(location.lon());
    if (meteo) {
      String days =
          switch (kind) {
            case "daily" -> number(count);
            case "hourly" -> number(Math.max(1, Math.ceil(count / 24)));
            default -> null;
          };
      return client.get(
          "/forecast",
          params(
              "latitude",
              lat,
              "longitude",
              lon,
              "timezone",
              Objects.requireNonNullElse(location.timezone(), zone),
              "apikey",
              apiKey == null || apiKey.isEmpty() ? null : apiKey,
              kind,
              kind.equals("daily") ? DAILY : HOURLY,
              "forecast_days",
              days),
          Map.of());
    }
    if (apiKey == null || apiKey.isEmpty())
      throw new IllegalStateException(
          "OpenWeather API key is not configured. Set OPENWEATHER_API_KEY or pass `apiKey` to createProvider().");
    var exclude =
        switch (kind) {
          case "daily" -> "current,minutely,hourly";
          case "hourly" -> "current,minutely,daily";
          default -> "minutely,hourly,daily";
        };
    return client.get(
        "/onecall",
        params("lat", lat, "lon", lon, "appid", apiKey, "units", "metric", "exclude", exclude),
        Map.of());
  }

  private static Double field(JsonNode n, String key) {
    return n.hasNonNull(key) ? n.get(key).doubleValue() : null;
  }

  private WindReading wind(JsonNode n, boolean daily) {
    if (meteo)
      return new WindReading(
          field(n, daily ? "wind_speed_10m_max" : "wind_speed_10m"),
          field(n, daily ? "wind_direction_10m_dominant" : "wind_direction_10m"),
          field(n, daily ? "wind_gusts_10m_max" : "wind_gusts_10m"));
    return new WindReading(
        n.path("wind_speed").asDouble() * 3.6,
        field(n, "wind_deg"),
        n.hasNonNull("wind_gust") ? n.path("wind_gust").asDouble() * 3.6 : null);
  }

  private Instant time(JsonNode n) {
    if (!meteo) return Instant.ofEpochMilli((long) (1000 * n.path("dt").asDouble()));
    var value = n.path("time").asText();
    if (value.length() == 10)
      return LocalDate.parse(value).atStartOfDay().toInstant(ZoneOffset.UTC);
    return Instant.from(
        DateTimeFormatter.ISO_DATE_TIME.withZone(ZoneId.systemDefault()).parse(value));
  }

  private int code(JsonNode n) {
    return meteo
        ? n.path("weather_code").asInt()
        : owmCodeToWmoCode(n.at("/weather/0/id").asInt(800));
  }

  private CurrentWeather current(JsonNode n) {
    int c = code(n);
    return new CurrentWeather(
        time(n),
        field(n, meteo ? "temperature_2m" : "temp"),
        field(n, meteo ? "apparent_temperature" : "feels_like"),
        field(n, meteo ? "relative_humidity_2m" : "humidity"),
        meteo
            ? field(n, "precipitation")
            : n.at("/rain/1h").asDouble() + n.at("/snow/1h").asDouble(),
        wind(n, false),
        (double) c,
        summarizeWmoCode(c));
  }

  private DailyForecast daily(JsonNode n) {
    int c = code(n);
    if (meteo)
      return new DailyForecast(
          time(n),
          field(n, "temperature_2m_min"),
          field(n, "temperature_2m_max"),
          field(n, "apparent_temperature_min"),
          field(n, "apparent_temperature_max"),
          field(n, "relative_humidity_2m_mean"),
          field(n, "precipitation_sum"),
          wind(n, true),
          (double) c,
          summarizeWmoCode(c));
    var stats =
        List.of("morn", "day", "eve", "night").stream()
            .mapToDouble(k -> n.path("feels_like").path(k).asDouble())
            .summaryStatistics();
    return new DailyForecast(
        time(n),
        field(n.path("temp"), "min"),
        field(n.path("temp"), "max"),
        stats.getMin(),
        stats.getMax(),
        field(n, "humidity"),
        n.path("rain").asDouble() + n.path("snow").asDouble(),
        wind(n, true),
        (double) c,
        summarizeWmoCode(c));
  }

  private List<JsonNode> entries(JsonNode list, double limit) {
    var rows = new ArrayList<JsonNode>();
    int size = meteo ? list.path("time").size() : list.size();
    for (int i = 0; i < Math.min(limit, size); i++) {
      if (meteo) {
        var row = com.fasterxml.jackson.databind.node.JsonNodeFactory.instance.objectNode();
        for (var field : list.properties()) row.set(field.getKey(), field.getValue().get(i));
        rows.add(row);
      } else if (list.hasNonNull(i)) rows.add(list.get(i));
    }
    return rows;
  }

  @Override
  public CurrentWeather getCurrent(WeatherLocation location) {
    var data = fetch(location, "current", 1);
    if (data.hasNonNull("current")) return current(data.get("current"));
    var rows = entries(data.path("hourly"), 1);
    if (!rows.isEmpty()) return current(rows.getFirst());
    if (meteo && data.hasNonNull("hourly"))
      throw new IllegalStateException(
          "Open-Meteo response contained neither a current nor an hourly block");
    throw new IllegalStateException(
        (meteo ? "Open-Meteo" : "OpenWeather")
            + " response did not include a current weather block");
  }

  @Override
  public List<CurrentWeather> getHourly(WeatherLocation location, Double hours) {
    double count = hours == null ? 24 : hours;
    return entries(fetch(location, "hourly", count).path("hourly"), count).stream()
        .map(this::current)
        .toList();
  }

  @Override
  public List<DailyForecast> getForecast(WeatherLocation location, Double days) {
    double count = days == null ? 7 : days;
    return entries(fetch(location, "daily", count).path("daily"), count).stream()
        .map(this::daily)
        .toList();
  }
}
