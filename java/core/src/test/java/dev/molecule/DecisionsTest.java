package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Decisions.*;
import java.util.*;
import org.junit.jupiter.api.*;

class DecisionsTest {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static JsonNode data;

  @BeforeAll
  static void load() throws Exception {
    var proc =
        new ProcessBuilder("node", "../reference/decisions.mjs")
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    data = JSON.readTree(proc.getInputStream());
    assertEquals(0, proc.waitFor());
  }

  @Test
  void jeff() throws Exception {
    compare(Service.jeff);
  }

  @Test
  void kev() throws Exception {
    compare(Service.kev);
  }

  @Test
  void jev() throws Exception {
    compare(Service.jev);
  }

  @Test
  void laya() throws Exception {
    compare(Service.laya);
  }

  @Test
  void intern() throws Exception {
    compare(Service.intern_decision);
  }

  @Test
  void liquid() throws Exception {
    compare(Service.liquid_d1);
  }

  private static void compare(Service service) throws Exception {
    var registry = new BondRegistry();
    var providers = Decisions.providers(registry);
    var http = new Http(registry);
    var rows = data.get(service.key());
    assertEquals(74, rows.size());
    for (var row : rows) {
      var settings = row.get("config");
      var config =
          new Decisions.Config(
              "https://test.invalid///",
              settings.path("apiKey").asText("example"),
              settings.path("model").textValue(),
              settings.has("maxOptions") ? settings.get("maxOptions").intValue() : null,
              null,
              () -> Map.of("x-example", "ok"));
      var provider =
          new SystemOne(service, config, http, settings.path("decisionsUrl").asText(null));
      providers.setProvider(provider.name(), provider);
      var requests = JSON.createArrayNode();
      http.setClient(
          (url, options) -> {
            int status = row.get("codes").path(requests.size()).asInt(200);
            requests.add(
                JSON.valueToTree(
                    Map.of(
                        "url",
                        url,
                        "headers",
                        options.get("headers"),
                        "method",
                        options.get("method"),
                        "body",
                        options.get("body"))));
            var reply = row.get("reply");
            return new Http.Response(
                status,
                "",
                Map.of("retry-after", "0.001"),
                reply.isTextual() ? reply.textValue() : reply.toString(),
                new Http.Request(url));
          });
      var spec = JSON.treeToValue(row.get("spec"), Input.class);
      var current = providers.requireProviderByName(service.key());
      assertSame(provider, current);
      if (row.has("error")) {
        var error = assertThrows(Exception.class, () -> current.decide(spec));
        assertEquals(row.get("error").asText(), error.getMessage());
        if (row.has("status"))
          assertEquals(row.get("status").asInt(), assertInstanceOf(Failure.class, error).status);
      } else {
        JsonNode actual = JSON.valueToTree(current.decide(spec));
        var expected = row.get("value");
        assertTrue(
            expected.equals(
                (a, b) ->
                    a.isNumber() && b.isNumber()
                        ? Double.compare(a.doubleValue(), b.doubleValue())
                        : a.equals(b) ? 0 : 1,
                actual),
            () -> expected + " != " + actual);
      }
      assertEquals(row.get("requests"), requests);
    }
  }
}
