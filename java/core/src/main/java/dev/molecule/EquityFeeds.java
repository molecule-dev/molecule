package dev.molecule;

import static dev.molecule.MarketHttp.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.molecule.EquityPrices.*;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class EquityFeeds implements EquityPrices.Provider {
  public enum Feed {
    ALPHA_VANTAGE("Alpha Vantage", "https://www.alphavantage.co", "apikey"),
    IEX("IEX Cloud", "https://cloud.iexapis.com/stable", "token"),
    POLYGON("Polygon.io", "https://api.polygon.io", "apiKey");
    final String label, url, param;

    Feed(String name, String url, String param) {
      label = name;
      this.url = url;
      this.param = param;
    }

    public String sanitizeUrl(String raw) {
      return raw.replaceFirst("(?i)([?&])" + param + "=[^&]*", "$1" + param + "=REDACTED");
    }
  }

  public enum Code {
    MISSING_API_KEY,
    RATE_LIMITED,
    UPSTREAM_ERROR
  }

  public static final class Failure extends IllegalStateException {
    private static final long serialVersionUID = 1L;
    public final Code code;
    public final Long retryAfterSeconds;

    Failure(String message, Code code, Long delay) {
      super(message);
      this.code = code;
      retryAfterSeconds = delay;
    }
  }

  private record Range(String interval, int days, int alphaLimit, int polygonLimit) {}

  private static final Map<String, Range> RANGES =
      Map.of(
          "1d",
          new Range("5/minute", 1, 8, 80),
          "5d",
          new Range("30/minute", 5, 40, 80),
          "1m",
          new Range("1/day", 31, 22, 22),
          "3m",
          new Range("1/day", 92, 66, 66),
          "6m",
          new Range("1/day", 183, 132, 132),
          "1y",
          new Range("1/day", 366, 264, 264),
          "5y",
          new Range("1/week", 1825, 1320, 264),
          "max",
          new Range("1/month", 18250, Integer.MAX_VALUE, Integer.MAX_VALUE));
  private final Feed feed;
  private final Clock clock;
  private final String key, base;
  private final MarketHttp http;

  public EquityFeeds(
      BondRegistry registry, Feed feed, String key, String baseUrl, int timeout, Clock clock) {
    this.feed = feed;
    this.clock = clock;
    this.key = key;
    base =
        Objects.requireNonNullElse(baseUrl, feed.url)
            .replaceFirst(feed == Feed.IEX ? "/$" : "/+$", "");
    http = new MarketHttp(registry, base, feed.label, timeout);
  }

  private static Failure invalid(String message) {
    return new Failure(message, Code.UPSTREAM_ERROR, null);
  }

  private Long delay(String raw) {
    if (raw == null || raw.isBlank()) return null;
    try {
      double seconds = Double.parseDouble(raw.trim());
      if (Double.isFinite(seconds) && seconds >= 0) return (long) Math.ceil(seconds);
    } catch (NumberFormatException ignored) {
      /* also permit RFC 1123 */
    }
    try {
      return Math.max(
          0L,
          (ZonedDateTime.parse(raw.trim(), DateTimeFormatter.RFC_1123_DATE_TIME)
                      .toInstant()
                      .toEpochMilli()
                  - clock.millis()
                  + 999)
              / 1000);
    } catch (DateTimeException invalid) {
      return null;
    }
  }

  private Failure status(Status e, String path, String query) {
    if (feed == Feed.IEX) {
      var safe = feed.sanitizeUrl(base + path + "?" + query);
      if (e.status == 402)
        return new Failure(
            "IEX Cloud quota exhausted or payment required for " + safe + " (status 402)",
            Code.RATE_LIMITED,
            null);
      return invalid("IEX Cloud request to " + safe + " failed with status " + e.status);
    }
    if (feed == Feed.POLYGON && e.status == 429)
      return new Failure(
          "Polygon.io rate limit reached. Try again shortly.",
          Code.RATE_LIMITED,
          delay(e.retryAfter));
    return new Failure(
        feed.label + " request failed with status " + e.status,
        e.status == 429 ? Code.RATE_LIMITED : Code.UPSTREAM_ERROR,
        null);
  }

  private JsonNode get(String path, String... pairs) {
    if (key == null || key.isEmpty())
      throw new Failure(
          feed.label
              + " API key not configured. Set "
              + feed.name()
              + "_API_KEY or pass apiKey to createProvider().",
          Code.MISSING_API_KEY,
          null);
    String query = params(pairs);
    if (feed == Feed.POLYGON) query += (query.isEmpty() ? "" : "&") + params(feed.param, key);
    else if (feed == Feed.IEX) query = params(feed.param, key);
    JsonNode body;
    String name = feed == Feed.POLYGON ? "Polygon" : feed.label;
    try {
      body = http.get(path, query, Map.of(), "manual");
    } catch (Status e) {
      throw status(e, path, query);
    } catch (IllegalStateException failure) {
      throw invalid(
          name
              + (failure.getMessage().endsWith("invalid JSON")
                  ? " returned an invalid response."
                  : " request failed."));
    }
    if (feed == Feed.IEX) return body;
    if (!body.isObject()) throw invalid(name + " returned an invalid response.");
    if (feed == Feed.POLYGON) {
      if (body.path("status").isTextual()
          && !Set.of("OK", "DELAYED").contains(body.get("status").asText()))
        throw invalid("Polygon rejected the request.");
    } else {
      if (body.path("Note")
          .asText(body.path("Information").asText())
          .toLowerCase(Locale.ROOT)
          .contains("thank you for using alpha vantage"))
        throw new Failure(
            "Alpha Vantage rate limit reached. Try again shortly.", Code.RATE_LIMITED, null);
      if (body.path("Error Message").isTextual() && !body.path("Error Message").asText().isEmpty())
        throw invalid("Alpha Vantage rejected the request.");
    }
    return body;
  }

  private JsonNode alpha(String fn, String sym) {
    return get(
        "/query",
        "function",
        fn,
        "apikey",
        key,
        fn.equals("SYMBOL_SEARCH") ? "keywords" : "symbol",
        sym);
  }

  private static String path(String sym) {
    return encode(sym)
        .replace("+", "%20")
        .replace("%7E", "~")
        .replace("%21", "!")
        .replace("%27", "'")
        .replace("%28", "(")
        .replace("%29", ")");
  }

  private static String field(JsonNode row, String k) {
    String s = row.path(k).asText(null);
    return s == null || s.isEmpty() ? null : s;
  }

  private static String upper(String s) {
    return s == null ? null : s.toUpperCase(Locale.ROOT);
  }

  private static Double numeric(JsonNode value) {
    return value.isNumber() ? value.asDouble() : null;
  }

  private static Double parse(JsonNode v) {
    var s = v.asText(null);
    if (s == null || s.isEmpty()) return null;
    try {
      double n = s.isBlank() ? 0 : Double.parseDouble(s);
      return Double.isFinite(n) ? n : null;
    } catch (NumberFormatException e) {
      return null;
    }
  }

  @Override
  public EquityQuote getQuote(String sym) {
    if (feed == Feed.IEX) {
      var r = get("/stock/" + path(sym) + "/quote");
      var price = numeric(r.path(r.path("latestPrice").isNumber() ? "latestPrice" : "close"));
      var id = r.path("symbol").asText(sym);
      if (price == null) throw invalid("IEX Cloud returned no price for symbol " + id);
      return new EquityQuote(
          id,
          price,
          r.path("currency").asText("USD"),
          r.path("latestUpdate").isNumber()
              ? Instant.ofEpochMilli(r.path("latestUpdate").asLong())
              : clock.instant(),
          field(r, "primaryExchange"));
    }
    if (feed == Feed.POLYGON) {
      var r = get("/v2/last/trade/" + path(sym));
      var q = r.path("results");
      var price = numeric(q.path("p"));
      if (price == null) throw invalid("Polygon.io returned no quote for symbol " + sym);
      var t = numeric(q.path("t"));
      double ms = t == null ? clock.millis() : Math.floor(t / 1e6);
      if (Math.abs(ms) > 8.64e15) throw invalid("Polygon returned an invalid quote timestamp.");
      return new EquityQuote(
          Objects.requireNonNullElse(field(r, "ticker"), sym),
          price,
          "USD",
          Instant.ofEpochMilli((long) ms),
          null);
    }
    var q = alpha("GLOBAL_QUOTE", sym).path("Global Quote");
    if (field(q, "05. price") == null)
      throw invalid("Alpha Vantage returned no quote for symbol " + sym);
    var price = parse(q.path("05. price"));
    if (price == null)
      throw invalid(
          "Alpha Vantage returned no price for symbol " + q.path("01. symbol").asText(sym));
    String day = field(q, "07. latest trading day");
    try {
      return new EquityQuote(
          Objects.requireNonNullElse(field(q, "01. symbol"), sym),
          price,
          "USD",
          day == null ? clock.instant() : Instant.parse(day + "T00:00:00Z"),
          null);
    } catch (DateTimeException e) {
      throw invalid("Alpha Vantage returned an invalid quote timestamp.");
    }
  }

  private static void addBar(List<EquityHistoricalBar> result, String time, Double close) {
    if (close == null) return;
    try {
      result.add(new EquityHistoricalBar(Instant.parse(time), close));
    } catch (DateTimeException ignored) {
      /* invalid bars are excluded */
    }
  }

  @Override
  public List<EquityHistoricalBar> getHistorical(String sym, String range) {
    var cfg = Objects.requireNonNull(RANGES.get(range), "Unknown historical range");
    var bars = new ArrayList<EquityHistoricalBar>();
    switch (feed) {
      case IEX -> {
        var rows = get("/stock/" + path(sym) + "/chart/" + range);
        if (rows.isArray())
          for (var r : rows)
            addBar(
                bars,
                field(r, "date")
                    + "T"
                    + Objects.requireNonNullElse(field(r, "minute"), "00:00")
                    + ":00Z",
                numeric(r.path("close")));
      }
      case POLYGON -> {
        var day = LocalDate.now(clock.withZone(ZoneOffset.UTC));
        var rows =
            get(
                    "/v2/aggs/ticker/"
                        + path(sym)
                        + "/range/"
                        + cfg.interval()
                        + "/"
                        + day.minusDays(cfg.days())
                        + "/"
                        + day,
                    "adjusted",
                    "true",
                    "sort",
                    "asc",
                    "limit",
                    "5000")
                .path("results");
        if (rows.isArray())
          for (int i = Math.max(0, rows.size() - cfg.polygonLimit()); i < rows.size(); i++) {
            var r = rows.get(i);
            var t = numeric(r.path("t"));
            var close = numeric(r.path("c"));
            if (t != null && close != null && Math.abs(t) <= 8.64e15)
              bars.add(new EquityHistoricalBar(Instant.ofEpochMilli(t.longValue()), close));
          }
        bars.sort(Comparator.comparing(EquityHistoricalBar::ts));
      }
      case ALPHA_VANTAGE -> {
        boolean hourly = cfg.days() <= 5;
        var series =
            get(
                    "/query",
                    "function",
                    hourly ? "TIME_SERIES_INTRADAY" : "TIME_SERIES_DAILY",
                    "apikey",
                    key,
                    "symbol",
                    sym,
                    "outputsize",
                    cfg.days() >= 366 ? "full" : "compact",
                    "interval",
                    hourly ? "60min" : null)
                .path(hourly ? "Time Series (60min)" : "Time Series (Daily)");
        var fields = new TreeSet<String>();
        series.fieldNames().forEachRemaining(fields::add);
        for (var t : fields.stream().skip(Math.max(0, fields.size() - cfg.alphaLimit())).toList())
          addBar(
              bars,
              t.contains(" ") ? t.replace(' ', 'T') + "Z" : t + "T00:00:00Z",
              parse(series.path(t).path("4. close")));
      }
    }
    return bars;
  }

  @Override
  public EquityFundamentals getFundamentals(String sym) {
    if (feed == Feed.IEX) {
      var id = get("/stock/" + path(sym) + "/company").path("symbol").asText(sym);
      var r = get("/stock/" + path(sym) + "/stats");
      var div = numeric(r.path("dividendYield"));
      return new EquityFundamentals(
          id,
          numeric(r.path("marketcap")),
          numeric(r.path("peRatio")),
          numeric(r.path("ttmEPS")),
          div == null ? null : div / 100,
          null);
    }
    if (feed == Feed.POLYGON) {
      var details = get("/v3/reference/tickers/" + path(sym)).path("results");
      var income =
          get("/vX/reference/financials", "ticker", sym, "limit", "1")
              .path("results")
              .path(0)
              .path("financials")
              .path("income_statement");
      var diluted = income.path("diluted_earnings_per_share");
      var eps =
          numeric(
              (diluted.hasNonNull("value") ? diluted : income.path("basic_earnings_per_share"))
                  .path("value"));
      Double ratio = null;
      try {
        var price = getQuote(sym).price();
        if (eps != null && eps != 0) ratio = price / eps;
      } catch (Failure ignored) {
        /* optional quote */
      }
      return new EquityFundamentals(
          Objects.requireNonNullElse(field(details, "ticker"), sym),
          numeric(details.path("market_cap")),
          ratio,
          eps,
          null,
          upper(field(details, "currency_name")));
    }
    var r = alpha("OVERVIEW", sym);
    var c = field(r, "Currency");
    return new EquityFundamentals(
        Objects.requireNonNullElse(field(r, "Symbol"), sym),
        parse(r.path("MarketCapitalization")),
        parse(r.path("PERatio")),
        parse(r.path("EPS")),
        parse(r.path("DividendYield")),
        "None".equals(c) ? null : c);
  }

  @Override
  public List<EquitySymbolMatch> searchSymbol(String query) {
    var rows =
        switch (feed) {
          case ALPHA_VANTAGE -> alpha("SYMBOL_SEARCH", query).path("bestMatches");
          case IEX -> get("/search/" + path(query));
          case POLYGON ->
              get(
                      "/v3/reference/tickers",
                      "search",
                      query,
                      "active",
                      "true",
                      "market",
                      "stocks",
                      "limit",
                      "10")
                  .path("results");
        };
    var result = new ArrayList<EquitySymbolMatch>();
    boolean a = feed == Feed.ALPHA_VANTAGE, p = feed == Feed.POLYGON;
    if (rows.isArray())
      for (var r : rows) {
        var sym = field(r, a ? "1. symbol" : p ? "ticker" : "symbol");
        var name = field(r, a ? "2. name" : p ? "name" : "securityName");
        if (sym != null && name != null)
          result.add(
              new EquitySymbolMatch(
                  sym,
                  name,
                  field(r, a ? "4. region" : p ? "primary_exchange" : "exchange"),
                  p ? upper(field(r, "currency_name")) : field(r, a ? "8. currency" : "currency")));
      }
    return result;
  }

  @Override
  public List<String> listSupportedExchanges() {
    if (feed != Feed.POLYGON)
      return List.of(
          "NYSE",
          "NASDAQ",
          "AMEX",
          "BATS",
          "NYSE ARCA",
          feed == Feed.IEX ? "IEX" : "NYSE MKT",
          "OTC");
    var codes = new TreeSet<String>();
    for (var r : get("/v3/reference/exchanges", "asset_class", "stocks").path("results")) {
      var type = field(r, "type");
      if (type != null && !type.equals("exchange")) continue;
      var code =
          field(
              r,
              r.hasNonNull("acronym") ? "acronym" : r.hasNonNull("mic") ? "mic" : "operating_mic");
      if (code != null) codes.add(code);
    }
    return List.copyOf(codes);
  }
}
