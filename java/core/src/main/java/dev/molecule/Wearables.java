package dev.molecule;

import java.util.*;

public final class Wearables<T> {
  private final BondRegistry registry;
  private final Class<T> contract;

  public Wearables(BondRegistry registry, Class<T> contract) {
    this.registry = registry;
    this.contract = contract;
  }

  public void setProvider(String name, T provider) {
    registry.bond("wearable", name, provider);
  }

  public Optional<T> getOptionalProvider(String name) {
    return registry.get("wearable", name, contract);
  }

  public T getProvider(String name) {
    try {
      return registry.require("wearable", name, contract);
    } catch (IllegalStateException missing) {
      throw new IllegalStateException(
          "Wearable provider '"
              + name
              + "' not configured. Call setProvider('"
              + name
              + "', provider) first.",
          missing);
    }
  }

  public boolean hasProvider(String name) {
    return registry.isBonded("wearable", name);
  }

  public List<String> listProviders() {
    return List.copyOf(registry.getAll("wearable", contract).keySet());
  }
}
