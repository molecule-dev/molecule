package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class AmadeusTest {
  private final ObjectMapper json = new ObjectMapper();

  private JsonNode reference(String file) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/amadeus-" + file + ".mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = json.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    return data;
  }

  private Iterator<JsonNode> replay(BondRegistry registry, JsonNode row) {
    var calls = row.required("calls").iterator();
    new Http(registry)
        .setClient(
            (url, options) -> {
              var c = calls.next();
              return response(c, url, options);
            });
    return calls;
  }

  private Http.Response response(JsonNode c, String url, Map<String, Object> options)
      throws java.io.IOException {
    assertEquals("manual", options.get("redirect"));
    assertEquals(c.get("url").asText(), url);
    assertEquals(c.get("method").asText(), options.get("method"));
    assertEquals(c.get("headers"), json.valueToTree(options.get("headers")));
    if (!c.has("body")) assertNull(options.get("body"));
    else if (c.get("body").isTextual())
      assertEquals(c.get("body").textValue(), options.get("body"));
    else assertEquals(c.get("body"), json.readTree(options.get("body").toString()));
    return new Http.Response(
        c.get("status").asInt(),
        "",
        json.convertValue(
            c.get("replyHeaders"),
            new com.fasterxml.jackson.core.type.TypeReference<Map<String, String>>() {}),
        c.get("response"),
        new Http.Request(url));
  }

  @Test
  void publishedFlights() throws Exception {
    var data = reference("flights");
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    assertEquals(96, data.get("rows").size());
    for (var row : data.get("rows")) {
      var registry = new BondRegistry();
      var calls = replay(registry, row);
      var api =
          new AmadeusFlights(
              registry, json.treeToValue(row.get("config"), AmadeusFlights.Config.class), clock);
      assertEquals(5, row.get("tests").size());
      for (var test : row.get("tests")) {
        var arg = test.get("arg");
        try {
          JsonNode actual =
              switch (test.get("action").asText()) {
                case "searchFlights" ->
                    json.valueToTree(
                        api.searchFlights(
                            json.treeToValue(arg, Flights.SearchFlightsOptions.class)));
                case "getOffer" -> json.valueToTree(api.getOffer(arg.asText()));
                case "priceOffer" -> {
                  var result = api.priceOffer(arg.asText());
                  var node = json.createObjectNode();
                  node.put("offerId", result.offerId());
                  node.put("price", result.price());
                  node.put("currency", result.currency());
                  node.set("travelerPricings", json.valueToTree(result.travelerPricings()));
                  node.put("pricedAt", HttpAnalytics.iso(result.pricedAt()));
                  yield node;
                }
                default -> throw new AssertionError();
              };
          assertEquals(test.required("value"), actual);
        } catch (AmadeusFlights.Failure e) {
          assertEquals(test.required("error").asText(), e.getMessage());
          assertEquals(test.required("name").asText(), e.name);
          assertEquals(test.path("offerId").textValue(), e.offerId);
          assertEquals(test.has("status") ? test.get("status").intValue() : null, e.status);
          assertEquals(
              test.hasNonNull("retry") ? test.get("retry").longValue() : null, e.retryAfterSeconds);
        }
      }
      assertFalse(calls.hasNext());
    }
  }

  @Test
  void publishedHotels() throws Exception {
    var data = reference("hotels");
    assertEquals(80, data.get("rows").size());
    var mapper =
        json.copy()
            .setSerializationInclusion(
                com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    for (var row : data.get("rows")) {
      var registry = new BondRegistry();
      var calls = replay(registry, row);
      var api =
          new AmadeusHotels(
              registry,
              json.treeToValue(row.get("config"), AmadeusClient.Config.class),
              Clock.systemUTC());
      assertEquals(3, row.get("tests").size());
      for (var test : row.get("tests")) {
        var arg = test.get("arg");
        try {
          Object actual =
              switch (test.get("action").asText()) {
                case "searchHotels" ->
                    api.searchHotels(json.treeToValue(arg, Hotels.HotelSearchCriteria.class));
                case "getHotelOffers" ->
                    api.getHotelOffers(
                        "hotel #1", json.treeToValue(arg, Hotels.HotelOffersCriteria.class));
                case "bookHotel" -> api.bookHotel("hotel #1", null);
                default -> throw new AssertionError();
              };
          assertEquals(
              test.required("value"),
              mapper.readTree(mapper.writeValueAsBytes(actual)),
              () -> test.get("action").asText());
        } catch (AmadeusClient.Failure e) {
          assertEquals(test.required("error").asText(), e.getMessage());
          assertEquals(test.required("name").asText(), e.name);
          assertEquals(test.path("code").textValue(), e.code);
        }
      }
      assertFalse(calls.hasNext());
    }
  }

  @Test
  void publishedTrips() throws Exception {
    var data = reference("travel");
    assertEquals(80, data.get("rows").size());
    var mapper =
        json.copy()
            .setSerializationInclusion(
                com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL);
    for (var row : data.get("rows")) {
      var registry = new BondRegistry();
      var api =
          new AmadeusTravel(
              registry,
              json.treeToValue(row.get("config"), AmadeusClient.Config.class),
              Clock.systemUTC());
      assertEquals(3, row.get("tests").size());
      for (var test : row.get("tests")) {
        var calls = new java.util.concurrent.ConcurrentHashMap<String, JsonNode>();
        for (var call : test.get("calls")) assertNull(calls.put(call.get("url").asText(), call));
        new Http(registry)
            .setClient(
                (url, options) -> {
                  var c = calls.remove(url);
                  assertNotNull(c, url);
                  return response(c, url, options);
                });
        var arg = test.get("arg");
        try {
          Object actual =
              switch (test.get("action").asText()) {
                case "searchTripOptions" ->
                    api.searchTripOptions(json.treeToValue(arg, Travel.SearchTripOptions.class));
                case "searchActivities" ->
                    api.searchActivities(
                        json.treeToValue(arg, Travel.SearchActivitiesOptions.class));
                case "searchCars" ->
                    api.searchCars(json.treeToValue(arg, Travel.SearchCarsOptions.class));
                default -> throw new AssertionError();
              };
          assertEquals(test.required("value"), mapper.readTree(mapper.writeValueAsBytes(actual)));
        } catch (AmadeusClient.Failure e) {
          assertEquals(test.required("error").asText(), e.getMessage());
          assertEquals(test.required("name").asText(), e.name);
          assertEquals(test.hasNonNull("status") ? test.get("status").intValue() : null, e.status);
        }
        assertTrue(calls.isEmpty(), calls.keySet().toString());
      }
    }
  }
}
