package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-weather. */
public final class Weather extends RequiredBond<Weather.Provider> {
  public record WeatherLocation(Double lat, Double lon, String timezone) {}

  public record WindReading(Double speedKmh, Double directionDeg, Double gustKmh) {}

  public record CurrentWeather(
      java.time.Instant time,
      Double temperatureC,
      Double feelsLikeC,
      Double humidity,
      Double precipitationMm,
      WindReading wind,
      Double code,
      String summary) {}

  public record DailyForecast(
      java.time.Instant date,
      Double temperatureMinC,
      Double temperatureMaxC,
      Double feelsLikeMinC,
      Double feelsLikeMaxC,
      Double humidity,
      Double precipitationMm,
      WindReading wind,
      Double code,
      String summary) {}

  public interface Provider {
    CurrentWeather getCurrent(WeatherLocation location);

    List<DailyForecast> getForecast(WeatherLocation location, Double days);

    List<CurrentWeather> getHourly(WeatherLocation location, Double hours);
  }

  public Weather(BondRegistry registry) {
    super(
        registry,
        "weather",
        Provider.class,
        "Weather provider not configured. Bond one first using bond('weather', provider).",
        true);
  }

  public CurrentWeather getCurrent(WeatherLocation location) {
    return getProvider().getCurrent(location);
  }

  public List<DailyForecast> getForecast(WeatherLocation location, Double days) {
    return getProvider().getForecast(location, days);
  }

  public List<CurrentWeather> getHourly(WeatherLocation location, Double hours) {
    return getProvider().getHourly(location, hours);
  }
}
