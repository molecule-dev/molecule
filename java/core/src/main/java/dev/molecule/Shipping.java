package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-shipping. */
public final class Shipping extends RequiredBond<Shipping.Provider> {
  public record ShippingAddress(
      String name,
      String company,
      String street1,
      String street2,
      String city,
      String state,
      String postalCode,
      String country,
      String phone,
      String email) {}

  public record Parcel(
      Double length,
      Double width,
      Double height,
      Double weight,
      String distanceUnit,
      String massUnit) {}

  public record MonetaryAmount(String amount, String currency) {}

  public record DeliveryEstimate(
      java.time.Instant earliest, java.time.Instant latest, Double businessDays) {}

  public record Shipment(
      ShippingAddress from,
      ShippingAddress to,
      List<Parcel> parcels,
      String serviceLevel,
      MonetaryAmount declaredValue) {}

  public record ShippingRate(
      String carrier,
      String service,
      MonetaryAmount amount,
      DeliveryEstimate deliveryEstimate,
      String rateId) {}

  public record ShipmentQuote(String shipmentId, List<ShippingRate> rates) {}

  public record ShippingLabel(
      String id,
      String trackingNumber,
      String labelUrl,
      String carrier,
      String service,
      MonetaryAmount amount) {}

  public record TrackingEvent(
      java.time.Instant timestamp, String status, String description, String location) {}

  public record TrackingStatus(
      String carrier,
      String trackingNumber,
      String status,
      List<TrackingEvent> events,
      DeliveryEstimate estimatedDelivery) {}

  public interface Provider {
    List<String> listSupportedCarriers();

    ShipmentQuote createShipment(Shipment shipment);

    List<ShippingRate> getRates(Shipment shipment);

    ShippingLabel createLabel(String shipmentId, ShippingRate rate);

    void voidLabel(String labelId);

    TrackingStatus trackPackage(String carrier, String trackingNumber);
  }

  public Shipping(BondRegistry registry) {
    super(
        registry,
        "shipping",
        Provider.class,
        "Shipping provider not configured. Bond one first using bond('shipping', provider).",
        true);
  }

  public List<String> listSupportedCarriers() {
    return getProvider().listSupportedCarriers();
  }

  public ShipmentQuote createShipment(Shipment shipment) {
    return getProvider().createShipment(shipment);
  }

  public List<ShippingRate> getRates(Shipment shipment) {
    return getProvider().getRates(shipment);
  }

  public ShippingLabel createLabel(String shipmentId, ShippingRate rate) {
    return getProvider().createLabel(shipmentId, rate);
  }

  public void voidLabel(String labelId) {
    getProvider().voidLabel(labelId);
  }

  public TrackingStatus trackPackage(String carrier, String trackingNumber) {
    return getProvider().trackPackage(carrier, trackingNumber);
  }
}
