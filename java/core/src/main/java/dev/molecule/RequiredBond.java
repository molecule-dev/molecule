package dev.molecule;

/** Typed singleton bond with startup validation and late binding. */
public class RequiredBond<T> {
  private final BondRegistry registry;
  private final String key;
  private final Class<T> contract;

  protected RequiredBond(BondRegistry registry, String key, Class<T> contract) {
    this.registry = registry;
    this.key = key;
    this.contract = contract;
    registry.expectBond(key);
  }

  public final void setProvider(T provider) {
    registry.bond(key, provider);
  }

  public final T getProvider() {
    return registry.require(key, contract);
  }

  public final boolean hasProvider() {
    return registry.get(key, contract).isPresent();
  }
}
