package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-flights. */
public final class Flights extends RequiredBond<Flights.Provider> {
  public record Segment(
      SegmentEndpoint departure,
      SegmentEndpoint arrival,
      String carrier,
      String flightNumber,
      String aircraft,
      String duration) {}

  public record SegmentEndpoint(String airport, String at, String terminal) {}

  public record FlightOffer(
      String id, Double price, String currency, List<Segment> segments, String duration) {}

  public record FlightOfferDetail(
      String id,
      Double price,
      String currency,
      List<Segment> segments,
      String duration,
      List<TravelerPricing> travelerPricings) {}

  public record TravelerPricing(
      String travelerId, String travelerType, Double price, String cabin) {}

  public record PricingResult(
      String offerId,
      Double price,
      String currency,
      List<TravelerPricing> travelerPricings,
      java.time.Instant pricedAt) {}

  public record SearchFlightsOptions(
      String origin,
      String destination,
      String departureDate,
      String returnDate,
      Double adults,
      Double children,
      Double infants,
      String cabin,
      Double maxResults) {}

  public interface Provider {
    List<FlightOffer> searchFlights(SearchFlightsOptions options);

    FlightOfferDetail getOffer(String offerId);

    PricingResult priceOffer(String offerId);
  }

  public Flights(BondRegistry registry) {
    super(
        registry,
        "flights",
        Provider.class,
        "Flights provider not configured. Bond one first using bond('flights', provider).",
        true);
  }

  public List<FlightOffer> searchFlights(SearchFlightsOptions options) {
    return getProvider().searchFlights(options);
  }

  public FlightOfferDetail getOffer(String offerId) {
    return getProvider().getOffer(offerId);
  }

  public PricingResult priceOffer(String offerId) {
    return getProvider().priceOffer(offerId);
  }
}
