package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-equity-prices. */
public final class EquityPrices extends RequiredBond<EquityPrices.Provider> {
  public record EquityQuote(
      String symbol, Double price, String currency, java.time.Instant ts, String exchange) {}

  public record EquityHistoricalBar(java.time.Instant ts, Double close) {}

  public record EquityFundamentals(
      String symbol,
      Double marketCap,
      Double peRatio,
      Double eps,
      Double dividendYield,
      String currency) {}

  public record EquitySymbolMatch(String symbol, String name, String exchange, String currency) {}

  public interface Provider {
    EquityQuote getQuote(String symbol);

    List<EquityHistoricalBar> getHistorical(String symbol, String range);

    EquityFundamentals getFundamentals(String symbol);

    List<EquitySymbolMatch> searchSymbol(String query);

    List<String> listSupportedExchanges();
  }

  public EquityPrices(BondRegistry registry) {
    super(
        registry,
        "equity-prices",
        Provider.class,
        "Equity-prices provider not configured. Call setProvider() first.",
        true);
  }

  public EquityQuote getQuote(String symbol) {
    return getProvider().getQuote(symbol);
  }

  public List<EquityHistoricalBar> getHistorical(String symbol, String range) {
    return getProvider().getHistorical(symbol, range);
  }

  public EquityFundamentals getFundamentals(String symbol) {
    return getProvider().getFundamentals(symbol);
  }

  public List<EquitySymbolMatch> searchSymbol(String query) {
    return getProvider().searchSymbol(query);
  }

  public List<String> listSupportedExchanges() {
    return getProvider().listSupportedExchanges();
  }
}
