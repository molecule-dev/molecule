package dev.molecule;

import java.util.*;

public final class DeployTargets<T> {
  public static final String DEPLOY_TARGET_BOND_TYPE = "deploy-target";
  private final Class<T> contract;
  private final BondRegistry registry;

  public DeployTargets(BondRegistry registry, Class<T> contract) {
    this.registry = registry;
    this.contract = contract;
  }

  public void setProvider(String name, T provider) {
    registry.bond(DEPLOY_TARGET_BOND_TYPE, name, provider);
  }

  public Optional<T> getProvider(String name) {
    return registry.get(DEPLOY_TARGET_BOND_TYPE, name, contract);
  }

  public boolean hasProvider(String name) {
    return getProvider(name).isPresent();
  }

  public T requireProvider(String name) {
    return getProvider(name)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "No deploy target is bonded as '"
                        + name
                        + "'. Bond one with setProvider('"
                        + name
                        + "', provider)."));
  }

  public Map<String, T> listProviders() {
    return registry.getAll(DEPLOY_TARGET_BOND_TYPE, contract);
  }
}
