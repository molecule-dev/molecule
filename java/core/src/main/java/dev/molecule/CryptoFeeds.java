package dev.molecule;

import static dev.molecule.MarketHttp.*;

import com.fasterxml.jackson.databind.JsonNode;
import dev.molecule.CryptoPrices.*;
import java.time.*;
import java.time.format.*;
import java.util.*;

public final class CryptoFeeds implements CryptoPrices.Provider {
  public enum Feed {
    COINGECKO,
    COINMARKETCAP
  }

  public static final class RateLimited extends IllegalStateException {
    private static final long serialVersionUID = 1L;
    public final Long retryAfterSeconds;

    RateLimited(String name, String header, Clock clock) {
      super(name + " API rate limit exceeded (HTTP 429)");
      retryAfterSeconds = parse(header, clock);
    }

    private static Long parse(String raw, Clock clock) {
      if (raw == null || raw.isBlank()) return null;
      try {
        double seconds = Double.parseDouble(raw.trim());
        if (Double.isFinite(seconds) && seconds >= 0) return (long) seconds;
      } catch (NumberFormatException ignored) {
        /* HTTP-date is also permitted. */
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
  }

  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final MarketHttp http;
  private final Clock clock;
  private final boolean cmc;
  private final String name;
  private final Map<String, String> headers;

  public CryptoFeeds(
      BondRegistry registry, Feed feed, String key, String baseUrl, int timeout, Clock clock) {
    this.clock = clock;
    cmc = feed == Feed.COINMARKETCAP;
    name = cmc ? "CoinMarketCap" : "CoinGecko";
    boolean paid = key != null && !key.isEmpty();
    String base =
        cmc
            ? "https://pro-api.coinmarketcap.com/v1"
            : paid ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
    headers = paid ? Map.of(cmc ? "X-CMC_PRO_API_KEY" : "x-cg-pro-api-key", key) : Map.of();
    http =
        new MarketHttp(
            registry, baseUrl == null || baseUrl.isEmpty() ? base : baseUrl, name, timeout);
  }

  private JsonNode fetch(String path, String... pairs) {
    try {
      var r = http.get(path, params(pairs), headers);
      return cmc ? r.path("data") : r;
    } catch (MarketHttp.Status e) {
      if (e.status == 429) throw new RateLimited(name, e.retryAfter, clock);
      throw e;
    }
  }

  private static Double numeric(JsonNode value) {
    return value.isNumber() ? value.asDouble() : null;
  }

  private static String currency(String vs) {
    return Objects.requireNonNullElse(vs, "usd");
  }

  private static String upper(String s) {
    return s.toUpperCase(Locale.ROOT);
  }

  private static String lookup(String id) {
    return id.trim().matches("[0-9]+") ? "id" : "symbol";
  }

  private static JsonNode quote(JsonNode row, String vs) {
    var q = row.path("quote");
    return q.path(q.has(upper(vs)) ? upper(vs) : vs);
  }

  private static JsonNode first(JsonNode data, String id) {
    var row = data.path(data.hasNonNull(id) ? id : upper(id));
    return row.isArray() ? row.path(0) : row;
  }

  private Instant updated(JsonNode source, JsonNode fallback) {
    var instant =
        source.hasNonNull("last_updated")
            ? source.path("last_updated")
            : fallback.path("last_updated");
    return instant.isTextual() ? Instant.parse(instant.asText()) : clock.instant();
  }

  private JsonNode listings(double start, double limit, String vs, boolean asc) {
    return fetch(
        "/cryptocurrency/listings/latest",
        "start",
        number(start),
        "limit",
        number(limit),
        "convert",
        upper(vs),
        "sort",
        "market_cap",
        "sort_dir",
        asc ? "asc" : "desc");
  }

  @Override
  public List<CoinMarketRow> listCoins(ListCoinsOptions options) {
    var o = Objects.requireNonNullElse(options, new ListCoinsOptions(null, null, null, null));
    String vs = currency(o.vsCurrency());
    boolean asc = "market-cap-asc".equals(o.order());
    double limit = Objects.requireNonNullElse(o.limit(), 100d),
        page = Objects.requireNonNullElse(o.page(), 1d);
    var rows =
        cmc
            ? listings((page - 1) * limit + 1, limit, vs, asc)
            : fetch(
                "/coins/markets",
                "vs_currency",
                vs,
                "order",
                asc ? "market_cap_asc" : "market_cap_desc",
                "per_page",
                number(limit),
                "page",
                number(page),
                "sparkline",
                "false",
                "price_change_percentage",
                "24h");
    var result = new ArrayList<CoinMarketRow>();
    for (var row : rows) {
      var q = cmc ? quote(row, vs) : row;
      result.add(
          new CoinMarketRow(
              row.path("id").asText(),
              row.path("symbol").asText(),
              row.path("name").asText(),
              vs,
              q.path(cmc ? "price" : "current_price").asDouble(),
              numeric(row.path(cmc ? "cmc_rank" : "market_cap_rank")),
              numeric(q.path(cmc ? "percent_change_24h" : "price_change_percentage_24h")),
              updated(q, row)));
    }
    return result;
  }

  private JsonNode latest(String id, String vs) {
    return first(fetch("/cryptocurrency/quotes/latest", lookup(id), id, "convert", upper(vs)), id);
  }

  private IllegalStateException missing(String id, String what) {
    return new IllegalStateException(name + " returned no " + what + " for coin '" + id + "'");
  }

  @Override
  public CoinPriceQuote getPrice(String id, String unit) {
    var vs = currency(unit);
    var row =
        cmc
            ? latest(id, vs)
            : fetch(
                    "/simple/price",
                    "ids",
                    id,
                    "vs_currencies",
                    vs,
                    "include_24hr_change",
                    "true",
                    "include_last_updated_at",
                    "true")
                .path(id);
    if (row.isMissingNode() || row.isNull()) throw missing(id, "price data");
    var q = cmc ? quote(row, vs) : row;
    var price = numeric(q.path(cmc ? "price" : vs));
    if (price == null) throw missing(id, "'" + vs + "' price");
    var ts = numeric(row.path("last_updated_at"));
    return new CoinPriceQuote(
        id,
        vs,
        price,
        numeric(q.path(cmc ? "percent_change_24h" : vs + "_24h_change")),
        cmc
            ? updated(q, row)
            : ts == null ? clock.instant() : Instant.ofEpochMilli((long) (ts * 1000)));
  }

  private static String coin(String id) {
    return "/coins/"
        + encode(id)
            .replace("+", "%20")
            .replace("%7E", "~")
            .replace("%21", "!")
            .replace("%27", "'")
            .replace("%28", "(")
            .replace("%29", ")");
  }

  @Override
  public List<CoinPricePoint> getHistorical(String id, Double days, String unit) {
    var vs = currency(unit);
    var result = new ArrayList<CoinPricePoint>();
    if (cmc) {
      long now = clock.millis();
      double length = days != null && Double.isFinite(days) && days > 0 ? days : 1;
      var start = Instant.ofEpochMilli((long) Math.max(-8.64e15, now - length * 86400000));
      var data =
          fetch(
              "/cryptocurrency/quotes/historical",
              lookup(id),
              id,
              "time_start",
              ISO.format(start),
              "time_end",
              ISO.format(Instant.ofEpochMilli(now)),
              "convert",
              upper(vs));
      for (var sample : first(data, id).path("quotes")) {
        var price = numeric(quote(sample, vs).path("price"));
        if (price != null)
          result.add(new CoinPricePoint(Instant.parse(sample.path("timestamp").asText()), price));
      }
    } else
      for (var sample :
          fetch(coin(id) + "/market_chart", "vs_currency", vs, "days", number(days)).path("prices"))
        result.add(
            new CoinPricePoint(
                Instant.ofEpochMilli(sample.path(0).asLong()), sample.path(1).doubleValue()));
    return result;
  }

  @Override
  public List<String> listSupportedSymbols() {
    var ids = new ArrayList<String>();
    for (long start = 1; ; start += 5000) {
      var rows = cmc ? listings(start, 5000, "usd", false) : fetch("/coins/list");
      for (var r : rows) ids.add(r.path("id").asText());
      if (!cmc || rows.size() < 5000) return ids;
    }
  }

  @Override
  public CoinMarketStats getMarketStats(String id, String unit) {
    var vs = currency(unit);
    var row =
        cmc
            ? latest(id, vs)
            : fetch(
                coin(id),
                "localization",
                "false",
                "tickers",
                "false",
                "market_data",
                "true",
                "community_data",
                "false",
                "developer_data",
                "false",
                "sparkline",
                "false");
    if (cmc && (row.isMissingNode() || row.isNull())) throw missing(id, "market data");
    var q = cmc ? quote(row, vs) : row.path("market_data");
    var price = numeric(cmc ? q.path("price") : q.path("current_price").path(vs));
    if (price == null) throw missing(id, "'" + vs + "' price in market_data");
    var supply = cmc ? row : q;
    return new CoinMarketStats(
        id,
        vs,
        price,
        numeric(cmc ? q.path("market_cap") : q.path("market_cap").path(vs)),
        numeric(cmc ? q.path("volume_24h") : q.path("total_volume").path(vs)),
        numeric(supply.path("circulating_supply")),
        numeric(supply.path("total_supply")),
        numeric(q.path(cmc ? "percent_change_24h" : "price_change_percentage_24h")),
        updated(q, row));
  }
}
