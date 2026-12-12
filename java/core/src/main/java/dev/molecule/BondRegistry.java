package dev.molecule;

import java.util.*;

/** Application-scoped registry. Registrations and validation are atomic within a context. */
public final class BondRegistry {
  private record Key(String type, String name) {
    Key {
      Objects.requireNonNull(type);
    }

    String label() {
      return name == null ? type : type + ":" + name;
    }
  }

  private final Map<Key, Object> providers = new LinkedHashMap<>();
  private final Set<String> expected = new LinkedHashSet<>();
  private boolean strict, verbose;
  private final Set<String> promoted = new HashSet<>();
  private final Map<Class<?>, Object> states = new HashMap<>();

  synchronized <T> T state(Class<T> type, java.util.function.Supplier<T> make) {
    return type.cast(states.computeIfAbsent(type, k -> make.get()));
  }

  synchronized void promoteIfAbsent(String type, Object provider) {
    if (!isBonded(type)) {
      bond(type, provider);
      promoted.add(type);
    }
  }

  synchronized boolean promoted(String type) {
    return promoted.contains(type);
  }

  public record Config(boolean strict, boolean verbose) {}

  public synchronized Config config() {
    return new Config(strict, verbose);
  }

  public synchronized void configure(Boolean strict, Boolean verbose) {
    if (strict != null) this.strict = strict;
    if (verbose != null) this.verbose = verbose;
  }

  public boolean isBonded(String type) {
    return isBonded(type, null);
  }

  public synchronized boolean isBonded(String type, String name) {
    return providers.containsKey(new Key(type, name));
  }

  public Logging.Logger getLogger() {
    return getLogger(Logging.CONSOLE, System.getenv("LOG_LEVEL"));
  }

  public Logging.Logger getLogger(Logging.Logger fallback, String minimum) {
    return (level, args) -> {
      var registered = get("logger", Logging.Logger.class);
      if (registered.isPresent()) registered.get().log(level, args);
      else if (level.compareTo(Logging.Level.parse(minimum)) >= 0) fallback.log(level, args);
    };
  }

  public Analytics.Sink getAnalytics() {
    return new Analytics.Sink() {
      private final Analytics.Sink fallback =
          new Analytics.Sink() {
            public void identify(Analytics.User user) {}

            public void track(Analytics.Event event) {}

            public void page(Analytics.Page page) {}
          };

      private Analytics.Sink current() {
        return get("analytics", Analytics.Sink.class).orElse(fallback);
      }

      public void identify(Analytics.User user) throws java.io.IOException {
        current().identify(user);
      }

      public void track(Analytics.Event event) throws java.io.IOException {
        current().track(event);
      }

      public void page(Analytics.Page page) throws java.io.IOException {
        current().page(page);
      }
    };
  }

  public synchronized void strict(boolean enabled) {
    strict = enabled;
  }

  public <T> void bond(String type, T provider) {
    bond(type, null, provider);
  }

  public synchronized <T> void bond(String type, String name, T provider) {
    var key = new Key(type, name);
    if (provider == null && name == null) {
      promoted.remove(type);
      providers.remove(key);
      return;
    }
    if (strict && providers.containsKey(key))
      throw new IllegalStateException(
          "Provider '" + key.label() + "' is already bonded. Unbond first or disable strict mode.");
    if (name == null) promoted.remove(type);
    providers.put(key, provider);
  }

  public synchronized <T> Optional<T> get(String type, String name, Class<T> contract) {
    return Optional.ofNullable(contract.cast(providers.get(new Key(type, name))));
  }

  public <T> Optional<T> get(String type, Class<T> contract) {
    return get(type, null, contract);
  }

  public <T> T require(String type, Class<T> contract) {
    return require(type, null, contract);
  }

  public <T> T require(String type, String name, Class<T> contract) {
    return get(type, name, contract)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "No '"
                        + new Key(type, name).label()
                        + "' provider bonded. Bond one first using bond('"
                        + type
                        + "', "
                        + (name == null ? "" : "'" + name + "', ")
                        + "provider)."));
  }

  public synchronized <T> Map<String, T> getAll(String type, Class<T> contract) {
    Map<String, T> snapshot = new LinkedHashMap<>();
    providers.forEach(
        (key, value) -> {
          if (key.type.equals(type) && key.name != null)
            snapshot.put(key.name, contract.cast(value));
        });
    return Collections.unmodifiableMap(snapshot);
  }

  public synchronized boolean unbond(String type, String name) {
    if (name == null) promoted.remove(type);
    return providers.keySet().remove(new Key(type, name));
  }

  public boolean unbond(String type) {
    return unbond(type, null);
  }

  public synchronized void unbondAll(String type) {
    promoted.remove(type);
    providers.keySet().removeIf(k -> k.type.equals(type));
  }

  public synchronized void reset() {
    promoted.clear();
    providers.clear();
  }

  public synchronized void expectBond(String type) {
    expected.add(Objects.requireNonNull(type));
  }

  public synchronized void unexpectBond(String type) {
    expected.remove(type);
  }

  public synchronized void validateBonds() {
    var missing = new ArrayList<String>();
    var named = new ArrayList<String>();
    for (String type : expected) {
      if (!providers.containsKey(new Key(type, null))) {
        (getAll(type, Object.class).isEmpty() ? missing : named).add(type);
      }
    }
    var errors = new ArrayList<String>();
    if (!missing.isEmpty())
      errors.add(
          "Missing required bond providers: "
              + String.join(", ", missing)
              + ". Wire them in setupBonds() before starting the server.");
    if (!named.isEmpty())
      errors.add(
          "Bond types expected as singletons but bonded ONLY as named providers: "
              + String.join(", ", named)
              + ". These ARE wired — the bug is the expectBond() call in the core package for each type, which no setupBonds() wiring can satisfy. Either drop that expectBond() (if the category is named and/or optional) or have its setProvider promote a provider to the singleton.");
    if (!errors.isEmpty()) throw new IllegalStateException(String.join(" ", errors));
  }
}
