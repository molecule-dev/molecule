package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.*;
import dev.molecule.Geolocation.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.Test;

class GeoFeedsTest {
  @Test
  void publishedProviders() throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/geo.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var json = new ObjectMapper().setSerializationInclusion(JsonInclude.Include.NON_NULL);
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    assertEquals(624, data.get("rows").size());
    for (var row : data.get("rows")) {
      var registry = new BondRegistry();
      var calls = new AtomicInteger();
      var config = row.get("config");
      var service = GeoFeeds.Service.valueOf(row.get("vendor").asText().toUpperCase(Locale.ROOT));
      var settings =
          new GeoFeeds.Config(
              null,
              config.path("language").textValue(),
              "ca",
              "de",
              config.has("countryCodes") ? List.of("CA", "US") : null,
              "test",
              "a@example.test",
              config.get("limit").intValue(),
              null,
              "sample");
      var api = new GeoFeeds(registry, service, settings, clock);
      new Http(registry)
          .setClient(
              (url, options) -> {
                calls.incrementAndGet();
                assertEquals(row.get("url").asText(), url);
                assertEquals("GET", options.get("method"));
                assertEquals("manual", options.get("redirect"));
                assertEquals(10000, options.get("timeout"));
                assertEquals(
                    row.path("agent").textValue(),
                    ((Map<?, ?>) options.get("headers")).get("User-Agent"));
                return new Http.Response(
                    row.get("code").intValue(),
                    "",
                    Map.of(),
                    row.get("response"),
                    new Http.Request(url));
              });
      assertEquals(
          row.get("distance").doubleValue(),
          api.distance(
              json.treeToValue(row.get("a"), LatLng.class),
              json.treeToValue(row.get("b"), LatLng.class),
              row.get("unit").asText()),
          1e-9);
      var args = row.get("args");
      try {
        Object result =
            switch (row.get("op").asText()) {
              case "geocode" -> api.geocode(args.get(0).asText());
              case "reverseGeocode" ->
                  api.reverseGeocode(args.get(0).asDouble(), args.get(1).asDouble());
              case "getTimezone" -> api.getTimezone(args.get(0).asDouble(), args.get(1).asDouble());
              case "autocomplete" ->
                  api.autocomplete(
                      args.get(0).asText(),
                      json.treeToValue(args.get(1), AutocompleteOptions.class));
              default -> throw new AssertionError();
            };
        assertFalse(row.has("error"));
        var actual = json.valueToTree(result);
        assertTrue(
            row.get("result")
                .equals(
                    (a, b) ->
                        a.isNumber() && b.isNumber()
                            ? Double.compare(a.asDouble(), b.asDouble())
                            : a.equals(b) ? 0 : 1,
                    actual),
            () -> row.get("result") + " vs " + actual);
      } catch (IllegalStateException e) {
        assertEquals(row.required("error").asText(), e.getMessage());
      }
      assertEquals(1, calls.get());
    }
  }
}
