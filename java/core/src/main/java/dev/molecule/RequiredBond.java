package dev.molecule;

/** Typed singleton bond with startup validation and late binding. */
public class RequiredBond<T> {
  private final BondRegistry registry;
  private final String key;
  private final String missing;
  private final Class<T> contract;

  protected RequiredBond(BondRegistry registry, String key, Class<T> contract) {
    this(registry, key, contract, null, true);
  }

  protected RequiredBond(
      BondRegistry registry, String key, Class<T> contract, String missing, boolean required) {
    this.missing = missing;
    this.registry = registry;
    this.key = key;
    this.contract = contract;
    if (required) registry.expectBond(key);
  }

  public final void setProvider(T provider) {
    registry.bond(key, provider);
  }

  public final T getProvider() {
    try {
      return registry.require(key, contract);
    } catch (IllegalStateException failure) {
      if (missing == null) throw failure;
      throw new IllegalStateException(missing, failure);
    }
  }

  public final boolean hasProvider() {
    return registry.get(key, contract).isPresent();
  }
}
