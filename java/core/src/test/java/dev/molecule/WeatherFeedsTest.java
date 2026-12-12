package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class WeatherFeedsTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void openMeteo() throws Exception {
    verify(WeatherFeeds.Feed.OPEN_METEO);
  }

  @Test
  void openWeather() throws Exception {
    verify(WeatherFeeds.Feed.OPENWEATHER);
  }

  private void verify(WeatherFeeds.Feed feed) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/weather.mjs", feed.name())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(66, data.get("cases").size());
    for (int i = 0; i < 1100; i++) {
      assertEquals(data.get("summary").get(i).asText(), WeatherFeeds.summarizeWmoCode(i - 50));
      assertEquals(data.get("wmo").get(i).asInt(), WeatherFeeds.owmCodeToWmoCode(i - 50));
    }
    var registry = new BondRegistry();
    var api = new Weather(registry);
    api.setProvider(
        feed == WeatherFeeds.Feed.OPEN_METEO
            ? new WeatherFeeds(
                registry,
                feed,
                "fixture /+",
                "https://api.open-meteo.com/v1",
                "America/New_York",
                10000)
            : new WeatherFeeds(registry, feed, "fixture /+"));
    for (var row : data.get("cases")) {
      var calls = new java.util.concurrent.atomic.AtomicInteger();
      new Http(registry)
          .setClient(
              (url, options) -> {
                calls.incrementAndGet();
                assertEquals(row.get("url").asText(), url);
                assertEquals("GET", options.get("method"));
                assertEquals(Map.of("Accept", row.get("accept").asText()), options.get("headers"));
                assertEquals(10000, options.get("timeout"));
                return new Http.Response(
                    row.get("status").asInt(),
                    "",
                    Map.of(),
                    row.get("body"),
                    new Http.Request(url));
              });
      var location = JSON.treeToValue(row.get("location"), Weather.WeatherLocation.class);
      Double count = row.has("count") ? row.get("count").asDouble() : null;
      try {
        Object actual =
            switch (row.get("op").asText()) {
              case "getForecast" -> api.getForecast(location, count);
              case "getCurrent" -> api.getCurrent(location);
              case "getHourly" -> api.getHourly(location, count);
              default -> throw new AssertionError();
            };
        assertFalse(row.has("error"));
        FeedComparison.compare(row.get("value"), actual);
      } catch (IllegalStateException ex) {
        assertEquals(row.path("error").asText(), ex.getMessage());
      }
      assertEquals(1, calls.get());
    }
  }
}
