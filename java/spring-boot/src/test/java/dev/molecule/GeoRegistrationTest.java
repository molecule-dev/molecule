package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.*;

class GeoRegistrationTest {
  @Test
  void selectGeocoder() {
    for (String name : List.of("google", "photon", "mapbox", "nominatim")) {
      try (var context = new AnnotationConfigApplicationContext()) {
        context
            .getEnvironment()
            .getPropertySources()
            .addFirst(
                new MapPropertySource(
                    "test",
                    Map.of(
                        "molecule.geolocation",
                        name,
                        "GOOGLE_MAPS_API_KEY",
                        "sample",
                        "MAPBOX_ACCESS_TOKEN",
                        "sample")));
        context.register(BondConfiguration.class, ProviderConfiguration.class);
        context.refresh();
        var registry = context.getBean(BondRegistry.class);
        var geo = new Geolocation(registry);
        assertInstanceOf(
            GeoFeeds.class, registry.require("geolocation", Geolocation.Provider.class));
        assertEquals(
            0d, geo.distance(new Geolocation.LatLng(0d, 0d), new Geolocation.LatLng(0d, 0d), "km"));
      }
    }
  }
}
