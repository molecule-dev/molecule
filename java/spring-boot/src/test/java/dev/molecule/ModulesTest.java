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
  void swapMarketFeeds() {
    for (var eq : java.util.List.of("alpha-vantage", "iex", "polygon"))
      for (var coin : java.util.List.of("coingecko", "coinmarketcap")) {
        try (var ctx = new AnnotationConfigApplicationContext()) {
          ctx.getEnvironment()
              .getPropertySources()
              .addFirst(
                  new MapPropertySource(
                      "test",
                      Map.of(
                          "molecule.modules",
                          "@molecule/api-crypto-prices,@molecule/api-equity-prices",
                          "molecule.crypto-prices",
                          coin,
                          "molecule.equity-prices",
                          eq,
                          "ALPHA_VANTAGE_API_KEY",
                          "test",
                          "IEX_API_KEY",
                          "test",
                          "POLYGON_API_KEY",
                          "test")));
          ctx.register(Modules.class, ProviderConfiguration.class);
          ctx.refresh();
          var registry = ctx.getBean(BondRegistry.class);
          new Http(registry)
              .setClient(
                  (url, options) -> {
                    Object body;
                    if (url.contains("coingecko.com")) body = Map.of("btc", Map.of("usd", 43));
                    else if (url.contains("coinmarketcap.com"))
                      body =
                          Map.of(
                              "data",
                              Map.of("BTC", Map.of("quote", Map.of("USD", Map.of("price", 45)))));
                    else if (url.contains("alphavantage.co"))
                      body = Map.of("Global Quote", Map.of("05. price", "47"));
                    else if (url.contains("iexapis.com")) body = Map.of("latestPrice", 49);
                    else if (url.contains("polygon.io")) body = Map.of("results", Map.of("p", 51));
                    else throw new AssertionError("Unexpected feed host");
                    return new Http.Response(200, "OK", Map.of(), body, new Http.Request(url));
                  });
          assertEquals(
              coin.equals("coingecko") ? 43d : 45d,
              ctx.getBean(CryptoPrices.class).getPrice("btc", "usd").price());
          assertEquals(
              eq.equals("alpha-vantage") ? 47d : eq.equals("iex") ? 49d : 51d,
              ctx.getBean(EquityPrices.class).getQuote("TEST").price());
        }
      }
  }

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
