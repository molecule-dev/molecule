package dev.molecule;

import com.fasterxml.jackson.annotation.*;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/** Application-scoped configuration, including an environment overlay for resolved values. */
public final class Secrets {
  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Definition(
      String key,
      String description,
      Boolean required,
      String helpUrl,
      String pattern,
      String example,
      @JsonProperty("default") String fallback) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Validation(String key, boolean valid, String value, String error) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Entry(
      String key, String status, boolean required, String description, String helpUrl) {}

  public record Report(
      boolean ok, List<Entry> entries, List<Entry> missingRequired, List<Entry> missingOptional) {}

  public record Health(
      String service, boolean healthy, Long latencyMs, String error, Map<String, ?> details) {}

  public record Setup(boolean success, Map<String, String> secrets, String error, String message) {
    @Override
    public String toString() {
      return "Setup[success=" + success + "]";
    }
  }

  public interface Provisioner {
    String service();

    String displayName();

    List<Definition> secrets();

    boolean isConfigured() throws IOException;

    Setup setup(boolean nonInteractive, Provider provider, boolean sandbox) throws IOException;

    Health validate() throws IOException;

    String getSetupInstructions();
  }

  public interface Provider {
    String name();

    Optional<String> get(String key) throws IOException;

    default Map<String, String> getMany(List<String> keys) throws IOException {
      var result = new LinkedHashMap<String, String>();
      for (var k : keys) result.put(k, get(k).orElse(null));
      return result;
    }

    default void syncToEnv(List<String> keys, Map<String, String> environment) throws IOException {
      getMany(keys)
          .forEach(
              (k, v) -> {
                if (v != null) environment.put(k, v);
              });
    }

    boolean isAvailable() throws IOException;
  }

  public interface Writable extends Provider {
    void set(String key, String value) throws IOException;

    void delete(String key) throws IOException;
  }

  public static final class NotConfigured extends IllegalStateException {
    @Serial private static final long serialVersionUID = 1L;

    public int statusCode() {
      return 503;
    }

    public String errorKey() {
      return "config.notConfigured";
    }

    private NotConfigured(String message) {
      super(message);
    }
  }

  private static final Map<String, List<Definition>> CATALOG = load();

  private static Map<String, List<Definition>> load() {
    try (var in = Secrets.class.getResourceAsStream("secret-definitions.json")) {
      return new ObjectMapper()
          .readValue(in, new TypeReference<Map<String, List<Definition>>>() {});
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  public static List<Definition> definitions(String module) {
    return List.copyOf(CATALOG.getOrDefault(module, List.of()));
  }

  private final BondRegistry registry;
  private final Map<String, String> environment;
  private final Map<String, Definition> definitions = new LinkedHashMap<>();
  private final Map<String, Provisioner> provisioners = new LinkedHashMap<>();

  public Secrets(BondRegistry registry) {
    this(registry, new ConcurrentHashMap<>(System.getenv()));
  }

  public Secrets(BondRegistry registry, String[] modules) {
    this(registry);
    for (String module : modules) registerSecrets(definitions(module));
  }

  public Secrets(BondRegistry registry, Map<String, String> environment) {
    this.registry = registry;
    this.environment = environment;
    registerSecrets(definitions("@molecule/api-secrets"));
  }

  public synchronized void registerProvisioner(Provisioner provisioner) {
    provisioners.put(provisioner.service(), provisioner);
  }

  public synchronized Optional<Provisioner> getProvisioner(String service) {
    return Optional.ofNullable(provisioners.get(service));
  }

  public synchronized List<Provisioner> getAllProvisioners() {
    return List.copyOf(provisioners.values());
  }

  public Optional<Provisioner> getProvisionerForSecret(String key) {
    return getAllProvisioners().stream()
        .filter(p -> p.secrets().stream().anyMatch(d -> d.key().equals(key)))
        .findFirst();
  }

  public synchronized void registerSecret(Definition d) {
    definitions.put(d.key(), d);
  }

  public synchronized void registerSecrets(List<Definition> list) {
    list.forEach(this::registerSecret);
  }

  public synchronized List<Definition> getAllSecretDefinitions() {
    return List.copyOf(definitions.values());
  }

  public synchronized Optional<Definition> getSecretDefinition(String key) {
    return Optional.ofNullable(definitions.get(key));
  }

  public synchronized List<Definition> getSecretDefinitions(List<String> keys) {
    return keys.stream().map(definitions::get).filter(Objects::nonNull).toList();
  }

  public void setProvider(Provider provider) {
    registry.bond("secrets", provider);
  }

  public Optional<Provider> getProvider() {
    return registry.get("secrets", Provider.class);
  }

  public boolean hasProvider() {
    return getProvider().isPresent();
  }

  public Optional<String> get(String key) throws IOException {
    var provider = getProvider();
    return provider.isPresent()
        ? provider.get().get(key)
        : Optional.ofNullable(environment.get(key));
  }

  public Map<String, String> getMany(List<String> keys) throws IOException {
    var provider = getProvider();
    if (provider.isPresent()) return provider.get().getMany(keys);
    var result = new LinkedHashMap<String, String>();
    for (var k : keys) result.put(k, environment.get(k));
    return result;
  }

  public String getRequired(String key) throws IOException {
    return get(key)
        .filter(s -> !s.isEmpty())
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "Required secret '"
                        + key
                        + "' is not set. Check your environment configuration."));
  }

