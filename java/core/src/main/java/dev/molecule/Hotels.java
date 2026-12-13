package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-hotels. */
public final class Hotels extends RequiredBond<Hotels.Provider> {
  public record GeoLocation(
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class) Double lat,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class) Double lon,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double radius) {}

  public record HotelSearchCriteria(
      String cityCode,
      GeoLocation location,
      String checkInDate,
      String checkOutDate,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double adults,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double rooms,
      List<Double> ratings) {}

  public record HotelOffersCriteria(
      String checkInDate,
      String checkOutDate,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double adults) {}

  public record HotelAddress(String countryCode, String cityName, String line, String postalCode) {}

  public record HotelSearchResult(
      String hotelId,
      String name,
      String cityCode,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double rating,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double latitude,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double longitude,
      HotelAddress address,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double distance,
      HotelPrice fromPrice) {}

  public record HotelPrice(
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double total,
      String currency) {}

  public record HotelOffer(
      String offerId,
      String hotelId,
      String checkInDate,
      String checkOutDate,
      HotelPrice price,
      String roomDescription,
      @com.fasterxml.jackson.databind.annotation.JsonSerialize(using = JsonNumber.class)
          Double adults,
      Boolean refundable,
      String rateCode) {}

  public record HotelGuestInfo(String firstName, String lastName, String email, String phone) {}

  public record HotelBooking(
      String bookingId,
      String hotelId,
      String offerId,
      HotelPrice price,
      String checkInDate,
      String checkOutDate,
      HotelGuestInfo guest,
      String confirmationNumber) {}

  public interface Provider {
    List<HotelSearchResult> searchHotels(HotelSearchCriteria criteria);

    List<HotelOffer> getHotelOffers(String hotelId, HotelOffersCriteria criteria);

    HotelBooking bookHotel(String offerId, HotelGuestInfo guestInfo);
  }

  public Hotels(BondRegistry registry) {
    super(
        registry,
        "hotels",
        Provider.class,
        "Hotels provider not configured. Bond one first using bond('hotels', provider).",
        true);
  }

  public List<HotelSearchResult> searchHotels(HotelSearchCriteria criteria) {
    return getProvider().searchHotels(criteria);
  }

  public List<HotelOffer> getHotelOffers(String hotelId, HotelOffersCriteria criteria) {
    return getProvider().getHotelOffers(hotelId, criteria);
  }

  public HotelBooking bookHotel(String offerId, HotelGuestInfo guestInfo) {
    return getProvider().bookHotel(offerId, guestInfo);
  }
}
