package dev.molecule;

import static java.util.Objects.requireNonNullElse;

import dev.molecule.DeployRollout.*;
import java.util.*;

public final class DefaultRollout implements DeployRollout.Provider {
  public static final long DEFAULT_ROLLOUT_DRAIN_MS = 25000,
      DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS = 120000,
      DEFAULT_SOAK_PROBE_MS = 2000;
  public static final int DEFAULT_MIN_HEALTHY = 1;

  public String name() {
    return "default";
  }

  public record Resolved(
      int replicas,
      int minHealthy,
      long soakMs,
      long soakProbeMs,
      long soakGraceMs,
      long drainMs,
      long readinessTimeoutMs,
      String rollback,
      boolean resume) {}

  public static Resolved resolveRolloutPolicy(Policy p, int count) {
    if (p == null) p = new Policy(null, null, null, null, null, null, null, null, null, null);
    long soak = Math.max(0, requireNonNullElse(p.soakMs(), 0L));
    int floor =
        p.maxUnavailable() == null
            ? DEFAULT_MIN_HEALTHY
            : Math.max(1, count - Math.max(0, p.maxUnavailable()));
    return new Resolved(
        Math.max(1, requireNonNullElse(p.replicas(), count)),
        Math.max(1, requireNonNullElse(p.minHealthy(), floor)),
        soak,
        Math.max(1, requireNonNullElse(p.soakProbeMs(), DEFAULT_SOAK_PROBE_MS)),
        Math.max(1, requireNonNullElse(p.soakGraceMs(), soak + 60000)),
        Math.max(0, requireNonNullElse(p.drainMs(), DEFAULT_ROLLOUT_DRAIN_MS)),
        Math.max(
            1, requireNonNullElse(p.readinessTimeoutMs(), DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS)),
        requireNonNullElse(p.rollback(), "reverse"),
        requireNonNullElse(p.resume(), true));
  }

  public static final class Aborted extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public final String errorKey = "deploy-rollout.error.aborted", role, failed;
    public final transient List<String> rolledBack;
    public final transient List<Failure> rollbackFailures;
    public final transient Outcome<?> outcome;

