package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-geolocation. */
public final class Geolocation extends RequiredBond<Geolocation.Provider> {
  public record LatLng(Double lat, Double lng) {}

  public record AddressComponents(
      String streetNumber,
      String street,
      String city,
      String state,
      String stateCode,
      String country,
      String countryCode,
      String postalCode,
      String county,
      String neighborhood) {}

  public record GeoResult(
      Double lat,
      Double lng,
      String formattedAddress,
      AddressComponents components,
      String placeId,
      Bounds bounds) {}

  public record AutocompleteOptions(
      LatLng location,
      Double radius,
      List<String> countries,
      Double limit,
      String language,
      String sessionToken) {}

  public record PlaceSuggestion(
      String placeId, String mainText, String secondaryText, String description, LatLng location) {}

  public record TimezoneInfo(
      String timeZoneId, String timeZoneName, Double rawOffset, Double dstOffset) {}

  public record GeolocationConfig(
      String apiKey, String baseUrl, String language, String region, Double timeout) {}

  public record Bounds(LatLng northeast, LatLng southwest) {}

  public interface Provider {
    List<GeoResult> geocode(String address);

    List<GeoResult> reverseGeocode(Double lat, Double lng);

    Double distance(LatLng from, LatLng to, String unit);

    default List<PlaceSuggestion> autocomplete(String query, AutocompleteOptions options) {
      throw new UnsupportedOperationException(
          "The bonded geolocation provider does not support autocomplete.");
    }

    default TimezoneInfo getTimezone(Double lat, Double lng) {
      throw new UnsupportedOperationException(
          "The bonded geolocation provider does not support timezone lookups.");
    }
  }

  public Geolocation(BondRegistry registry) {
    super(
        registry,
        "geolocation",
        Provider.class,
        "Geolocation provider not configured. Bond one first using bond('geolocation', provider).",
        true);
  }

  public List<GeoResult> geocode(String address) {
    return getProvider().geocode(address);
  }

  public List<GeoResult> reverseGeocode(Double lat, Double lng) {
    return getProvider().reverseGeocode(lat, lng);
  }

  public Double distance(LatLng from, LatLng to, String unit) {
    return getProvider().distance(from, to, unit);
  }

  public List<PlaceSuggestion> autocomplete(String query, AutocompleteOptions options) {
    return getProvider().autocomplete(query, options);
  }

  public TimezoneInfo getTimezone(Double lat, Double lng) {
    return getProvider().getTimezone(lat, lng);
  }
}
