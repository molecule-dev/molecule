package dev.molecule;

import java.util.*;
import java.util.function.*;

public final class DeployRollout extends RequiredBond<DeployRollout.Provider> {
  public interface Instance {
    String id();

    default String upstreamUrl() {
      return null;
    }
  }

  public interface Instances<I extends Instance> {
    default List<I> list() throws Exception {
      return List.of();
    }

    I create(int index) throws Exception;

    boolean waitReady(I instance, long timeoutMs) throws Exception;

    default Probe<I> serving() {
      return null;
    }

    void join(I instance) throws Exception;

    void leave(I instance) throws Exception;

    void drain(I instance, long drainMs) throws Exception;

    void destroy(I instance) throws Exception;
  }

  public interface InPlaceInstances<I extends Instance> {
    List<I> list() throws Exception;

    boolean isServing(I instance) throws Exception;

    void replace(I instance) throws Exception;

    void restore(I instance) throws Exception;
  }

  public interface Probe<I> {
    boolean serving(I instance) throws Exception;
  }

  public interface Change<I> {
    void apply(I instance) throws Exception;
  }

  public interface Sleep {
    void pause(long ms) throws InterruptedException;
  }

  public record Policy(
      Integer replicas,
      Integer maxUnavailable,
      Integer minHealthy,
      Long soakMs,
      Long soakProbeMs,
      Long soakGraceMs,
      Long drainMs,
      Long readinessTimeoutMs,
      String rollback,
      Boolean resume) {}

  public record Controls(
      Consumer<String> log, BooleanSupplier isCancelled, LongSupplier now, Sleep sleep) {
    public Controls {
      if (log == null) log = line -> {};
      if (isCancelled == null) isCancelled = () -> false;
      if (now == null) now = System::currentTimeMillis;
      if (sleep == null) sleep = Thread::sleep;
    }

    public Controls() {
      this(null, null, null, null);
    }

    void write(String line) {
      try {
        log.accept(line);
      } catch (RuntimeException ignored) {
        /* A failed observer cannot change deployment state. */
      }
    }

    boolean cancelled() {
      try {
        return isCancelled.getAsBoolean();
      } catch (RuntimeException unavailable) {
        return false;
      }
    }
  }

  public record Options<I extends Instance>(
      Instances<I> provider,
      List<I> current,
      Policy policy,
      boolean primaryServing,
      Controls controls) {
    public Options {
      current = current == null ? List.of() : List.copyOf(current);
      controls = controls == null ? new Controls() : controls;
    }
  }

  public record InPlaceOptions<I extends Instance>(
      List<I> machines,
      InPlaceInstances<I> provider,
      Change<I> apply,
      Change<I> rollback,
      Probe<String> probeServing,
      Policy policy,
      long betweenMs,
      Controls controls) {
    public InPlaceOptions {
      machines = machines == null ? List.of() : List.copyOf(machines);
      controls = controls == null ? new Controls() : controls;
    }
  }

  public record Failure(Instance instance, String step, Throwable error) {}

  public record Outcome<I extends Instance>(
      String status,
      List<I> created,
      List<I> upstreams,
      List<I> retired,
      List<Failure> failures,
      List<String> rolledBack,
      List<Failure> rollbackFailures) {
    public Outcome {
      created = List.copyOf(created);
      upstreams = List.copyOf(upstreams);
      retired = List.copyOf(retired);
      failures = List.copyOf(failures);
      rolledBack = List.copyOf(rolledBack);
      rollbackFailures = List.copyOf(rollbackFailures);
    }
  }

  public record InPlaceOutcome<I extends Instance>(List<String> applied, List<I> instances) {}

  public interface Provider {
    String name();

    <I extends Instance> Outcome<I> run(Options<I> options) throws Exception;

    <I extends Instance> InPlaceOutcome<I> runInPlace(InPlaceOptions<I> options) throws Exception;
  }

  public DeployRollout(BondRegistry registry) {
    super(
        registry,
        "deploy-rollout",
        Provider.class,
        "No deploy-rollout provider set. Bond one (e.g. @molecule/api-deploy-rollout-default) at startup.",
        false);
  }

  public <I extends Instance> Outcome<I> runRollout(Options<I> options) throws Exception {
    return getProvider().run(options);
  }

  public <I extends Instance> InPlaceOutcome<I> runInPlaceRollout(InPlaceOptions<I> options)
      throws Exception {
    return getProvider().runInPlace(options);
  }
}