  public List<Validation> validate(List<Definition> defs) throws IOException {
    var results = new ArrayList<Validation>();
    for (var def : defs) {
      var value = get(def.key()).orElse("");
      String error = null;
      if (value.isEmpty() && !Boolean.FALSE.equals(def.required()))
        error = "Required secret '" + def.key() + "' is not set";
      if (!value.isEmpty()
          && def.pattern() != null
          && !Pattern.compile(def.pattern()).matcher(value).find())
        error = "Secret '" + def.key() + "' does not match expected pattern";
      results.add(new Validation(def.key(), error == null, value.isEmpty() ? null : "***", error));
    }
    return List.copyOf(results);
  }

  public boolean isConfigured(List<Definition> defs) throws IOException {
    return validate(defs).stream().allMatch(Validation::valid);
  }

  public void syncToEnv(List<String> keys) throws IOException {
    var provider = getProvider();
    if (provider.isPresent()) provider.get().syncToEnv(keys, environment);
  }

  public void resolveAll(List<String> keys) throws IOException {
    if (keys == null) keys = getAllSecretDefinitions().stream().map(Definition::key).toList();
    if (!keys.isEmpty()) syncToEnv(keys);
  }

  public Report buildConfigReport(List<String> keys) {
    var entries = new ArrayList<Entry>();
    for (var d : keys == null ? getAllSecretDefinitions() : getSecretDefinitions(keys)) {
      var value = environment.get(d.key());
      if (hasProvider())
        try {
          value = get(d.key()).orElse(value);
        } catch (IOException | RuntimeException e) {
          registry
              .getLogger()
              .debug(
                  "config report: provider lookup failed for " + d.key() + "; using process.env",
                  Map.of("error", e));
        }
      String status =
          value != null && !value.isEmpty() ? "set" : d.fallback() != null ? "default" : "missing";
      entries.add(
          new Entry(
              d.key(), status, !Boolean.FALSE.equals(d.required()), d.description(), d.helpUrl()));
    }
    var missing = entries.stream().filter(e -> e.status().equals("missing")).toList();
    var required = missing.stream().filter(Entry::required).toList();
    return new Report(
        required.isEmpty(),
        List.copyOf(entries),
        required,
        missing.stream().filter(e -> !e.required()).toList());
  }

  public Report logConfigReport(Report report) {
    var logger = registry.getLogger();
    for (var e : report.missingRequired())
      logger.warn(
          "config: "
              + e.key()
              + " is not set — "
              + Objects.requireNonNullElse(e.description(), "required by an installed integration")
              + (e.helpUrl() != null && !e.helpUrl().isEmpty()
                  ? " (get it at " + e.helpUrl() + ")"
                  : ""));
    if (!report.missingOptional().isEmpty())
      logger.info(
          "config: optional secrets not set: "
              + String.join(", ", report.missingOptional().stream().map(Entry::key).toList()));
    int n = report.entries().size(), missing = report.missingRequired().size();
    logger.info(
        "config: "
            + (n - missing)
            + "/"
            + n
            + " registered secrets configured"
            + (report.ok() ? "" : " — " + missing + " required missing (see warnings above)"));
    return report;
  }

  public NotConfigured configNotConfiguredError(String key, String capability) {
    var d = getSecretDefinition(key);
    String message =
        key
            + " is not set"
            + (capability == null || capability.isEmpty()
                ? ""
                : " — " + capability + " is disabled")
            + ".";
    return new NotConfigured(
        message
            + d.map(Definition::description).filter(s -> !s.isEmpty()).map(s -> " " + s).orElse("")
            + d.map(Definition::helpUrl)
                .filter(s -> !s.isEmpty())
                .map(s -> " Get it at " + s + " and add it to api/.env.")
                .orElse(""));
  }
}
