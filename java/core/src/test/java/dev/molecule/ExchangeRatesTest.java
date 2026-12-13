package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import com.sun.net.httpserver.HttpServer;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class ExchangeRatesTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void ecbFeed() throws Exception {
    verify(ExchangeRates.Feed.ECB);
    assertThrows(
        IllegalArgumentException.class, () -> ExchangeRates.parseEcbXml("<!DOCTYPE x><Envelope/>"));
    assertThrows(IllegalArgumentException.class, () -> ExchangeRates.parseEcbXml("<Envelope/>"));
  }

  @Test
  void openExchangeFeed() throws Exception {
    verify(ExchangeRates.Feed.OPENEXCHANGE);
  }

  private void verify(ExchangeRates.Feed feed) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/fx.mjs", feed.name())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(909, data.get("cases").size());
    var calls = new java.util.concurrent.CopyOnWriteArrayList<List<String>>();
    var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            int i = calls.size();
            calls.add(
                List.of(
                    exchange.getRequestURI().toASCIIString(),
                    exchange.getRequestHeaders().getFirst("Accept")));
            var reply = data.get("responses").get(i);
            if (reply == null) {
              exchange.sendResponseHeaders(500, -1);
              return;
            }
            byte[] body = reply.get("body").asText().getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Connection", "close");
            exchange.sendResponseHeaders(reply.get("status").asInt(), body.length);
            exchange.getResponseBody().write(body);
          }
        });
    server.start();
    String origin = "http://127.0.0.1:" + server.getAddress().getPort();
    var registry = new BondRegistry();
    var api = new FxRates(registry);
    try (var cache = new MemoryCache()) {
      registry.bond("cache", cache);
      api.setProvider(create(registry, feed, origin));
      var rows = data.get("cases");
      for (int i = 0; i < rows.size(); i++) {
        var row = rows.get(i);
        if (i == rows.size() - 1) {
          cache.clear();
          api.setProvider(create(registry, feed, origin + "/fail"));
        }
        var opts =
            row.get("date").isNull()
                ? null
                : new FxRates.FxRatesOptions(Instant.parse(row.get("date").asText()));
        String from = row.get("from").asText(), to = row.get("to").asText();
        var expected = row.get("value");
        try {
          switch (row.get("op").asText()) {
            case "getDailyRates" -> {
              var rates = api.getDailyRates(opts);
              assertNotNull(expected, row.toString());
              assertEquals(expected.get("pivot").asText(), rates.pivot());
              assertEquals(Instant.parse(expected.get("asOf").asText()), rates.asOf());
              assertEquals(expected.get("rates").size(), rates.rates().size());
              expected
                  .get("rates")
                  .properties()
                  .forEach(
                      e -> assertEquals(e.getValue().asDouble(), rates.rates().get(e.getKey())));
              if (i == 0) {
                api.setProvider(create(registry, feed, origin));
                assertEquals(rates, api.getDailyRates(opts));
              }
            }
            case "getRate", "convert" -> {
              var actual =
                  row.get("op").asText().equals("getRate")
                      ? api.getRate(from, to, opts)
                      : api.convert(row.get("amount").asDouble(), from, to, opts);
              assertNotNull(expected, row.toString());
              assertEquals(expected.doubleValue(), actual);
            }
            case "listSupportedCurrencies" ->
                assertEquals(expected, JSON.valueToTree(api.listSupportedCurrencies()));
            default -> throw new AssertionError(row);
          }
          assertFalse(row.has("error"));
        } catch (IllegalStateException | IllegalArgumentException e) {
          assertEquals(
              row.path("error").asText(),
              e.getMessage().replace(origin, "https://fixture.invalid"),
              row.toString());
        }
      }
      assertEquals(data.get("requests"), JSON.valueToTree(calls));
    } finally {
      server.stop(0);
    }
  }

  private ExchangeRates create(BondRegistry registry, ExchangeRates.Feed feed, String origin) {
    return new ExchangeRates(
        registry, feed, origin, "fixture +/", "USD", 10000, 3600000, Clock.systemUTC());
  }
}
