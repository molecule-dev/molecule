package dev.molecule;

import static dev.molecule.AmadeusClient.*;
import static dev.molecule.MarketHttp.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Travel.*;
import java.io.UncheckedIOException;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;

public final class AmadeusTravel implements Travel.Provider {
  private final AmadeusClient client;
  private static final ObjectMapper JSON = new ObjectMapper();

  public AmadeusTravel(BondRegistry registry, AmadeusClient.Config config, Clock clock) {
    client = new AmadeusClient(registry, config, clock, true);
  }

  private static String positive(Double v) {
    return v != null && v > 0 ? number(v) : null;
  }

  private static FlightSegmentEndpoint endpoint(Flights.SegmentEndpoint e) {
    return new FlightSegmentEndpoint(e.airport(), e.at(), e.terminal());
  }

  private static FlightOffer flight(JsonNode raw) {
    var f = AmadeusFlights.map(raw);
    return new FlightOffer(
        f.id(),
        new MoneyAmount(f.price(), f.currency()),
        f.segments().stream()
            .map(
                s ->
                    new FlightSegment(
                        endpoint(s.departure()),
                        endpoint(s.arrival()),
                        s.carrier(),
                        s.flightNumber(),
                        s.duration()))
            .toList(),
        f.duration());
  }

  private List<FlightOffer> flights(SearchTripOptions o, TravelerCounts travelers, String token) {
    String query =
        params(
            "originLocationCode",
            o.origin(),
            "destinationLocationCode",
            o.destination(),
            "departureDate",
            o.departureDate(),
            "adults",
            number(travelers.adults()),
            "returnDate",
            present(o.returnDate()) ? o.returnDate() : null,
            "children",
            positive(travelers.children()),
            "infants",
            positive(travelers.infants()),
            "max",
            positive(o.maxResultsPerCategory()));
    return client
        .call("/v2/shopping/flight-offers", query, token)
        .path("data")
        .valueStream()
        .map(AmadeusTravel::flight)
        .toList();
  }

  private List<HotelOffer> hotels(SearchTripOptions o, TravelerCounts travelers, String token) {
    if (!present(o.returnDate())) return List.of();
    int limit =
        positive(o.maxResultsPerCategory()) == null ? 20 : o.maxResultsPerCategory().intValue();
    var ids =
        client
            .call(
                "/v1/reference-data/locations/hotels/by-city",
                params("cityCode", o.destination()),
                token)
            .path("data")
            .valueStream()
            .map(hit -> text(hit.path("hotelId")))
            .filter(Objects::nonNull)
            .limit(limit)
            .toList();
    var out = new ArrayList<HotelOffer>();
    for (int i = 0; i < ids.size(); i += 20) {
      var query =
          params(
              "hotelIds",
              String.join(",", ids.subList(i, Math.min(ids.size(), i + 20))),
              "checkInDate",
              o.departureDate(),
              "checkOutDate",
              o.returnDate(),
              "adults",
              number(travelers.adults()));
      JsonNode response;
      try {
        response = client.call("/v3/shopping/hotel-offers", query, token);
      } catch (AmadeusClient.Failure | UncheckedIOException unavailable) {
        // The trip aggregator retains other categories and continues with subsequent hotel batches.
        continue;
      }
      for (var hit : response.path("data")) {
        String id = text(hit.at("/hotel/hotelId")), name = hit.at("/hotel/name").textValue();
        if (id == null || name == null) continue;
        for (var raw : hit.path("offers")) {
          var offer = AmadeusHotels.offer(id, raw);
          if (offer == null) continue;
          out.add(
              new HotelOffer(
                  offer.offerId(),
                  id,
                  name,
                  new MoneyAmount(offer.price().total(), offer.price().currency()),
                  offer.checkInDate(),
                  offer.checkOutDate(),
                  parse(hit.at("/hotel/rating")),
                  offer.roomDescription(),
                  offer.refundable()));
          if (out.size() >= limit) return out;
        }
      }
    }
    return out;
  }

  private static GeoLocation geo(JsonNode node) {
    var lat = numeric(node.at("/geoCode/latitude"));
    var lon = numeric(node.at("/geoCode/longitude"));
    return lat == null || lon == null ? null : new GeoLocation(lat, lon, null);
  }

  private List<ActivityOffer> activities(Object dest, Double max, String token) {
    GeoLocation location;
    if (dest instanceof String city) {
      var data =
          client.call(
              "/v1/reference-data/locations/cities", params("keyword", city, "max", "1"), token);
      location =
          data.path("data")
              .valueStream()
              .map(AmadeusTravel::geo)
              .filter(Objects::nonNull)
              .findFirst()
              .orElse(null);
      if (location == null) return List.of();
    } else location = JSON.convertValue(dest, GeoLocation.class);
    var query = params("latitude", number(location.lat()), "longitude", number(location.lon()));
    var out = new ArrayList<ActivityOffer>();
    for (var n : client.call("/v1/shopping/activities", query, token).path("data")) {
      var id = text(n.path("id"));
      var name = text(n.path("name"));
      var price = n.at("/price/amount");
      var currency = n.at("/price/currencyCode").textValue();
      if (id == null || name == null || !price.isTextual() || currency == null) continue;
      Double amount = price.textValue().isEmpty() ? Double.valueOf(0) : parse(price);
      if (amount == null) continue;
      out.add(
          new ActivityOffer(
              id,
              name,
              text(
                  n.hasNonNull("shortDescription")
                      ? n.get("shortDescription")
                      : n.path("description")),
              new MoneyAmount(amount, currency),
              geo(n),
              text(n.at("/pictures/0")),
              text(n.path("bookingLink")),
              text(n.path("minimumDuration"))));
      if (max != null && max > 0 && out.size() >= max) break;
    }
    return out;
  }

  @Override
  public TripSearchResult searchTripOptions(SearchTripOptions o) {
    var token = client.authorize();
    var input = o.travelers();
    var travelers =
        new TravelerCounts(
            input == null || input.adults() == null ? 1d : input.adults(),
            input == null ? null : input.children(),
            input == null ? null : input.infants());
    try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
      Future<List<FlightOffer>> flights =
          pool.submit(
              () ->
                  Boolean.FALSE.equals(o.includeFlights())
                      ? List.of()
                      : flights(o, travelers, token));
      Future<List<HotelOffer>> hotels =
          pool.submit(
              () ->
                  Boolean.FALSE.equals(o.includeHotels())
                      ? List.of()
                      : hotels(o, travelers, token));
      Future<List<ActivityOffer>> activities =
          pool.submit(
              () ->
                  Boolean.TRUE.equals(o.includeActivities())
                      ? activities(o.destination(), o.maxResultsPerCategory(), token)
                      : List.of());
      return new TripSearchResult(flights.get(), hotels.get(), List.of(), activities.get());
    } catch (ExecutionException e) {
      if (e.getCause() instanceof RuntimeException cause) throw cause;
      throw new IllegalStateException(e.getCause());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  @Override
  public List<ActivityOffer> searchActivities(SearchActivitiesOptions o) {
    return activities(o.destination(), o.maxResults(), client.authorize());
  }

  @Override
  public List<CarOffer> searchCars(SearchCarsOptions o) {
    return List.of();
  }
}
