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
      var contracts =
          Map.<String, Class<?>>ofEntries(
              Map.entry("templating", Templating.Provider.class),
              Map.entry("scheduler", Scheduler.Provider.class),
              Map.entry("cron", Cron.Provider.class),
              Map.entry("import-export", ImportExport.Provider.class),
              Map.entry("geolocation", Geolocation.Provider.class),
              Map.entry("esign", Esign.Provider.class),
              Map.entry("webhook", Webhook.Provider.class),
              Map.entry("video-rooms", VideoRooms.Provider.class),
              Map.entry("multi-tenancy", MultiTenancy.Provider.class),
              Map.entry("video-meetings", VideoMeetings.Provider.class),
              Map.entry("oauth-client", OAuthClient.Provider.class),
              Map.entry("image", Images.Provider.class),
              Map.entry("shipping", Shipping.Provider.class),
              Map.entry("pdf", Pdf.Provider.class),
              Map.entry("notification-center", NotificationCenter.Provider.class),
              Map.entry("emails-inbound", EmailsInbound.Provider.class));
      contracts.forEach(
          (name, contract) ->
              context
                  .getBeanFactory()
                  .registerSingleton(
                      name + "Provider",
                      java.lang.reflect.Proxy.newProxyInstance(
                          contract.getClassLoader(),
                          new Class<?>[] {contract},
                          (proxy, method, args) -> {
                            throw new AssertionError(method);
                          })));
      context.register(Modules.class);
      context.refresh();
      contracts.forEach(
          (name, contract) ->
              assertSame(
                  context.getBean(contract),
                  context.getBean(BondRegistry.class).require(name, contract)));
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
      var translator = context.getBean(I18n.class);
      assertTrue(translator.hasProvider());
      for (var entry :
          context
              .getBean("@molecule/api-locales-user", LocaleCatalog.class)
              .languages()
              .entrySet()) {
        String message = entry.getValue().messages().get("user.error.badRequest");
        if (message != null)
          assertEquals(
              message,
              translator.t(
                  "user.error.badRequest", null, new I18n.Options(null, null, entry.getKey())),
              entry.getKey());
      }
      var cache = context.getBean(CacheService.class);
      assertFalse(cache.hasProvider());
      try (var memory = new MemoryCache()) {
        context.getBean(BondRegistry.class).bond("cache", memory);
        assertSame(memory, cache.getProvider());
      }
    }
  }
}
