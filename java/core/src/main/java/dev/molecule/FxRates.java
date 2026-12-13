package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-fx-rates. */
public final class FxRates extends RequiredBond<FxRates.Provider> {
  public record FxRate(String from, String to, Double rate, java.time.Instant asOf) {}

  public record FxDailyRates(String pivot, java.time.Instant asOf, Map<String, Double> rates) {}

  public record FxRatesOptions(java.time.Instant asOf) {}

  public interface Provider {
    Double getRate(String from, String to, FxRatesOptions options);

    FxDailyRates getDailyRates(FxRatesOptions options);

    Double convert(Double amountMinor, String from, String to, FxRatesOptions options);

    List<String> listSupportedCurrencies();
  }

  public FxRates(BondRegistry registry) {
    super(
        registry,
        "fx-rates",
        Provider.class,
        "FX-rates provider not configured. Call setProvider() first.",
        true);
  }

  public Double getRate(String from, String to, FxRatesOptions options) {
    return getProvider().getRate(from, to, options);
  }

  public FxDailyRates getDailyRates(FxRatesOptions options) {
    return getProvider().getDailyRates(options);
  }

  public Double convert(Double amountMinor, String from, String to, FxRatesOptions options) {
    return getProvider().convert(amountMinor, from, to, options);
  }

  public List<String> listSupportedCurrencies() {
    return getProvider().listSupportedCurrencies();
  }
}
