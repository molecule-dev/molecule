package dev.molecule;

import dev.molecule.ProcessLifecycle.*;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.*;

public final class LifecycleService implements ProcessLifecycle.Provider {
  public static final long DEFAULT_WARMUP_TIMEOUT_MS = 45000L;
  public static final int DEFAULT_CONSECUTIVE_READY_PASSES = 2;
  public static final long DEFAULT_SHUTDOWN_TIMEOUT_MS = 25000L;

  public static long derivedFlipWaitMs(long intervalMs, long timeoutMs) {
    return 3L * intervalMs + timeoutMs + 2000L;
  }

  public static long resolveFlipWaitMs(
      Long explicitMs, Long intervalMs, Long timeoutMs, boolean production) {
    if (explicitMs != null && explicitMs >= 0) return explicitMs;
    if (intervalMs != null && timeoutMs != null && intervalMs > 0 && timeoutMs > 0)
      return derivedFlipWaitMs(intervalMs, timeoutMs);
    return production ? 5000L : 0L;
  }

  public static Optional<String> checkHealthcheckConsistency(
      long flipWaitMs, Long intervalMs, Long timeoutMs) {
    if (intervalMs == null || timeoutMs == null || intervalMs <= 0 || timeoutMs <= 0)
      return Optional.empty();
    long minimum = 2L * intervalMs + timeoutMs;
    if (flipWaitMs < minimum)
      return Optional.of(
          "SHUTDOWN_LB_FLIP_WAIT_MS ("
              + flipWaitMs
              + "ms) is shorter than 2*interval + timeout ("
              + minimum
              + "ms)");
    return Optional.empty();
  }

  private final Clock clock;
  private final long started;
  private final int requiredPasses;
  private final long defaultCheckTimeoutMs;
  private final long defaultHookTimeoutMs;
  private final long defaultWarmupStepTimeoutMs;
  private int streak, inFlight;
  private volatile State state = State.starting;
  private String reason;
  private volatile boolean warm;
  private CompletableFuture<WarmupReport> warmup;
  private CompletableFuture<List<Report>> draining;
  private CompletableFuture<ShutdownReport> shutdown;
  private final Map<String, Check> readiness = new LinkedHashMap<>(),
      liveness = new LinkedHashMap<>();
  private final Map<String, WarmupStep> steps = new LinkedHashMap<>();
  private final Map<String, DrainHook> drains = new LinkedHashMap<>();
  private final Map<String, ShutdownHook> stops = new LinkedHashMap<>();

  public LifecycleService() {
    this(
        Clock.systemUTC(),
        DEFAULT_CONSECUTIVE_READY_PASSES,
        2000L,
        10000L,
        DEFAULT_WARMUP_TIMEOUT_MS);
  }

  public LifecycleService(Clock clock, int requiredPasses) {
    this(clock, requiredPasses, 2000L, 10000L, DEFAULT_WARMUP_TIMEOUT_MS);
  }

  public LifecycleService(
      Clock clock,
      int requiredPasses,
      long defaultCheckTimeoutMs,
      long defaultHookTimeoutMs,
      long defaultWarmupStepTimeoutMs) {
    this.clock = clock;
    this.started = clock.millis();
    this.requiredPasses = Math.max(1, requiredPasses);
    this.defaultCheckTimeoutMs = defaultCheckTimeoutMs > 0 ? defaultCheckTimeoutMs : 2000L;
    this.defaultHookTimeoutMs = defaultHookTimeoutMs > 0 ? defaultHookTimeoutMs : 10000L;
    this.defaultWarmupStepTimeoutMs =
        defaultWarmupStepTimeoutMs > 0 ? defaultWarmupStepTimeoutMs : DEFAULT_WARMUP_TIMEOUT_MS;
  }

  public State state() {
    return state;
  }

  public synchronized void markReady() {
    if (state == State.starting) state = State.ready;
    warmup();
  }

  public boolean isDraining() {
    return state == State.draining || state == State.stopped;
  }

  public synchronized void startDraining(String reason) {
    if (state == State.stopped) return;
    if (reason != null) this.reason = reason;
    state = State.draining;
  }

  public synchronized Runnable beginRequest() {
    inFlight++;
    var released = new AtomicBoolean();
    return () -> {
      synchronized (this) {
        if (released.compareAndSet(false, true) && --inFlight == 0) notifyAll();
      }
    };
  }

  public synchronized int inFlightRequests() {
    return inFlight;
  }

  public synchronized boolean waitForRequestsToDrain(long timeoutMs) throws InterruptedException {
    long end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(Math.max(0, timeoutMs));
    while (inFlight > 0) {
      long left = end - System.nanoTime();
      if (left <= 0) return false;
      TimeUnit.NANOSECONDS.timedWait(this, left);
    }
    return true;
  }

  private synchronized <T> Runnable register(
      Map<String, T> map, String key, T value, boolean ordered) {
    if (ordered) map.remove(key);
    map.put(key, value);
    return () -> {
      synchronized (this) {
        if (map.get(key) == value) map.remove(key);
      }
    };
  }

  public Runnable registerReadinessCheck(Check check) {
    return register(readiness, check.name(), check, false);
  }

  public Runnable registerLivenessCheck(Check check) {
    return register(liveness, check.name(), check, false);
  }

  public Runnable registerShutdownHook(ShutdownHook hook) {
    return register(stops, hook.name(), hook, true);
  }

