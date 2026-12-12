package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-scheduler. */
public final class Scheduler extends RequiredBond<Scheduler.Provider> {
  public record TaskStatus(
      String name,
      String lastRunAt,
      String nextRunAt,
      Boolean isRunning,
      String lastError,
      Double durationMs,
      Double totalRuns,
      Double totalFailures,
      String lastSuccessAt,
      Boolean enabled) {}

  public record ScheduledTask(String name, Double intervalMs, Runnable handler, Boolean enabled) {}

  public interface SchedulerTaskRunLock {
    boolean runExclusive(String taskName, Runnable run, Long holdMs);

    default void close() {}
  }

  public interface Provider {
    void schedule(ScheduledTask task);

    Boolean unschedule(String name);

    TaskStatus getStatus(String name);

    List<TaskStatus> getAllStatuses();

    void start();

    void stop();
  }

  private final BondRegistry registry;

  public Scheduler(BondRegistry registry) {
    super(
        registry,
        "scheduler",
        Provider.class,
        "Scheduler provider not configured. Call setProvider() first.",
        false);
    this.registry = registry;
  }

  public Optional<Provider> getOptionalProvider() {
    return registry.get("scheduler", Provider.class);
  }

  public void schedule(ScheduledTask task) {
    getProvider().schedule(task);
  }

  public Boolean unschedule(String name) {
    return getProvider().unschedule(name);
  }

  public TaskStatus getStatus(String name) {
    return getProvider().getStatus(name);
  }

  public List<TaskStatus> getAllStatuses() {
    return getProvider().getAllStatuses();
  }

  public void start() {
    getProvider().start();
  }

  public void stop() {
    getProvider().stop();
  }
}
