package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.FxRates.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import javax.xml.stream.*;

/** Daily spot rates, including non-trading-day fallback for ECB history. */
public final class ExchangeRates implements FxRates.Provider {
  public enum Feed {
    ECB,
    OPENEXCHANGE
  }

  private static final ObjectMapper JSON = new ObjectMapper();

  private record Entry(FxDailyRates value, long expiry) {}

  private final Map<String, Entry> local = new ConcurrentHashMap<>();
  private final BondRegistry registry;
  private final Feed feed;
  private final String endpoint, appId, pivot, prefix, dailyPath, historicalPath;
  private final int timeout, ttl;
  private final Clock clock;
  private List<String> currencies;
  private long refresh;

  public ExchangeRates(BondRegistry registry, Feed feed, String appId) {
    this(
        registry,
        feed,
        feed == Feed.ECB
            ? "https://www.ecb.europa.eu/stats/eurofxref"
            : "https://openexchangerates.org/api",
        appId,
        "USD",
        10000,
        3600000,
        Clock.systemUTC());
  }

  public ExchangeRates(
      BondRegistry registry,
      Feed feed,
      String endpoint,
      String appId,
      String base,
      int timeout,
      int ttl,
      Clock clock) {
    this(
        registry,
        feed,
        endpoint,
        appId,
        base,
        timeout,
        ttl,
        clock,
        "eurofxref-daily.xml",
        "eurofxref-hist-90d.xml");
  }

  public ExchangeRates(
      BondRegistry registry,
      Feed feed,
      String endpoint,
      String appId,
      String base,
      int timeout,
      int ttl,
      Clock clock,
      String dailyPath,
      String historicalPath) {
    this.dailyPath = dailyPath;
    this.historicalPath = historicalPath;
    this.registry = registry;
    this.feed = feed;
    this.endpoint = endpoint;
    this.appId = appId;
    this.timeout = timeout;
    this.ttl = ttl;
    this.clock = clock;
    pivot = feed == Feed.ECB ? "EUR" : base;
    prefix = "molecule:fx-rates:" + feed.name().toLowerCase(Locale.ROOT) + ":";
  }

  private static String key(Instant time) {
    return time.atZone(ZoneOffset.UTC).toLocalDate().toString();
  }

  private void save(String key, FxDailyRates value) {
    if (ttl > 0) local.put(key, new Entry(value, clock.millis() + ttl));
    var cache = registry.get("cache", Cache.class);
    if (cache.isEmpty()) return;
    var n =
        JSON.createObjectNode()
            .put(
                "asOf",
                new java.time.format.DateTimeFormatterBuilder()
                    .appendInstant(3)
                    .toFormatter()
                    .format(value.asOf()));
    if (feed == Feed.OPENEXCHANGE) n.put("base", value.pivot());
    n.set("rates", JSON.valueToTree(value.rates()));
    try {
      cache.get().set(prefix + key, n, Math.max(1, ttl / 1000));
    } catch (RuntimeException unavailable) {
      cacheError();
    }
  }

  private static void cacheError() {
    System.getLogger(ExchangeRates.class.getName())
        .log(System.Logger.Level.DEBUG, "FX cache unavailable");
  }

  private FxDailyRates cached(String key) {
    var entry = local.get(key);
    if (entry != null) {
      if (clock.millis() < entry.expiry()) return entry.value();
      local.remove(key, entry);
    }
    try {
      var n =
          registry.get("cache", Cache.class).flatMap(cache -> cache.get(prefix + key)).orElse(null);
      if (n == null) return null;
      var v = snapshot(n, Instant.parse(n.required("asOf").asText()));
      if (ttl > 0) local.put(key, new Entry(v, clock.millis() + ttl));
      return v;
    } catch (RuntimeException unavailable) {
      cacheError();
      return null;
    }
  }

  private FxDailyRates snapshot(JsonNode n, Instant asOf) {
    var rates = new TreeMap<String, Double>();
    n.required("rates")
        .properties()
        .forEach(e -> rates.put(e.getKey(), e.getValue().doubleValue()));
    String base = n.path("base").asText(pivot);
    rates.put(base, 1d);
    return new FxDailyRates(base, asOf, Map.copyOf(rates));
  }

  private static String encode(String v) {
    return URLEncoder.encode(v, StandardCharsets.UTF_8);
  }

