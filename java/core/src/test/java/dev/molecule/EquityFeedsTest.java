package dev.molecule;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.*;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class EquityFeedsTest {
  private static final ObjectMapper JSON = new ObjectMapper();

  @Test
  void alphaVantage() throws Exception {
    verify(EquityFeeds.Feed.ALPHA_VANTAGE);
  }

  @Test
  void iex() throws Exception {
    verify(EquityFeeds.Feed.IEX);
  }

  @Test
  void polygon() throws Exception {
    verify(EquityFeeds.Feed.POLYGON);
  }

  private void verify(EquityFeeds.Feed feed) throws Exception {
    var p =
        new ProcessBuilder("node", "../reference/equities.mjs", feed.name())
            .redirectError(ProcessBuilder.Redirect.INHERIT)
            .start();
    var data = JSON.readTree(p.getInputStream());
    assertEquals(0, p.waitFor());
    assertEquals(118, data.get("cases").size());
    var clock = Clock.fixed(Instant.ofEpochMilli(data.get("now").asLong()), ZoneOffset.UTC);
    var registry = new BondRegistry();
    var client = new EquityPrices(registry);
    for (var row : data.get("cases")) {
      client.setProvider(
          new EquityFeeds(registry, feed, row.get("key").asText(), null, 10000, clock));
      var calls = new java.util.concurrent.atomic.AtomicInteger();
      new Http(registry)
          .setClient(
              (url, options) -> {
                int i = calls.getAndIncrement();
                var request = row.get("requests").get(i);
                assertEquals(request.get("url").asText(), url);
                assertEquals("GET", options.get("method"));
                assertEquals(request.get("headers"), JSON.valueToTree(options.get("headers")));
                assertEquals("manual", options.get("redirect"));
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
              case "getQuote" -> client.getQuote(id);
              case "getHistorical" -> client.getHistorical(id, vs);
              case "listSupportedExchanges" -> client.listSupportedExchanges();
              case "getFundamentals" -> client.getFundamentals(id);
              case "searchSymbol" -> client.searchSymbol(id);
              default -> throw new AssertionError();
            };
        assertFalse(row.has("error"));
        FeedComparison.compare(row.get("value"), value);
      } catch (EquityFeeds.Failure error) {
        assertEquals(row.path("error").asText(), error.getMessage());
        assertEquals(row.get("code").asText(), error.code.name());
        assertFalse(error.getMessage().contains("fixture"));
        FeedComparison.compare(row.get("delay"), error.retryAfterSeconds);
      }
      assertEquals(row.get("requests").size(), calls.get());
    }
  }
}
