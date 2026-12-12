package dev.molecule;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.node.IntNode;
import java.net.URI;
import java.time.Clock;
import java.util.*;

public final class Monitoring extends RequiredBond<Monitoring.Provider> {
  public enum Status {
    operational,
    degraded,
    down
  }

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Result(Status status, Long latencyMs, String message) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Entry(
      String name,
      String category,
      String checkedAt,
      Status status,
      long latencyMs,
      String message) {}

  public record Health(Status status, Map<String, Entry> checks, String timestamp) {}

  public interface Probe {
    Result run() throws Exception;
  }

  public interface Database {
    void checkConnection() throws Exception;
  }

  public record Check(String name, String category, Probe probe) {
    public Result check() throws Exception {
      return probe.run();
    }
  }

  public record HttpOptions(
      String name,
      String category,
      Integer timeoutMs,
      Integer expectedStatus,
      Long degradedThresholdMs) {}

  public interface Provider {
    void register(Check check);

    boolean deregister(String name);

    Health runAll();

    Health getLatest();

    List<String> getRegisteredChecks();
  }

  private final BondRegistry registry;
  private final Clock clock;

  public Monitoring(BondRegistry registry) {
    this(registry, Clock.systemUTC());
  }

  public Monitoring(BondRegistry registry, Clock clock) {
    super(
        registry,
        "monitoring",
        Provider.class,
        "Monitoring provider not configured. Call setProvider() first.",
        true);
    this.registry = registry;
    this.clock = clock;
  }

  public Optional<Provider> getOptionalProvider() {
    return registry.get("monitoring", Provider.class);
  }

  public Health runAll() {
    return getProvider().runAll();
  }

  public Health getLatest() {
    return getProvider().getLatest();
  }

  public Check createDatabaseCheck(String name, String category) {
    return infrastructure("database", name, category);
  }

  public Check createCacheCheck(String name, String category) {
    return infrastructure("cache", name, category);
  }

  private Check infrastructure(String key, String name, String category) {
    boolean database = key.equals("database");
    return new Check(
        Objects.requireNonNullElse(name, key),
        Objects.requireNonNullElse(category, "infrastructure"),
        () -> {
          if (!registry.isBonded(key))
            return new Result(
                Status.down, null, (database ? "Database" : "Cache") + " bond not configured.");
          Object bound = registry.get(key, Object.class).orElse(null);
          if (database ? !(bound instanceof Database) : !(bound instanceof Cache))
            return new Result(
                Status.down,
                null,
                database ? "Database pool unavailable." : "Cache provider unavailable.");
          long start = clock.millis();
          try {
            if (database) ((Database) bound).checkConnection();
            else {
              Cache cache = (Cache) bound;
              String check = "__molecule_health_check__";
              cache.set(check, IntNode.valueOf(1), 5);
              cache.get(check);
              cache.delete(check);
            }
            return new Result(Status.operational, clock.millis() - start, null);
          } catch (Exception e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            return new Result(Status.down, clock.millis() - start, e.getMessage());
          }
        });
  }

  public Check createBondCheck(String bondType, String name, String category) {
    return new Check(
        Objects.requireNonNullElse(name, "bond:" + bondType),
        Objects.requireNonNullElse(category, "bonds"),
        () ->
            registry.isBonded(bondType)
                ? new Result(Status.operational, null, null)
                : new Result(Status.down, null, "Bond '" + bondType + "' is not registered."));
  }

  public Check createCustomCheck(String name, Probe fn, String category) {
    return new Check(name, Objects.requireNonNullElse(category, "custom"), fn);
  }

  public Check createHttpCheck(String url, HttpOptions options) {
    String host = Objects.requireNonNull(URI.create(url).getHost()).toLowerCase(Locale.ROOT);
    var o = options == null ? new HttpOptions(null, null, null, null, null) : options;
    return new Check(
        Objects.requireNonNullElse(o.name, host),
        Objects.requireNonNullElse(o.category, "external"),
        () -> {
          long start = clock.millis();
          int status;
          try {
            status =
                new Http(registry)
                    .get(
                        url,
                        Map.of(
                            "timeout",
                            Objects.requireNonNullElse(o.timeoutMs, 5000),
                            "responseType",
                            "text"))
                    .status();
          } catch (Http.Failure error) {
            if (error.response == null)
              return new Result(
                  Status.down,
                  clock.millis() - start,
                  error.isTimeout ? "Request timed out." : error.getMessage());
            status = error.response.status();
          } catch (Exception e) {
            if (e instanceof InterruptedException) Thread.currentThread().interrupt();
            return new Result(Status.down, clock.millis() - start, e.getMessage());
          }
          long ms = clock.millis() - start;
          if (o.expectedStatus != null && o.expectedStatus != 0
              ? status != o.expectedStatus
              : status < 200 || status >= 300)
            return new Result(Status.down, ms, "HTTP " + status + " response.");
          if (o.degradedThresholdMs != null
              && o.degradedThresholdMs != 0
              && ms > o.degradedThresholdMs)
            return new Result(
                Status.degraded,
                ms,
                "Response time " + ms + "ms exceeded threshold " + o.degradedThresholdMs + "ms.");
          return new Result(Status.operational, ms, null);
        });
  }
}
