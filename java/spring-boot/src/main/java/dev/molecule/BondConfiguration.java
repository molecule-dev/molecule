package dev.molecule;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class BondConfiguration {
  @Bean
  Registration domainProviders(org.springframework.beans.factory.ListableBeanFactory beans) {
    return registry -> {
      beans
          .getBeanProvider(Calendars.Provider.class)
          .ifAvailable(provider -> registry.bond("calendar", provider));
      beans
          .getBeanProvider(Compliance.Provider.class)
          .ifAvailable(provider -> registry.bond("compliance", provider));
      beans
          .getBeanProvider(CryptoPrices.Provider.class)
          .ifAvailable(provider -> registry.bond("crypto-prices", provider));
      beans
          .getBeanProvider(DrugDatabase.Provider.class)
          .ifAvailable(provider -> registry.bond("drug-database", provider));
      beans
          .getBeanProvider(EquityPrices.Provider.class)
          .ifAvailable(provider -> registry.bond("equity-prices", provider));
      beans
          .getBeanProvider(Flights.Provider.class)
          .ifAvailable(provider -> registry.bond("flights", provider));
      beans
          .getBeanProvider(FxRates.Provider.class)
          .ifAvailable(provider -> registry.bond("fx-rates", provider));
      beans
          .getBeanProvider(Hotels.Provider.class)
          .ifAvailable(provider -> registry.bond("hotels", provider));
      beans
          .getBeanProvider(Kyc.Provider.class)
          .ifAvailable(provider -> registry.bond("kyc", provider));
      beans
          .getBeanProvider(MediaStreaming.Provider.class)
          .ifAvailable(provider -> registry.bond("media-streaming", provider));
      beans
          .getBeanProvider(NutritionDatabase.Provider.class)
          .ifAvailable(provider -> registry.bond("nutrition-database", provider));
      beans
          .getBeanProvider(Reporting.Provider.class)
          .ifAvailable(provider -> registry.bond("reporting", provider));
      beans
          .getBeanProvider(Sitemap.Provider.class)
          .ifAvailable(provider -> registry.bond("sitemap", provider));
      beans
          .getBeanProvider(Travel.Provider.class)
          .ifAvailable(provider -> registry.bond("travel", provider));
      beans
          .getBeanProvider(Weather.Provider.class)
          .ifAvailable(provider -> registry.bond("weather", provider));
      beans
          .getBeanProvider(WebContent.Provider.class)
          .ifAvailable(provider -> registry.bond("web-content", provider));
      beans
          .getBeanProvider(Workflows.Provider.class)
          .ifAvailable(provider -> registry.bond("workflow", provider));
    };
  }

  @FunctionalInterface
  public interface Registration {
    void register(BondRegistry registry);
  }

  @Bean
  public BondRegistry bondRegistry(ObjectProvider<Registration> registrations) {
    var registry = new BondRegistry();
    registrations.orderedStream().forEach(registration -> registration.register(registry));
    registry.validateBonds();
    return registry;
  }
}