  private String fetch(String path) {
    boolean xml = feed == Feed.ECB;
    String safe =
        endpoint
            + "/"
            + path
            + (xml || path.equals("currencies.json") ? "" : "?base=" + encode(pivot));
    if (!xml && (appId == null || appId.isEmpty()))
      throw new IllegalStateException(
          "OpenExchangeRates provider is missing app_id (set OPENEXCHANGE_APP_ID or pass config.appId)");
    String url = xml ? safe : safe + (safe.contains("?") ? "&" : "?") + "app_id=" + encode(appId);
    String context = xml ? "ECB feed request" : "OpenExchange request to " + safe;
    try {
      var r =
          new Http(registry)
              .get(
                  url,
                  Map.of(
                      "responseType",
                      "text",
                      "timeout",
                      timeout,
                      "maxResponseBytes",
                      8388608,
                      "maxErrorBytes",
                      2048,
                      "headers",
                      Map.of("Accept", xml ? "application/xml, text/xml" : "application/json")));
      if (r.status() < 200 || r.status() > 299)
        throw new IllegalStateException(context + " failed with status " + r.status());
      return (String) r.data();
    } catch (Http.Failure failure) {
      if (failure.response != null)
        throw new IllegalStateException(
            context + " failed with status " + failure.response.status());
      throw new IllegalStateException(context + " failed");
    } catch (IOException failure) {
      throw new IllegalStateException(context + " failed");
    } catch (InterruptedException stopped) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("FX request interrupted");
    }
  }

  private JsonNode json(String path) {
    try {
      return JSON.readTree(fetch(path));
    } catch (IOException malformed) {
      throw new IllegalStateException("Invalid OpenExchange JSON");
    }
  }

  public static List<FxDailyRates> parseEcbXml(String xml) {
    var factory = XMLInputFactory.newFactory();
    factory.setProperty(XMLInputFactory.SUPPORT_DTD, false);
    factory.setProperty(XMLInputFactory.IS_SUPPORTING_EXTERNAL_ENTITIES, false);
    var result = new ArrayList<FxDailyRates>();
    try {
      var reader = factory.createXMLStreamReader(new StringReader(xml));
      try {
        var path = new ArrayDeque<String>();
        Instant date = null;
        var rates = new HashMap<String, Double>();
        while (reader.hasNext()) {
          int next = reader.next();
          if (next == XMLStreamConstants.DTD) throw new IllegalArgumentException("Invalid ECB XML");
          if (next == XMLStreamConstants.START_ELEMENT) {
            path.addLast(reader.getLocalName());
            if (path.size() == 3
                && path.getFirst().equals("Envelope")
                && path.getLast().equals("Cube")
                && path.toArray()[1].equals("Cube")) {
              var time = Objects.toString(reader.getAttributeValue(null, "time"), "undefined");
              try {
                date = Instant.parse(time + "T00:00:00Z");
              } catch (DateTimeException e) {
                throw new IllegalArgumentException("ECB feed contained an invalid date: " + time);
              }
              rates.clear();
              rates.put("EUR", 1d);
            } else if (date != null && path.size() == 4 && path.getLast().equals("Cube")) {
              var code = reader.getAttributeValue(null, "currency");
              var value = reader.getAttributeValue(null, "rate");
              if (code == null || code.isEmpty() || value == null) continue;
              try {
                double rate = Double.parseDouble(value);
                if (Double.isFinite(rate)) rates.put(code, rate);
              } catch (NumberFormatException malformed) {
                continue;
              }
            }
          } else if (next == XMLStreamConstants.END_ELEMENT) {
            if (path.size() == 3 && date != null) {
              result.add(new FxDailyRates("EUR", date, Map.copyOf(rates)));
              date = null;
            }
            path.removeLast();
          }
        }
      } finally {
        reader.close();
      }
    } catch (XMLStreamException invalid) {
      throw new IllegalArgumentException("Invalid ECB XML");
    }
    if (result.isEmpty())
      throw new IllegalArgumentException("ECB XML did not contain any dated <Cube> nodes");
    result.sort(Comparator.comparing(FxDailyRates::asOf).reversed());
    return List.copyOf(result);
  }

  @Override
  public FxDailyRates getDailyRates(FxRatesOptions options) {
    Instant asOf = options == null ? null : options.asOf();
    String k = asOf == null ? "latest" : key(asOf);
    if (feed == Feed.ECB && asOf != null) {
      var latest = getDailyRates(null);
      if (key(latest.asOf()).equals(k)) return latest;
    }
    var value = cached(k);
    if (value != null) return value;
    if (feed == Feed.ECB) {
      var data = parseEcbXml(fetch(asOf == null ? dailyPath : historicalPath));
      if (asOf != null) {
        var match =
            data.stream()
                .filter(row -> !row.asOf().isAfter(asOf))
                .findFirst()
                .orElseThrow(
                    () ->
                        new IllegalArgumentException(
                            "ECB historical feed has no snapshot at or before "
                                + k
                                + " (90-day window only)"));
        for (var row : data) save(key(row.asOf()), row);
        return match;
      }
      value = data.getFirst();
    } else {
      var body = json(asOf == null ? "latest.json" : "historical/" + k + ".json");
      value =
          snapshot(
              body, Instant.ofEpochMilli((long) (body.required("timestamp").asDouble() * 1000)));
    }
    save(k, value);
    if (asOf == null) save(key(value.asOf()), value);
    return value;
  }

  @Override
  public Double getRate(String from, String to, FxRatesOptions options) {
    var data = getDailyRates(options);
    if (from.equals(to)) return 1d;
    String info = (feed == Feed.ECB ? "ECB" : "OpenExchange") + " snapshot does not include ";
    if (!data.rates().containsKey(from))
      throw new IllegalArgumentException(info + "source currency: " + from);
    if (!data.rates().containsKey(to))
      throw new IllegalArgumentException(info + "target currency: " + to);
    return data.rates().get(to) / data.rates().get(from);
  }

  @Override
  public Double convert(Double amountMinor, String from, String to, FxRatesOptions options) {
    return (double) Math.round(amountMinor * getRate(from, to, options));
  }

  @Override
  public synchronized List<String> listSupportedCurrencies() {
    if (feed == Feed.ECB) return getDailyRates(null).rates().keySet().stream().sorted().toList();
    if (currencies == null || clock.millis() >= refresh) {
      currencies =
          json("currencies.json").properties().stream().map(Map.Entry::getKey).sorted().toList();
      refresh = clock.millis() + ttl;
    }
    return currencies;
  }
}