    private Aborted(
        String message,
        String role,
        String failed,
        List<String> rolledBack,
        List<Failure> failures,
        Outcome<?> outcome,
        Throwable cause) {
      super(message, cause);
      this.role = role;
      this.failed = failed;
      this.rolledBack = List.copyOf(rolledBack);
      this.rollbackFailures = List.copyOf(failures);
      this.outcome = outcome;
    }
  }

  private static <I> boolean serving(Probe<I> probe, I instance) throws InterruptedException {
    try {
      return probe.serving(instance);
    } catch (InterruptedException e) {
      throw e;
    } catch (Exception unavailable) {
      return false;
    }
  }

  private static <I extends Instance> boolean soak(I item, Probe<I> probe, Resolved p, Controls c)
      throws InterruptedException {
    long end = c.now().getAsLong() + p.soakGraceMs;
    Long since = null;
    String label = "Instance " + item.id() + ": ";
    while (true) {
      boolean healthy = serving(probe, item);
      long at = c.now().getAsLong();
      if (healthy) {
        if (since == null) since = at;
        if (at - since >= p.soakMs) {
          c.write(label + "healthy for " + Math.round(p.soakMs / 1000.0) + " s.");
          return true;
        }
      } else {
        if (since != null) c.write(label + "stopped answering — restarting its soak window.");
        since = null;
      }
      if (at >= end) {
        c.write(label + "never stayed healthy for the soak window — giving up.");
        return false;
      }
      c.sleep().pause(Math.max(1, Math.min(p.soakProbeMs, end - at)));
    }
  }

  private static final class Grow<I extends Instance> {
    final Instances<I> provider;
    final Controls controls;
    final List<I> created = new ArrayList<>(),
        joined = new ArrayList<>(),
        retired = new ArrayList<>();
    final Set<String> attempted = new HashSet<>();
    final List<Failure> failures = new ArrayList<>();

    Grow(Options<I> o) {
      provider = o.provider();
      controls = o.controls();
    }

    Outcome<I> snapshot(String status) {
      return new Outcome<>(status, created, joined, retired, failures, List.of(), List.of());
    }

    Aborted abort(String role, String message, Throwable cause) {
      var rolled = new ArrayList<String>();
      var issues = new ArrayList<Failure>();
      for (var item : created.reversed()) {
        if (attempted.contains(item.id()))
          try {
            provider.leave(item);
          } catch (Exception e) {
            issues.add(new Failure(item, "leave", e));
            controls.write("Could not remove a new copy from the edge: " + e.getMessage() + ".");
          }
        try {
          provider.destroy(item);
          rolled.add(item.id());
        } catch (Exception e) {
          issues.add(new Failure(item, "destroy", e));
          controls.write("Could not destroy a new copy: " + e.getMessage() + ".");
        }
      }
      if (cause instanceof InterruptedException) Thread.currentThread().interrupt();
      return new Aborted(message, role, null, rolled, issues, snapshot("aborted"), cause);
    }

    void retire(I old, long drainMs) {
      try {
        provider.leave(old);
      } catch (Exception e) {
        failures.add(new Failure(old, "leave", e));
        controls.write("Could not remove an old copy from the edge: " + e.getMessage() + ".");
      }
      try {
        provider.drain(old, drainMs);
      } catch (Exception e) {
        failures.add(new Failure(old, "drain", e));
        controls.write("An old copy did not finish draining cleanly: " + e.getMessage() + ".");
      }
      try {
        provider.destroy(old);
        retired.add(old);
      } catch (Exception e) {
        failures.add(new Failure(old, "destroy", e));
        controls.write("Could not destroy an old copy: " + e.getMessage() + ".");
      }
    }
  }

  public <I extends Instance> Outcome<I> run(Options<I> o) throws Exception {
    var state = new Grow<>(o);
    var provider = o.provider();
    var c = o.controls();
    var p = resolveRolloutPolicy(o.policy(), Math.max(1, o.current().size()));
    var probe = provider.serving();
    if (p.soakMs > 0 && probe == null)
      throw new IllegalArgumentException("soakMs requires provider.isServing");
    if (p.resume)
      try {
        var listed = provider.list();
        if (listed.size() == p.replicas
            && listed.stream()
                    .map(Instance::id)
                    .filter(id -> id != null && !id.isEmpty())
                    .distinct()
                    .count()
                == listed.size()) {
          boolean healthy = true;
          if (probe != null)
            for (var item : listed)
              if (!probe.serving(item)) {
                healthy = false;
                break;
              }
          if (healthy) {
            c.write("Rollout is already complete: " + listed.size() + " instance(s) serving.");
            state.joined.addAll(listed);
            return state.snapshot("completed");
          }
        }
      } catch (InterruptedException e) {
        throw e;
      } catch (Exception e) {
        c.write("Could not list the current instances (" + e.getMessage() + "); rolling anyway.");
      }
    for (int i = 0; i < p.replicas - 1; i++) {
      if (c.cancelled())
        throw state.abort(
            "cancelled", "The deploy was cancelled before all copies were started.", null);
      I item;
      String label = "Copy " + (i + 2);
      try {
        item = provider.create(i);
      } catch (Exception e) {
        throw state.abort("create", "Could not start copy " + (i + 2) + ": " + e.getMessage(), e);
      }
      state.created.add(item);
      boolean ready;
      try {
        ready = provider.waitReady(item, p.readinessTimeoutMs);
      } catch (Exception e) {
        throw state.abort("ready", label + " did not become ready: " + e.getMessage(), e);
      }
      if (!ready) throw state.abort("ready", label + " did not become ready in time.", null);
      state.attempted.add(item.id());
      try {
        provider.join(item);
      } catch (Exception e) {
        throw state.abort("join", label + " could not join the edge: " + e.getMessage(), e);
      }
      state.joined.add(item);
      try {
        if (p.soakMs > 0 && !soak(item, probe, p, c))
          throw state.abort(
              "ready",
              label + " did not stay healthy for " + Math.round(p.soakMs / 1000.0) + " s.",
              null);
      } catch (InterruptedException e) {
        throw state.abort(
            "cancelled", "The deploy was cancelled before retiring the old instances.", e);
      }
      c.write(label + " is ready and serving.");
    }
    if (c.cancelled())
      throw state.abort(
          "cancelled", "The deploy was cancelled before retiring the old instances.", null);
    if (state.joined.isEmpty()) return state.snapshot("completed");
    int capacity = state.joined.size() + (o.primaryServing() ? 1 : 0);
    if (!o.current().isEmpty() && capacity < p.minHealthy)
      throw state.abort(
          "capacity",
          "Retiring the old set would leave "
              + capacity
              + " healthy instances, below the floor of "
              + p.minHealthy
              + ".",
          null);
    for (var old : o.current()) state.retire(old, p.drainMs);
    return state.snapshot("completed");
  }

  private static <I extends Instance> Aborted abort(
      String message,
      String role,
      String failed,
      Throwable cause,
      List<I> touched,
      Change<I> restore,
      Controls c) {
    var rolled = new ArrayList<String>();
    var errors = new ArrayList<Failure>();
    if (restore != null)
      for (var item : touched.reversed()) {
        try {
          c.write("Rolling instance " + item.id() + " back to the old build.");
          restore.apply(item);
          rolled.add(item.id());
        } catch (Exception e) {
          errors.add(new Failure(item, "restore", e));
          c.write("Could not roll instance " + item.id() + " back: " + e.getMessage());
        }
      }
    if (cause instanceof InterruptedException) Thread.currentThread().interrupt();
    return new Aborted(message, role, failed, rolled, errors, null, cause);
  }

  public <I extends Instance> InPlaceOutcome<I> runInPlace(InPlaceOptions<I> o) throws Exception {
    var provider = o.provider();
    var c = o.controls();
    var machines =
        o.machines().isEmpty() && provider != null ? List.copyOf(provider.list()) : o.machines();
    if (machines.isEmpty()) throw new IllegalArgumentException("runInPlace: no instances to roll");
    if (machines.stream()
            .map(Instance::id)
            .filter(id -> id != null && !id.isEmpty())
            .distinct()
            .count()
        != machines.size())
      throw new IllegalArgumentException(
          "runInPlace: missing or duplicate instance id in the target list");
    var p = resolveRolloutPolicy(o.policy(), machines.size());
    Probe<I> probe =
        o.probeServing() != null
            ? item -> o.probeServing().serving(item.id())
            : provider != null ? provider::isServing : null;
    Change<I> apply = o.apply() != null ? o.apply() : provider != null ? provider::replace : null;
    Change<I> restore =
        p.rollback.equals("none")
            ? null
            : o.rollback() != null ? o.rollback() : provider != null ? provider::restore : null;
    if (p.soakMs > 0 && probe == null)
      throw new IllegalArgumentException(
          "runInPlace: soakMs requires probeServing — a soak needs something to ask");
    if (machines.size() > 1 && probe == null)
      throw new IllegalArgumentException(
          "runInPlace: probeServing is required with more than one instance — without it the roll cannot prove another instance is serving before a restart");
    if (apply == null)
      throw new IllegalArgumentException("runInPlace: nothing to apply — pass apply or a provider");
    if (restore == null && p.rollback.equals("reverse"))
      throw new IllegalArgumentException(
          "runInPlace: nothing to roll back with — pass rollback or a provider");
    var touched = new ArrayList<I>();
    var applied = new ArrayList<String>();
    try {
      for (var item : machines) {
        String id = item.id();
        if (c.cancelled())
          throw abort(
              "The rollout was cancelled before the next instance.",
              "cancelled",
              null,
              null,
              touched,
              restore,
              c);
        if (machines.size() > 1) {
          int online = 0;
          for (var other : machines) if (!other.id().equals(id) && serving(probe, other)) online++;
          int floor = Math.min(p.minHealthy, machines.size() - 1);
          String status =
              online + " other " + (online == 1 ? "instance is" : "instances are") + " serving";
          if (online < floor)
            throw abort(
                "refusing to change instance "
                    + id
                    + ": "
                    + status
                    + " but "
                    + floor
                    + (floor == 1 ? " is" : " are")
                    + " required, so this step would take capacity below the floor",
                "capacity",
                id,
                null,
                touched,
                restore,
                c);
          c.write("Instance " + id + ": " + status + ".");
        }
        touched.add(item);
        try {
          apply.apply(item);
        } catch (Exception e) {
          throw abort(
              "instance " + id + " failed: " + e.getMessage(),
              "replace",
              id,
              e,
              touched,
              restore,
              c);
        }
        if (p.soakMs > 0 && !soak(item, probe, p, c))
          throw abort(
              "instance "
                  + id
                  + " did not stay healthy for "
                  + Math.round(p.soakMs / 1000.0)
                  + " s after the change — refusing to take the next instance out of rotation",
              "ready",
              id,
              null,
              touched,
              restore,
              c);
        applied.add(id);
        if (o.betweenMs() > 0 && applied.size() < machines.size()) c.sleep().pause(o.betweenMs());
      }
    } catch (InterruptedException e) {
      throw abort(
          "The rollout was cancelled before the next instance.",
          "cancelled",
          null,
          e,
          touched,
          restore,
          c);
    }
    return new InPlaceOutcome<>(List.copyOf(applied), machines);
  }

  public static String describeRolloutResult(Outcome<?> outcome, int replicas) {
    if (replicas <= 1) return null;
    int size = outcome.retired().size();
    return "Running "
        + replicas
        + " copies of this app. Replaced "
        + size
        + " old "
        + (size == 1 ? "copy" : "copies")
        + " one at a time. Each was told to finish its requests first.";
  }
}
