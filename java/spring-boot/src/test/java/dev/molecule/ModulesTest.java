package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Import;
import org.springframework.core.env.MapPropertySource;

class ModulesTest {
  @Import({ModuleRegistrar.class, BondConfiguration.class})
  static class Modules {}

  @Test
  void injectCatalog() {
    var names = ModuleRegistrar.catalog();
    assertFalse(names.isEmpty());
    try (var context = new AnnotationConfigApplicationContext()) {
      context
          .getEnvironment()
          .getPropertySources()
          .addFirst(
              new MapPropertySource("test", Map.of("molecule.modules", String.join(",", names))));
      context.registerBean(
          Weather.Provider.class,
          () ->
              new Weather.Provider() {
                public Weather.CurrentWeather getCurrent(Weather.WeatherLocation location) {
                  throw new UnsupportedOperationException();
                }

                public java.util.List<Weather.DailyForecast> getForecast(
                    Weather.WeatherLocation location, Double days) {
                  return java.util.List.of();
                }

                public java.util.List<Weather.CurrentWeather> getHourly(
                    Weather.WeatherLocation location, Double hours) {
                  return java.util.List.of();
                }
              });
      context.register(Modules.class);
      context.refresh();
      assertSame(
          context.getBean(Weather.Provider.class), context.getBean(Weather.class).getProvider());
      for (var name : names) assertNotNull(context.getBean(name), name);
      assertEquals(
          "hello-world", context.getBean(ModuleRegistrar.Slugifier.class).slugify("Hello World"));
      assertFalse(
          context
              .getBean("@molecule/api-locales-cache", LocaleCatalog.class)
              .languages()
              .isEmpty());
      var cache = context.getBean(CacheService.class);
      assertFalse(cache.hasProvider());
      try (var memory = new MemoryCache()) {
        context.getBean(BondRegistry.class).bond("cache", memory);
        assertSame(memory, cache.getProvider());
      }
    }
  }
}
