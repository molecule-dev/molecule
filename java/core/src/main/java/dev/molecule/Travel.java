package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-travel. */
public final class Travel extends RequiredBond<Travel.Provider> {
  public record Dates(String start, String end) {}

  public record GeoLocation(
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class) Double lat,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class) Double lon,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double radius) {}

  public record TravelerCounts(
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double adults,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double children,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double infants) {}

  public record MoneyAmount(
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double total,
      String currency) {}

  public record FlightSegment(
      FlightSegmentEndpoint departure,
      FlightSegmentEndpoint arrival,
      String carrier,
      String flightNumber,
      String duration) {}

  public record FlightSegmentEndpoint(String airport, String at, String terminal) {}

  public record FlightOffer(
      String id, MoneyAmount price, List<FlightSegment> segments, String duration) {}

  public record HotelOffer(
      String id,
      String hotelId,
      String name,
      MoneyAmount price,
      String checkInDate,
      String checkOutDate,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double rating,
      String roomDescription,
      Boolean refundable) {}

  public record CarOffer(
      String id,
      String vendor,
      String vehicleDescription,
      MoneyAmount price,
      String pickupLocation,
      String pickupAt,
      String returnAt,
      Boolean unlimitedMileage) {}

  public record ActivityOffer(
      String id,
      String name,
      String description,
      MoneyAmount price,
      GeoLocation location,
      String pictureUrl,
      String bookingUrl,
      String minimumDuration) {}

  public record SearchTripOptions(
      String origin,
      String destination,
      String departureDate,
      String returnDate,
      TravelerCounts travelers,
      Boolean includeFlights,
      Boolean includeHotels,
      Boolean includeCars,
      Boolean includeActivities,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double maxResultsPerCategory) {}

  public record TripSearchResult(
      List<FlightOffer> flights,
      List<HotelOffer> hotels,
      List<CarOffer> cars,
      List<ActivityOffer> activities) {}

  public record SearchActivitiesOptions(
      Object destination,
      Dates dates,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double maxResults) {}

  public record SearchCarsOptions(
      String pickupLocation,
      String pickupDate,
      String returnDate,
      String dropoffLocation,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double maxResults) {}

  public interface Provider {
    TripSearchResult searchTripOptions(SearchTripOptions options);

    List<ActivityOffer> searchActivities(SearchActivitiesOptions options);

    List<CarOffer> searchCars(SearchCarsOptions options);
  }

  public Travel(BondRegistry registry) {
    super(
        registry,
        "travel",
        Provider.class,
        "Travel provider not configured. Bond one first using bond('travel', provider).",
        true);
  }

  public TripSearchResult searchTripOptions(SearchTripOptions options) {
    return getProvider().searchTripOptions(options);
  }

  public List<ActivityOffer> searchActivities(SearchActivitiesOptions options) {
    return getProvider().searchActivities(options);
  }

  public List<CarOffer> searchCars(SearchCarsOptions options) {
    return getProvider().searchCars(options);
  }
}
