package dev.molecule;

public final class Passwords {
  public interface Provider {
    default boolean acceptsLength(String value) {
      return true;
    }

    String hash(String password, int saltRounds);

    boolean compare(String password, String hash);
  }

  private final BondRegistry registry;
  private final int rounds;

  public Passwords(BondRegistry registry, String saltRounds) {
    this.registry = registry;
    registry.expectBond("password");
    int value;
    try {
      value = Integer.parseInt(saltRounds);
    } catch (NumberFormatException e) {
      value = 12;
    }
    rounds = value == 0 ? 12 : Math.clamp(value, 10, 16);
  }

  public void setProvider(Provider value) {
    registry.bond("password", value);
  }

  public Provider getProvider() {
    return registry.require("password", Provider.class);
  }

  public boolean hasProvider() {
    return registry.get("password", Provider.class).isPresent();
  }

  public String hash(String password) {
    return hash(password, rounds);
  }

  public String hash(String password, int saltRounds) {
    return getProvider().hash(password, saltRounds);
  }

  public boolean compare(String password, String hash) {
    return getProvider().compare(password, hash);
  }
}