  public Runnable registerWarmupStep(WarmupStep step) {
    return register(steps, step.name(), step, false);
  }

  public Runnable registerDrainHook(DrainHook hook) {
    return register(drains, hook.name(), hook, true);
  }

  private synchronized <T> List<T> snapshot(Map<String, T> map) {
    return List.copyOf(map.values());
  }

  private static <T> CompletableFuture<T> async(Supplier<T> task) {
    return CompletableFuture.supplyAsync(task, Thread::startVirtualThread);
  }

  private static <T, U> List<U> parallel(List<T> items, Function<T, U> call) {
    var tasks = items.stream().map(t -> async(() -> call.apply(t))).toList();
    return tasks.stream().map(CompletableFuture::join).toList();
  }

  private CheckReport check(Check check) {
    long start = clock.millis(),
        limit = check.timeoutMs() == null ? defaultCheckTimeoutMs : check.timeoutMs();
    boolean critical = !Boolean.FALSE.equals(check.critical());
    var task = new FutureTask<>(check.check());
    Thread.startVirtualThread(task);
    try {
      var result = limit > 0 ? task.get(limit, TimeUnit.MILLISECONDS) : task.get();
      return new CheckReport(
          check.name(),
          result == null || result.ok(),
          critical,
          clock.millis() - start,
          result == null ? null : result.detail(),
          null);
    } catch (TimeoutException timeout) {
      task.cancel(true);
      return new CheckReport(
          check.name(),
          false,
          critical,
          clock.millis() - start,
          "timed out after " + limit + "ms",
          true);
    } catch (InterruptedException | ExecutionException error) {
      if (error instanceof InterruptedException) {
        task.cancel(true);
        Thread.currentThread().interrupt();
      }
      var cause = error instanceof ExecutionException ? error.getCause() : error;
      return new CheckReport(
          check.name(), false, critical, clock.millis() - start, cause.getMessage(), null);
    }
  }

  private Report execute(String name, Work work, Long limit, long fallback) {
    var outcome =
        check(
            new Check(
                name,
                () -> {
                  work.run();
                  return null;
                },
                limit == null ? fallback : limit,
                true,
                null));
    if (!outcome.ok())
      System.getLogger(LifecycleService.class.getName())
          .log(System.Logger.Level.WARNING, "Lifecycle hook failed: {0}", name);
    return new Report(
        name, outcome.ok(), outcome.durationMs(), outcome.detail(), outcome.timedOut());
  }

  private synchronized CompletableFuture<WarmupReport> warmup() {
    if (warmup == null) {
      var tasks = snapshot(steps);
      long start = clock.millis();
      warmup =
          async(
              () -> {
                var results =
                    parallel(
                        tasks,
                        t -> execute(t.name(), t.run(), t.timeoutMs(), defaultWarmupStepTimeoutMs));
                warm = true;
                return new WarmupReport(
                    results.stream().allMatch(Report::ok), clock.millis() - start, results);
              });
    }
    return warmup;
  }

  public WarmupReport runWarmup() {
    return warmup().join();
  }

  public boolean isWarm() {
    return warm;
  }

  private static boolean passed(List<CheckReport> checks) {
    return checks.stream().allMatch(c -> !c.critical() || c.ok());
  }

  public ReadinessReport isReady() {
    if (isDraining())
      return new ReadinessReport(false, state, true, warm, inFlightRequests(), List.of());
    var results = parallel(snapshot(readiness), this::check);
    synchronized (this) {
      if (!warm || state != State.ready || !passed(results)) streak = 0;
      else if (streak < requiredPasses) streak++;
      return new ReadinessReport(
          streak >= requiredPasses, state, isDraining(), warm, inFlight, results);
    }
  }

  public LivenessReport isLive() {
    var results = parallel(snapshot(liveness), this::check);
    return new LivenessReport(
        state != State.stopped && passed(results), state, clock.millis() - started, results);
  }

  public List<Report> runDrainHooks(String reason) {
    CompletableFuture<List<Report>> task;
    synchronized (this) {
      if (draining == null) {
        var hooks = snapshot(drains);
        draining =
            async(
                () ->
                    hooks.stream()
                        .sorted(
                            Comparator.comparingInt(h -> Objects.requireNonNullElse(h.order(), 0)))
                        .map(
                            h ->
                                execute(
                                    h.name(),
                                    () -> h.run().run(reason),
                                    h.timeoutMs(),
                                    defaultHookTimeoutMs))
                        .toList());
      }
      task = draining;
    }
    return task.join();
  }

  public ShutdownReport runShutdownHooks(String reason) {
    CompletableFuture<ShutdownReport> task;
    synchronized (this) {
      if (shutdown == null) {
        var hooks = snapshot(stops);
        var start = clock.millis();
        var active = inFlight;
        startDraining(reason);
        shutdown =
            async(
                () -> {
                  var results =
                      hooks.stream()
                          .sorted(
                              Comparator.comparingInt(
                                  h -> Objects.requireNonNullElse(h.order(), 0)))
                          .map(h -> execute(h.name(), h.run(), h.timeoutMs(), defaultHookTimeoutMs))
                          .toList();
                  synchronized (this) {
                    state = State.stopped;
                    return new ShutdownReport(
                        state, this.reason, clock.millis() - start, active, results);
                  }
                });
      }
      task = shutdown;
    }
    return task.join();
  }
}
