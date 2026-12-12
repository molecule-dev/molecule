package dev.molecule;

import static dev.molecule.AmadeusClient.*;
import static dev.molecule.MarketHttp.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Hotels.*;
import java.time.*;
import java.util.*;
import java.util.stream.Collectors;

public final class AmadeusHotels implements Hotels.Provider {
  private final AmadeusClient client;

  public AmadeusHotels(BondRegistry registry, AmadeusClient.Config config, Clock clock) {
    client = new AmadeusClient(registry, config, clock, false);
  }

  private static void dates(String from, String to) {
    String iso = "\\d{4}-\\d{2}-\\d{2}";
    if (from == null || to == null || !from.matches(iso) || !to.matches(iso))
      throw hotelError("checkInDate and checkOutDate must be ISO YYYY-MM-DD strings");
  }

  private static HotelAddress address(JsonNode raw) {
    var country = text(raw.path("countryCode"));
    var city = text(raw.path("cityName"));
    var postal = text(raw.path("postalCode"));
    String lines =
        raw.path("lines")
            .valueStream()
            .map(AmadeusClient::text)
            .filter(Objects::nonNull)
            .collect(Collectors.joining(", "));
    return country == null && city == null && postal == null && lines.isEmpty()
        ? null
        : new HotelAddress(country, city, lines.isEmpty() ? null : lines, postal);
  }

  static HotelOffer offer(String id, JsonNode raw) {
    var offer = text(raw.path("id"));
    var start = raw.path("checkInDate").textValue();
    var end = raw.path("checkOutDate").textValue();
    var total = raw.at("/price/total");
    var currency = raw.at("/price/currency").textValue();
    if (offer == null || start == null || end == null || !total.isTextual() || currency == null)
      return null;
    var amount = total.textValue().isEmpty() ? Double.valueOf(0) : parse(total);
    if (amount == null) return null;
    var policies = raw.at("/policies/cancellations");
    Boolean refundable = null;
    if (policies.isArray()) {
      if (policies.valueStream().allMatch(p -> p.path("numberOfNights").asDouble() == 0))
        refundable = true;
      else if (policies.valueStream().anyMatch(p -> p.path("numberOfNights").asDouble() > 0))
        refundable = false;
    }
    return new HotelOffer(
        offer,
        id,
        start,
        end,
        new HotelPrice(amount, currency),
        text(raw.at("/room/description/text")),
        numeric(raw.at("/guests/adults")),
        refundable,
        text(raw.path("rateCode")));
  }

  private JsonNode offers(
      String token, String ids, String from, String to, Double adults, Double rooms) {
    return client
        .call(
            "/v3/shopping/hotel-offers",
            params(
                "hotelIds",
                ids,
                "checkInDate",
                from,
                "checkOutDate",
                to,
                "adults",
                number(Objects.requireNonNullElse(adults, 1d)),
                "roomQuantity",
                optional(rooms)),
            token)
        .path("data");
  }

  @Override
  public List<HotelSearchResult> searchHotels(HotelSearchCriteria c) {
    dates(c.checkInDate(), c.checkOutDate());
    var location = c.location();
    if (!present(c.cityCode()) && location == null)
      throw hotelError("searchHotels requires either cityCode or location");
    var token = client.authorize();
    String query =
        location == null
            ? params("cityCode", c.cityCode())
            : params(
                "latitude",
                number(location.lat()),
                "longitude",
                number(location.lon()),
                "radius",
                optional(location.radius()));
    if (c.ratings() != null && !c.ratings().isEmpty())
      query +=
          "&"
              + params(
                  "ratings",
                  c.ratings().stream().map(MarketHttp::number).collect(Collectors.joining(",")));
    var data =
        client
            .call(
                "/v1/reference-data/locations/hotels/"
                    + (location == null ? "by-city" : "by-geocode"),
                query,
                token)
            .path("data");
    var hits = new ArrayList<HotelSearchResult>();
    var indexes = new HashMap<String, Integer>();
    var ids = new ArrayList<String>();
    for (var row : data) {
      var id = text(row.path("hotelId"));
      if (id == null) continue;
      indexes.put(id, hits.size());
      ids.add(id);
      hits.add(
          new HotelSearchResult(
              id,
              row.path("name").asText(id),
              text(row.path("iataCode")),
              parse(row.path("rating")),
              numeric(row.at("/geoCode/latitude")),
              numeric(row.at("/geoCode/longitude")),
              address(row.path("address")),
              numeric(row.at("/distance/value")),
              null));
    }
    for (int i = 0; i < ids.size(); i += 20) {
      var batch = String.join(",", ids.subList(i, Math.min(ids.size(), i + 20)));
      for (var hit :
          offers(
              token,
              batch,
              c.checkInDate(),
              c.checkOutDate(),
              c.adults(),
              Objects.requireNonNullElse(c.rooms(), 1d))) {
        var id = hit.at("/hotel/hotelId").textValue();
        var index = indexes.get(id);
        if (index == null) continue;
        var cheapest =
            hit.path("offers")
                .valueStream()
                .map(n -> offer(id, n))
                .filter(Objects::nonNull)
                .map(HotelOffer::price)
                .min(Comparator.comparingDouble(HotelPrice::total));
        if (cheapest.isPresent()) {
          var h = hits.get(index);
          hits.set(
              index,
              new HotelSearchResult(
                  id,
                  h.name(),
                  h.cityCode(),
                  h.rating(),
                  h.latitude(),
                  h.longitude(),
                  h.address(),
                  h.distance(),
                  cheapest.get()));
        }
      }
    }
    return hits;
  }

  @Override
  public List<HotelOffer> getHotelOffers(String id, HotelOffersCriteria c) {
    dates(c.checkInDate(), c.checkOutDate());
    var out = new ArrayList<HotelOffer>();
    for (var hit :
        offers(client.authorize(), id, c.checkInDate(), c.checkOutDate(), c.adults(), null)) {
      var hotel = hit.at("/hotel/hotelId").asText(id);
      for (var raw : hit.path("offers")) {
        var result = offer(hotel, raw);
        if (result != null) out.add(result);
      }
    }
    return out;
  }

  @Override
  public HotelBooking bookHotel(String offerId, HotelGuestInfo guestInfo) {
    throw new Failure(
        "Amadeus hotels bond does not support direct booking. Use the provider-hosted checkout flow.",
        "BOOKING_NOT_SUPPORTED",
        "Error",
        null);
  }
}
