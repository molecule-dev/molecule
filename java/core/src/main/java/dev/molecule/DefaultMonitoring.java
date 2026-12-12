package dev.molecule;

import dev.molecule.Monitoring.*;
import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.concurrent.*;

public final class DefaultMonitoring implements Monitoring.Provider {
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Map<String, Check> checks = new LinkedHashMap<>();
  private final Logging.Logger logger;
  private final long timeout;
  private final Clock clock;
  private volatile Health latest;

  public DefaultMonitoring(BondRegistry registry, long timeoutMs, Clock clock) {
    logger = registry.getLogger();
    timeout = timeoutMs;
    this.clock = clock;
  }

  public synchronized void register(Check check) {
    checks.put(check.name(), check);
  }

  public synchronized boolean deregister(String name) {
    return checks.remove(name) != null;
  }

  public synchronized List<String> getRegisteredChecks() {
    return List.copyOf(checks.keySet());
  }

  public Health getLatest() {
    return latest;
  }

  private CompletableFuture<Entry> start(Check check) {
    long started = clock.millis();
    String at = ISO.format(Instant.ofEpochMilli(started));
    var future = new CompletableFuture<Result>();
    Thread worker =
        Thread.startVirtualThread(
            () -> {
              try {
                future.complete(check.check());
              } catch (Exception failure) {
                future.complete(new Result(Status.down, null, failure.getMessage()));
              }
            });
    return future
        .orTimeout(timeout, TimeUnit.MILLISECONDS)
        .handle(
            (value, error) -> {
              if (error != null) {
                worker.interrupt();
                value = new Result(Status.down, null, "Check timed out after " + timeout + "ms.");
              }
              long ms = value.latencyMs() == null ? clock.millis() - started : value.latencyMs();
              return new Entry(
                  check.name(), check.category(), at, value.status(), ms, value.message());
            });
  }

  public Health runAll() {
    List<Check> copy;
    synchronized (this) {
      copy = List.copyOf(checks.values());
    }
    String timestamp = ISO.format(clock.instant());
    var results = copy.stream().map(this::start).toList();
    var entries = new LinkedHashMap<String, Entry>();
    for (var task : results) {
      var entry = task.join();
      entries.put(entry.name(), entry);
    }
    var previous = latest;
    Status worst = Status.operational;
    for (var entry : entries.values()) {
      if (entry.status().ordinal() > worst.ordinal()) worst = entry.status();
      var prior = previous == null ? null : previous.checks().get(entry.name());
      var before = prior == null ? null : prior.status();
      if (entry.status() != Status.operational) {
        var detail =
            "Health check '"
                + entry.name()
                + "' is "
                + entry.status()
                + ": "
                + Objects.requireNonNullElse(entry.message(), "no details");
        if (entry.status() != before) logger.warn(detail);
        else logger.debug(detail);
      } else if (before != null && before != entry.status())
        logger.info(
            "Health check '" + entry.name() + "' recovered (was " + before + ", now operational)");
    }
    var health = new Health(worst, Collections.unmodifiableMap(entries), timestamp);
    latest = health;
    logger.debug("Health checks completed: " + worst + " (" + results.size() + " checks)");
    return health;
  }
}
