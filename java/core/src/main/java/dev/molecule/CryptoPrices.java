package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-crypto-prices. */
public final class CryptoPrices extends RequiredBond<CryptoPrices.Provider> {
  public record CoinMarketRow(
      String id,
      String symbol,
      String name,
      String vsCurrency,
      Double price,
      Double rank,
      Double change24h,
      java.time.Instant asOf) {}

  public record CoinPriceQuote(
      String id, String vsCurrency, Double price, Double change24h, java.time.Instant asOf) {}

  public record CoinPricePoint(java.time.Instant ts, Double price) {}

  public record CoinMarketStats(
      String id,
      String vsCurrency,
      Double price,
      Double marketCap,
      Double volume24h,
      Double circulatingSupply,
      Double totalSupply,
      Double change24h,
      java.time.Instant asOf) {}

  public record ListCoinsOptions(String vsCurrency, Double limit, Double page, String order) {}

  public interface Provider {
    List<CoinMarketRow> listCoins(ListCoinsOptions options);

    CoinPriceQuote getPrice(String id, String vsCurrency);

    List<CoinPricePoint> getHistorical(String id, Double days, String vsCurrency);

    List<String> listSupportedSymbols();

    CoinMarketStats getMarketStats(String id, String vsCurrency);
  }

  public CryptoPrices(BondRegistry registry) {
    super(
        registry,
        "crypto-prices",
        Provider.class,
        "Crypto-prices provider not configured. Bond one first using bond('crypto-prices', provider).",
        true);
  }

  public List<CoinMarketRow> listCoins(ListCoinsOptions options) {
    return getProvider().listCoins(options);
  }

  public CoinPriceQuote getPrice(String id, String vsCurrency) {
    return getProvider().getPrice(id, vsCurrency);
  }

  public List<CoinPricePoint> getHistorical(String id, Double days, String vsCurrency) {
    return getProvider().getHistorical(id, days, vsCurrency);
  }

  public List<String> listSupportedSymbols() {
    return getProvider().listSupportedSymbols();
  }

  public CoinMarketStats getMarketStats(String id, String vsCurrency) {
    return getProvider().getMarketStats(id, vsCurrency);
  }
}
