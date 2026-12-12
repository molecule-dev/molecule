package dev.molecule;

import java.util.*;
import java.util.concurrent.Callable;
import java.util.function.Function;

public final class ProcessLifecycle {
  public enum State {
    starting,
    ready,
    draining,
    stopped
  }

  public record Result(boolean ok, String detail) {}

  public record Check(
      String name, Callable<Result> check, Long timeoutMs, Boolean critical, String description) {}

  public record CheckReport(
      String name,
      boolean ok,
      boolean critical,
      long durationMs,
      String detail,
      Boolean timedOut) {}

  @FunctionalInterface
  public interface Work {
    void run() throws Exception;
  }

  @FunctionalInterface
  public interface Drain {
    void run(String reason) throws Exception;
  }

  public record WarmupStep(String name, Work run, Long timeoutMs) {}

  public record ShutdownHook(String name, Work run, Integer order, Long timeoutMs) {}

  public record DrainHook(String name, Drain run, Integer order, Long timeoutMs) {}

  public record Report(String name, boolean ok, long durationMs, String error, Boolean timedOut) {}

  public record WarmupReport(boolean ok, long durationMs, List<Report> steps) {}

  public record ReadinessReport(
      boolean ready,
      State state,
      boolean draining,
      boolean warm,
      int inFlightRequests,
      List<CheckReport> checks) {}

  public record LivenessReport(
      boolean live, State state, long uptimeMs, List<CheckReport> checks) {}

  public record ShutdownReport(
      State state, String reason, long durationMs, int inFlightAtStart, List<Report> hooks) {}

  public interface Provider {
    State state();

    void markReady();

    boolean isDraining();

    void startDraining(String reason);

    Runnable beginRequest();

    int inFlightRequests();

    boolean waitForRequestsToDrain(long timeoutMs) throws InterruptedException;

    Runnable registerReadinessCheck(Check check);

    Runnable registerLivenessCheck(Check check);

    Runnable registerShutdownHook(ShutdownHook hook);

    Runnable registerWarmupStep(WarmupStep step);

    WarmupReport runWarmup();

    boolean isWarm();

    Runnable registerDrainHook(DrainHook hook);

    List<Report> runDrainHooks(String reason);

    ReadinessReport isReady();

    LivenessReport isLive();

    ShutdownReport runShutdownHooks(String reason);
  }

  private enum Kind {
    READY,
    LIVE,
    SHUTDOWN,
    WARMUP,
    DRAIN
  }

  private static final String KEY = "process-lifecycle";

  private static final class Registrations extends EnumMap<Kind, List<Registration>> {
    private static final long serialVersionUID = 1L;

    Registrations() {
      super(Kind.class);
    }
  }

  private static final class Registration {
    final Function<Provider, Runnable> apply;
    Runnable cancel;

    Registration(Function<Provider, Runnable> apply) {
      this.apply = apply;
    }
  }

  private final BondRegistry registry;
  private final Registrations pending;

  public ProcessLifecycle(BondRegistry registry) {
    this.registry = registry;
    pending = registry.state(Registrations.class, Registrations::new);
  }

  public boolean hasProvider() {
    return registry.isBonded(KEY);
  }

  public Provider getProvider() {
    try {
      return registry.require(KEY, Provider.class);
    } catch (IllegalStateException ex) {
      throw new IllegalStateException(
          "No process-lifecycle provider set. Bond one (e.g. @molecule/api-process-lifecycle-express) at startup.",
          ex);
    }
  }

  public void setProvider(Provider value) {
    synchronized (registry) {
      registry.bond(KEY, value);
      for (var group : pending.values())
        for (var entry : group) entry.cancel = entry.apply.apply(value);
    }
  }

  private Runnable register(Kind kind, Function<Provider, Runnable> apply) {
    var entry = new Registration(apply);
    synchronized (registry) {
      var group = pending.computeIfAbsent(kind, k -> new ArrayList<>());
      group.add(entry);
      if (hasProvider()) entry.cancel = apply.apply(getProvider());
      return () -> {
        synchronized (registry) {
          group.remove(entry);
          if (entry.cancel != null) {
            entry.cancel.run();
            entry.cancel = null;
          }
        }
      };
    }
  }

  public void resetRegistrationsForTests() {
    synchronized (registry) {
      pending.clear();
    }
  }

  public Runnable registerReadinessCheck(Check check) {
    return register(Kind.READY, p -> p.registerReadinessCheck(check));
  }

  public Runnable registerLivenessCheck(Check check) {
    return register(Kind.LIVE, p -> p.registerLivenessCheck(check));
  }

  public Runnable registerShutdownHook(ShutdownHook hook) {
    return register(Kind.SHUTDOWN, p -> p.registerShutdownHook(hook));
  }

  public Runnable registerWarmupStep(WarmupStep step) {
    return register(Kind.WARMUP, p -> p.registerWarmupStep(step));
  }

  public Runnable registerDrainHook(DrainHook hook) {
    return register(Kind.DRAIN, p -> p.registerDrainHook(hook));
  }

  public boolean isDraining() {
    return getProvider().isDraining();
  }

  public void startDraining(String reason) {
    getProvider().startDraining(reason);
  }

  public Runnable beginRequest() {
    return getProvider().beginRequest();
  }

  public int inFlightRequests() {
    return getProvider().inFlightRequests();
  }

  public WarmupReport runWarmup() {
    return getProvider().runWarmup();
  }

  public boolean isWarm() {
    return getProvider().isWarm();
  }

  public List<Report> runDrainHooks(String reason) {
    return getProvider().runDrainHooks(reason);
  }

  public ReadinessReport isReady() {
    return getProvider().isReady();
  }

  public LivenessReport isLive() {
    return getProvider().isLive();
  }

  public ShutdownReport runShutdownHooks(String reason) {
    return getProvider().runShutdownHooks(reason);
  }
}
