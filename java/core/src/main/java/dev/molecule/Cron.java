package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-cron. */
public final class Cron extends RequiredBond<Cron.Provider> {
  public record CronOptions(
      String timezone,
      Boolean runOnInit,
      Double maxRuns,
      Object startDate,
      Object endDate,
      Boolean noOverlap) {}

  public record CronJob(
      String id,
      String name,
      String cron,
      String status,
      java.time.Instant lastRun,
      java.time.Instant nextRun,
      Double runCount) {}

  public record CronConfig(String timezone) {}

  public interface Provider {
    String schedule(String name, String cron, Runnable handler, CronOptions options);

    void cancel(String jobId);

    List<CronJob> list();

    void pause(String jobId);

    void resume(String jobId);

    void runNow(String jobId);

    default void close() {}
  }

  public Cron(BondRegistry registry) {
    super(
        registry,
        "cron",
        Provider.class,
        "Cron provider not configured. Bond one first using bond('cron', provider).",
        true);
  }

  public String schedule(String name, String cron, Runnable handler, CronOptions options) {
    return getProvider().schedule(name, cron, handler, options);
  }

  public void cancel(String jobId) {
    getProvider().cancel(jobId);
  }

  public List<CronJob> list() {
    return getProvider().list();
  }

  public void pause(String jobId) {
    getProvider().pause(jobId);
  }

  public void resume(String jobId) {
    getProvider().resume(jobId);
  }

  public void runNow(String jobId) {
    getProvider().runNow(jobId);
  }

  public void close() {
    getProvider().close();
  }
}
