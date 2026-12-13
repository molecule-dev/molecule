package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class CryptoFeedsTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void coinGecko() throws Exception {
    verify(CryptoFeeds.Feed.COINGECKO);
  }

  @Test
  void coinMarketCap() throws Exception {
    verify(CryptoFeeds.Feed.COINMARKETCAP);
  }

  private void verify(CryptoFeeds.Feed feed) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/coins.mjs", feed.name())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(feed == CryptoFeeds.Feed.COINGECKO ? 170 : 171, data.get("cases").size());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var client = new CryptoPrices(registry);
    for (var row : data.get("cases")) {
      client.setProvider(
          new CryptoFeeds(registry, feed, row.get("key").asText(), null, 10000, clock));
      var calls = new java.util.concurrent.atomic.AtomicInteger();
      new Http(registry)
          .setClient(
              (url, options) -> {
                int i = calls.getAndIncrement();
                var request = row.get("requests").get(i);
                assertEquals(request.get("url").asText(), url);
                assertEquals("GET", options.get("method"));
                assertEquals(request.get("headers"), JSON.valueToTree(options.get("headers")));
                assertEquals(10000, options.get("timeout"));
                return new Http.Response(
                    row.get("status").asInt(),
                    "",
                    Map.of("Retry-After", row.get("retry").asText("")),
                    row.get("bodies").get(i),
                    new Http.Request(url));
              });
      var a = row.get("args");
      var id = a.path(0).asText(null);
      var vs = a.path(1).asText(null);
      try {
        Object value =
            switch (row.get("method").asText()) {
              case "listCoins" ->
                  client.listCoins(
                      a.isEmpty()
                          ? null
                          : JSON.treeToValue(a.get(0), CryptoPrices.ListCoinsOptions.class));
              case "getPrice" -> client.getPrice(id, vs);
              case "getMarketStats" -> client.getMarketStats(id, vs);
              case "getHistorical" ->
                  client.getHistorical(id, a.get(1).asDouble(), a.path(2).asText(null));
              case "listSupportedSymbols" -> client.listSupportedSymbols();
              default -> throw new AssertionError();
            };
        assertFalse(row.has("error"));
        FeedComparison.compare(row.get("value"), value);
      } catch (IllegalStateException error) {
        assertEquals(row.path("error").asText(), error.getMessage());
        if (row.has("delay"))
          FeedComparison.compare(
              row.get("delay"),
              assertInstanceOf(CryptoFeeds.RateLimited.class, error).retryAfterSeconds);
      }
      assertEquals(row.get("requests").size(), calls.get());
    }
  }
}
