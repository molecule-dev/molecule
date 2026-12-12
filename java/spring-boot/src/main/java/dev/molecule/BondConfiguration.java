package dev.molecule;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class BondConfiguration {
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
