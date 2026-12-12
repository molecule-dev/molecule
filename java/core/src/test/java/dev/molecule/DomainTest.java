package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.lang.reflect.*;
import java.util.*;
import java.util.function.Function;
import org.junit.jupiter.api.*;

class DomainTest {
  private static JsonNode published;

  @BeforeAll
  static void load() throws Exception {
    var node =
        new ProcessBuilder(
                "node",
                "../reference/domains.mjs",
                "calendar",
                "compliance",
                "crypto-prices",
                "drug-database",
                "equity-prices",
                "flights",
                "fx-rates",
                "hotels",
                "kyc",
                "media-streaming",
                "nutrition-database",
                "reporting",
                "sitemap",
                "travel",
                "weather",
                "web-content",
                "workflow")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    published = new ObjectMapper().readTree(node.getInputStream());
    assertEquals(0, node.waitFor());
  }

  private static Object sample(Class<?> type, int index) throws Exception {
    if (type == String.class) return "input-" + index;
    if (type == Double.class) return index + 0.125;
    if (type == Boolean.class) return true;
    if (type == List.class) return List.of(index);
    if (type == Map.class) return Map.of("index", index);
    if (type == Object.class) return new Object();
    if (type == byte[].class) return new byte[] {(byte) index};
    if (type == void.class) return null;
    if (type == Reporting.Query.class) type = Reporting.AggregateQuery.class;
    assertTrue(type.isRecord(), type.toString());
    var constructor = type.getDeclaredConstructors()[0];
    return constructor.newInstance(new Object[constructor.getParameterCount()]);
  }

  private static <P> void compare(
      String key, Class<P> contract, Function<BondRegistry, RequiredBond<P>> factory)
      throws Exception {
    var registry = new BondRegistry();
    var api = factory.apply(registry);
    var expected = published.required(key);
    assertFalse(api.hasProvider());
    assertEquals(
        expected.required("missing").asText(),
        assertThrows(IllegalStateException.class, api::getProvider).getMessage());
    if (expected.required("required").booleanValue())
      assertThrows(IllegalStateException.class, registry::validateBonds);
    else registry.validateBonds();
    var optional =
        expected.required("optional").booleanValue()
            ? api.getClass().getMethod("getOptionalProvider")
            : null;
    if (optional != null) assertEquals(Optional.empty(), optional.invoke(api));
    var calls = expected.required("calls");
    assertFalse(calls.isEmpty());
    var checked = new HashSet<String>();
    for (var method : api.getClass().getDeclaredMethods()) {
      if (!Modifier.isPublic(method.getModifiers()) || method.equals(optional)) continue;
      var name = method.getName();
      var call = calls.required(name);
      checked.add(name);
      var input = new Object[method.getParameterCount()];
      for (int i = 0; i < input.length; i++) input[i] = sample(method.getParameterTypes()[i], i);
      var output = sample(method.getReturnType(), 100);
      var trace = new ArrayList<String>();
      var provider =
          contract.cast(
              Proxy.newProxyInstance(
                  contract.getClassLoader(),
                  new Class<?>[] {contract},
                  (proxy, target, args) -> {
                    trace.add(target.getName());
                    var order = call.required(1);
                    assertEquals(order.size(), target.getParameterCount());
                    for (int i = 0; i < order.size(); i++)
                      assertSame(input[order.get(i).intValue()], args[i]);
                    return output;
                  }));
      api.setProvider(provider);
      assertSame(provider, api.getProvider());
      assertSame(provider, registry.require(key, contract));
      if (optional != null)
        assertSame(provider, ((Optional<?>) optional.invoke(api)).orElseThrow());
      assertTrue(api.hasProvider());
      registry.validateBonds();
      assertSame(output, method.invoke(api, input));
      assertEquals(List.of(call.required(0).asText()), trace);
      var failure = new IllegalArgumentException(name);
      api.setProvider(
          contract.cast(
              Proxy.newProxyInstance(
                  contract.getClassLoader(),
                  new Class<?>[] {contract},
                  (proxy, target, args) -> {
                    throw failure;
                  })));
      assertSame(
          failure,
          assertThrows(InvocationTargetException.class, () -> method.invoke(api, input))
              .getCause());
    }
    assertEquals(calls.size(), checked.size(), key);
  }

  @Test
  void calendars() throws Exception {
    compare("calendar", Calendars.Provider.class, Calendars::new);
  }

  @Test
  void compliance() throws Exception {
    compare("compliance", Compliance.Provider.class, Compliance::new);
  }

  @Test
  void cryptoPrices() throws Exception {
    compare("crypto-prices", CryptoPrices.Provider.class, CryptoPrices::new);
  }

  @Test
  void drugDatabase() throws Exception {
    compare("drug-database", DrugDatabase.Provider.class, DrugDatabase::new);
  }

  @Test
  void equityPrices() throws Exception {
    compare("equity-prices", EquityPrices.Provider.class, EquityPrices::new);
  }

  @Test
  void flights() throws Exception {
    compare("flights", Flights.Provider.class, Flights::new);
  }

  @Test
  void fxRates() throws Exception {
    compare("fx-rates", FxRates.Provider.class, FxRates::new);
  }

  @Test
  void hotels() throws Exception {
    compare("hotels", Hotels.Provider.class, Hotels::new);
  }

  @Test
  void kyc() throws Exception {
    compare("kyc", Kyc.Provider.class, Kyc::new);
  }

  @Test
  void mediaStreaming() throws Exception {
    compare("media-streaming", MediaStreaming.Provider.class, MediaStreaming::new);
  }

  @Test
  void nutritionDatabase() throws Exception {
    compare("nutrition-database", NutritionDatabase.Provider.class, NutritionDatabase::new);
  }

  @Test
  void reporting() throws Exception {
    compare("reporting", Reporting.Provider.class, Reporting::new);
  }

  @Test
  void sitemap() throws Exception {
    compare("sitemap", Sitemap.Provider.class, Sitemap::new);
  }

  @Test
  void travel() throws Exception {
    compare("travel", Travel.Provider.class, Travel::new);
  }

  @Test
  void weather() throws Exception {
    compare("weather", Weather.Provider.class, Weather::new);
  }

  @Test
  void webContent() throws Exception {
    compare("web-content", WebContent.Provider.class, WebContent::new);
  }

  @Test
  void workflows() throws Exception {
    compare("workflow", Workflows.Provider.class, Workflows::new);
  }
}
