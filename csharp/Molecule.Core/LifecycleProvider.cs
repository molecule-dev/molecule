using System.Globalization;
using System.Runtime.InteropServices;

namespace Molecule.Core;

public interface IClosableServer
{
  void Close(Action<Exception?>? callback = null);
  void CloseIdleConnections() { }
  void CloseAllConnections() { }
}

public sealed class LifecycleLogger(
  Action<string, object?>? info = null,
  Action<string, object?>? warn = null,
  Action<string, object?>? error = null,
  Action<string, object?>? debug = null)
{
  public static readonly LifecycleLogger Default = new(
    (message, context) => Console.WriteLine(context == null ? $"[lifecycle] {message}" : $"[lifecycle] {message} {context}"),
    (message, context) => Console.Error.WriteLine(context == null ? $"[lifecycle] {message}" : $"[lifecycle] {message} {context}"),
    (message, context) => Console.Error.WriteLine(context == null ? $"[lifecycle] {message}" : $"[lifecycle] {message} {context}"),
    (_, _) => { });

  public static readonly LifecycleLogger Quiet = new((_, _) => { }, (_, _) => { }, (_, _) => { }, (_, _) => { });

  public void Info(string message, object? context = null) { if (info != null) info(message, context); else Default.Info(message, context); }
  public void Warn(string message, object? context = null) { if (warn != null) warn(message, context); else Default.Warn(message, context); }
  public void Error(string message, object? context = null) { if (error != null) error(message, context); else Default.Error(message, context); }
  public void Debug(string message, object? context = null) { if (debug != null) debug(message, context); else Default.Debug(message, context); }
}

public sealed record WarmupGateOptions(
  int? TimeoutMs = null,
  int? ConsecutivePasses = null,
  TimeProvider? Time = null,
  LifecycleLogger? Logger = null);

public sealed record WarmupGateRunOptions(
  int? TimeoutMs = null,
  LifecycleLogger? Logger = null);

public sealed class WarmupGate
{
  public const int DefaultWarmupTimeoutMs = 45_000;
  public const int DefaultConsecutiveReadyPasses = 2;

  private readonly object gate = new();
  private readonly int defaultTimeoutMs;
  private readonly int requiredPasses;
  private readonly TimeProvider clock;
  private readonly LifecycleLogger log;
  private readonly List<LifecycleHook> steps = [];
  private bool settled;
  private Task<WarmupReport>? runPromise;
  private long generation;
  private int streak;

  public WarmupGate(WarmupGateOptions? options = null)
  {
    defaultTimeoutMs = options?.TimeoutMs ?? DefaultWarmupTimeoutMs;
    requiredPasses = Math.Max(1, options?.ConsecutivePasses ?? DefaultConsecutiveReadyPasses);
    clock = options?.Time ?? TimeProvider.System;
    log = options?.Logger ?? LifecycleLogger.Default;
  }

  public static WarmupGate CreateWarmupGate(WarmupGateOptions? options = null) => new(options);

  private long Now => clock.GetUtcNow().ToUnixTimeMilliseconds();

  public Action RegisterStep(LifecycleHook step)
  {
    lock (gate)
    {
      var index = steps.FindIndex(other => other.Name == step.Name);
      if (index >= 0) steps[index] = step; else steps.Add(step);
    }
    return () => { lock (gate) steps.RemoveAll(other => ReferenceEquals(other, step)); };
  }

  public Task<WarmupReport> Run(IEnumerable<LifecycleHook>? extraSteps = null, WarmupGateRunOptions? options = null)
  {
    lock (gate)
    {
      if (runPromise != null) return runPromise;
      var passGeneration = generation;
      var passTimeoutMs = options?.TimeoutMs ?? defaultTimeoutMs;
      var passLog = options?.Logger ?? log;
      var started = Now;
      LifecycleHook[] all = extraSteps == null ? steps.ToArray() : [.. steps, .. extraSteps];
      return runPromise = RunPassAsync(all, passGeneration, passTimeoutMs, passLog, started);
    }
  }

  private async Task<WarmupReport> RunPassAsync(LifecycleHook[] all, long passGeneration, int passTimeoutMs, LifecycleLogger passLog, long started)
  {
    if (all.Length > 0) await Task.Yield();
    HookReport[] results = all.Length == 0
      ? []
      : await Task.WhenAll(all.Select(step => RunStepAsync(step, passTimeoutMs, passLog)));
    var report = new WarmupReport(results.All(r => r.Ok), Now - started, results);
    lock (gate)
    {
      if (passGeneration == generation) settled = true;
    }
    return report;
  }

  private async Task<HookReport> RunStepAsync(LifecycleHook step, int passTimeoutMs, LifecycleLogger passLog)
  {
    var started = Now;
    var timeoutMs = step.TimeoutMs ?? passTimeoutMs;
    try
    {
      var work = step.Run(null);
      try
      {
        await work.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(0, timeoutMs)), clock);
      }
      catch (TimeoutException) when (!work.IsCompleted)
      {
        _ = work.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
        passLog.Warn($"Warm-up step '{step.Name}' did not settle within {timeoutMs}ms; readiness opens when the pass settles.");
        return new(step.Name, false, Now - started, $"timed out after {timeoutMs}ms", true);
      }
      return new(step.Name, true, Now - started);
    }
    catch (Exception error)
    {
      passLog.Error($"Warm-up step '{step.Name}' failed; readiness opens when the pass settles.", new { error });
      return new(step.Name, false, Now - started, error.Message);
    }
  }

  public bool IsSettled() { lock (gate) return settled; }

  public void MarkSettled() { lock (gate) settled = true; }

  public bool Observe(bool passing)
  {
    lock (gate)
    {
      if (!settled || !passing)
      {
        streak = 0;
        return false;
      }
      streak++;
      return streak >= requiredPasses;
    }
  }

  public void Reset()
  {
    lock (gate)
    {
      settled = false;
      runPromise = null;
      generation++;
      streak = 0;
    }
  }
}

public sealed record HealthcheckDeclaration(double? IntervalMs = null, double? TimeoutMs = null);

public sealed record GracefulShutdownOptions(
  IClosableServer Server,
  IProcessLifecycle Provider,
  int? DrainTimeoutMs = null,
  double? FlipWaitMs = null,
  Action<int>? Exit = null,
  string[]? Signals = null,
  LifecycleLogger? Logger = null,
  Bonds? Bonds = null,
  Func<string, string?>? Environment = null,
  TimeProvider? Time = null);

public sealed class GracefulShutdownHandle(Func<string?, Task> stop, Action uninstall)
{
  public Task Stop(string? signal = "SIGTERM") => stop(signal ?? "SIGTERM");
  public void Uninstall() => uninstall();
}

public static class LifecycleShutdown
{
  public const int HealthcheckMarginMs = 2_000;
  public const int DefaultDrainTimeoutMs = 25_000;
  public const int ProductionDefaultFlipWaitMs = 5_000;

  public static double? ReadLifecycleNumber(string key, Bonds? bonds = null, Func<string, string?>? environment = null)
  {
    try
    {
      var configProvider = bonds?.Get<IConfigProvider>("config");
      if (configProvider != null)
      {
        var value = configProvider.Get(key);
        if (!string.IsNullOrWhiteSpace(value))
        {
          var configured = Config.ParseNumber(value);
          if (configured is { } finite && double.IsFinite(finite)) return finite;
        }
      }
    }
    catch (Exception)
    {
      // A provider that cannot answer this key is not a shutdown failure — fall through.
    }
    var raw = environment != null ? environment(key) : Environment.GetEnvironmentVariable(key);
    if (string.IsNullOrWhiteSpace(raw)) return null;
    var parsed = Config.ParseNumber(raw);
    return parsed is { } valueNumber && double.IsFinite(valueNumber) ? valueNumber : null;
  }

  public static double ResolveLifecycleNumber(string key, double fallback, Bonds? bonds = null, Func<string, string?>? environment = null) =>
    ReadLifecycleNumber(key, bonds, environment) ?? fallback;

  public static HealthcheckDeclaration ResolveHealthcheckDeclaration(Bonds? bonds = null, Func<string, string?>? environment = null) =>
    new(
      ReadLifecycleNumber("LB_HEALTHCHECK_INTERVAL_MS", bonds, environment),
      ReadLifecycleNumber("LB_HEALTHCHECK_TIMEOUT_MS", bonds, environment));

  public static double DerivedFlipWaitMs(HealthcheckDeclaration declaration) =>
    declaration.IntervalMs is not { } intervalMs
      ? 0
      : 3 * intervalMs + (declaration.TimeoutMs ?? 0) + HealthcheckMarginMs;

  public static double ResolveFlipWaitMs(
    double? flipWaitMs = null,
    HealthcheckDeclaration? declaration = null,
    Bonds? bonds = null,
    Func<string, string?>? environment = null)
  {
    if (flipWaitMs is { } explicitOption) return explicitOption;
    var explicitConfigured = ReadLifecycleNumber("SHUTDOWN_LB_FLIP_WAIT_MS", bonds, environment);
    if (explicitConfigured is { } configured) return configured;
    var derived = DerivedFlipWaitMs(declaration ?? ResolveHealthcheckDeclaration(bonds, environment));
    if (derived > 0) return derived;
    var nodeEnv = environment != null ? environment("NODE_ENV") : Environment.GetEnvironmentVariable("NODE_ENV");
    return nodeEnv == "production" ? ProductionDefaultFlipWaitMs : 0;
  }

  public static string? CheckHealthcheckConsistency(HealthcheckDeclaration declaration, double flipWaitMs)
  {
    if (declaration.IntervalMs is not { } intervalMs) return null;
    var timeout = declaration.TimeoutMs ?? 0;
    var requiredMs = 2 * intervalMs + timeout;
    if (flipWaitMs >= requiredMs) return null;
    var recommendedMs = 3 * intervalMs + timeout + HealthcheckMarginMs;
    static string Format(double number) => number.ToString(CultureInfo.InvariantCulture);
    return
      $"Load-balancer health check mismatch: the check runs every {Format(intervalMs)}ms with a {Format(timeout)}ms timeout, " +
      $"so the proxy needs at least {Format(requiredMs)}ms (2 x interval + timeout) to observe two failed checks, " +
      $"but the shutdown flip window is only {Format(flipWaitMs)}ms. Requests will keep arriving after " +
      $"/health/ready turns 503 and be refused. Fix: set SHUTDOWN_LB_FLIP_WAIT_MS={Format(recommendedMs)} " +
      $"(3 x interval + timeout + {HealthcheckMarginMs}ms margin), or unset LB_HEALTHCHECK_INTERVAL_MS.";
  }

  private static PosixSignal? ParseSignal(string name) => name.ToUpperInvariant() switch
  {
    "SIGTERM" => PosixSignal.SIGTERM,
    "SIGINT" => PosixSignal.SIGINT,
    "SIGHUP" => PosixSignal.SIGHUP,
    "SIGQUIT" => PosixSignal.SIGQUIT,
    _ => null
  };

  public static GracefulShutdownHandle InstallGracefulShutdown(GracefulShutdownOptions options)
  {
    var logger = options.Logger ?? LifecycleLogger.Default;
    var exit = options.Exit ?? Environment.Exit;
    string[] signals = options.Signals ?? ["SIGTERM", "SIGINT"];
    var clock = options.Time ?? TimeProvider.System;
    var stopGate = new object();
    var stopping = false;

    var declaration = ResolveHealthcheckDeclaration(options.Bonds, options.Environment);
    var flipWaitMs = ResolveFlipWaitMs(options.FlipWaitMs, declaration, options.Bonds, options.Environment);
    if (CheckHealthcheckConsistency(declaration, flipWaitMs) is { } healthcheckWarning)
      logger.Warn(healthcheckWarning);

    async Task Stop(string? rawSignal)
    {
      var signal = rawSignal ?? "SIGTERM";
      lock (stopGate)
      {
        if (stopping)
        {
          logger.Warn($"Second {signal} during shutdown — exiting immediately.");
          exit(1);
          return;
        }
        stopping = true;
      }

      var drainTimeoutMs = (int)Math.Max(
        0,
        options.DrainTimeoutMs ?? ResolveLifecycleNumber("SHUTDOWN_TIMEOUT_MS", DefaultDrainTimeoutMs, options.Bonds, options.Environment));

      try
      {
        options.Provider.StartDraining(signal);
        logger.Info($"Draining before shutdown ({signal}): {options.Provider.InFlightRequests()} request(s) in flight.");

        try
        {
          await options.Provider.RunDrainHooks(signal);
        }
        catch (Exception error)
        {
          logger.Error("Drain hooks failed; the load-balancer flip window still runs.", new { error });
        }

        if (flipWaitMs > 0)
          await Task.Delay(TimeSpan.FromMilliseconds(flipWaitMs), clock);

        try
        {
          options.Server.CloseIdleConnections();
        }
        catch (Exception error)
        {
          logger.Debug("closeIdleConnections after the flip window failed", new { error });
        }

        try
        {
          options.Server.Close(_ => { });
        }
        catch (Exception error)
        {
          logger.Debug("server.close() during shutdown failed", new { error });
        }
        options.Server.CloseIdleConnections();

        var drained = await options.Provider.WaitForRequestsToDrain(drainTimeoutMs);
        if (!drained)
        {
          logger.Warn($"Drain timed out after {drainTimeoutMs}ms with {options.Provider.InFlightRequests()} request(s) still open — closing connections.");
          options.Server.CloseAllConnections();
        }

        var report = await options.Provider.RunShutdownHooks(signal);
        logger.Info($"Shutdown complete ({signal}) in {report.DurationMs}ms; {report.Hooks.Length} hook(s) ran.");
      }
      catch (Exception error)
      {
        logger.Error("Graceful shutdown failed; exiting with code 1.", new { error });
        exit(1);
        return;
      }

      exit(0);
    }

    List<PosixSignalRegistration> registrations = [];
    foreach (var signal in signals)
    {
      if (ParseSignal(signal) is not { } posix) continue;
      try
      {
        var captured = signal;
        registrations.Add(PosixSignalRegistration.Create(posix, ctx =>
        {
          ctx.Cancel = true;
          _ = Stop(captured);
        }));
      }
      catch (PlatformNotSupportedException) { }
    }

    return new GracefulShutdownHandle(Stop, () =>
    {
      foreach (var reg in registrations) reg.Dispose();
      registrations.Clear();
    });
  }
}

public sealed class LifecycleProvider : IProcessLifecycle
{
  private readonly object gate = new();
  private readonly TimeProvider clock;
  private readonly long started;
  private readonly int defaultCheckTimeoutMs;
  private readonly int defaultHookTimeoutMs;
  private readonly Action<string, Exception>? onHookError;
  private readonly LifecycleLogger logger;
  private readonly WarmupGate warmupGate;
  private long Now => clock.GetUtcNow().ToUnixTimeMilliseconds();
  private string state = "starting";
  private string? drainReason;
  private int requests;
  private TaskCompletionSource? idle;
  private Task<ShutdownReport>? shutdown;
  private Task<HookReport[]>? drain;
  private readonly List<LifecycleCheck> readiness = [], liveness = [];
  private readonly List<LifecycleHook> draining = [], stopping = [];

  public LifecycleProvider(
    TimeProvider? time = null,
    int consecutiveReadyPasses = WarmupGate.DefaultConsecutiveReadyPasses,
    int defaultCheckTimeoutMs = 2000,
    int defaultHookTimeoutMs = 10000,
    int defaultWarmupStepTimeoutMs = WarmupGate.DefaultWarmupTimeoutMs,
    Action<string, Exception>? onHookError = null,
    LifecycleLogger? logger = null)
  {
    clock = time ?? TimeProvider.System;
    started = clock.GetUtcNow().ToUnixTimeMilliseconds();
    this.defaultCheckTimeoutMs = defaultCheckTimeoutMs;
    this.defaultHookTimeoutMs = defaultHookTimeoutMs;
    this.onHookError = onHookError;
    this.logger = logger ?? LifecycleLogger.Default;
    warmupGate = new WarmupGate(new WarmupGateOptions(defaultWarmupStepTimeoutMs, consecutiveReadyPasses, clock, this.logger));
  }

  public static WarmupGate CreateWarmupGate(WarmupGateOptions? options = null) => WarmupGate.CreateWarmupGate(options);

  private Action Register<T>(List<T> items, T item, Func<T, string> name, bool reorder = false) where T : class
  {
    lock (gate)
    {
      var i = items.FindIndex(other => name(other) == name(item));
      if (i >= 0 && reorder) { items.RemoveAt(i); i = -1; }
      if (i >= 0) items[i] = item; else items.Add(item);
    }
    return () => { lock (gate) items.RemoveAll(other => ReferenceEquals(other, item)); };
  }
  public Action RegisterReadinessCheck(LifecycleCheck check) => Register(readiness, check, c => c.Name);
  public Action RegisterLivenessCheck(LifecycleCheck check) => Register(liveness, check, c => c.Name);
  public Action RegisterWarmupStep(LifecycleHook step) => warmupGate.RegisterStep(step);
  public Action RegisterDrainHook(LifecycleHook hook) => Register(draining, hook, c => c.Name, true);
  public Action RegisterShutdownHook(LifecycleHook hook) => Register(stopping, hook, c => c.Name, true);
  public string State() { lock (gate) return state; }
  public void MarkReady() { lock (gate) { if (state == "starting") state = "ready"; _ = RunWarmup(); } }
  public bool IsWarm() => warmupGate.IsSettled();
  public bool IsDraining() => State() is "draining" or "stopped";
  public void StartDraining(string? reason = null) { lock (gate) { if (state == "stopped") return; state = "draining"; drainReason = reason ?? drainReason; } }
  public int InFlightRequests() { lock (gate) return requests; }
  public Action BeginRequest()
  {
    lock (gate) if (requests++ == 0) idle = new(TaskCreationOptions.RunContinuationsAsynchronously);
    bool released = false;
    return () => { lock (gate) { if (released) return; released = true; if (--requests == 0) idle!.TrySetResult(); } };
  }
  public async Task<bool> WaitForRequestsToDrain(int timeoutMs)
  {
    Task wait;
    lock (gate) { if (requests == 0) return true; wait = idle!.Task; }
    try { await wait.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(0, timeoutMs)), clock); return true; }
    catch (TimeoutException) { return false; }
  }
  private sealed class Expired(int ms) : Exception($"timed out after {ms}ms");
  private async Task Limit(Task work, int ms)
  {
    if (ms <= 0) { await work; return; }
    try { await work.WaitAsync(TimeSpan.FromMilliseconds(ms), clock); }
    catch (TimeoutException) when (!work.IsCompleted)
    {
      _ = work.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
      throw new Expired(ms);
    }
  }
  private async Task<CheckReport> RunCheck(LifecycleCheck check)
  {
    var begin = Now;
    try
    {
      var task = check.Check();
      await Limit(task, check.TimeoutMs ?? defaultCheckTimeoutMs);
      var result = await task;
      return new(check.Name, result.Ok, check.Critical, Now - begin, result.Detail);
    }
    catch (Exception e) { return new(check.Name, false, check.Critical, Now - begin, e.Message, e is Expired ? true : null); }
  }
  public async Task<ReadinessReport> IsReady()
  {
    LifecycleCheck[] checks;
    lock (gate)
    {
      if (IsDraining()) return new(false, state, true, warmupGate.IsSettled(), requests, []);
      checks = readiness.ToArray();
    }
    var reports = await Task.WhenAll(checks.Select(RunCheck));
    lock (gate)
    {
      var passing = state == "ready" && reports.All(r => r.Ok || !r.Critical);
      return new(warmupGate.Observe(passing), state, false, warmupGate.IsSettled(), requests, reports);
    }
  }
  public async Task<LivenessReport> IsLive()
  {
    LifecycleCheck[] checks;
    lock (gate) checks = liveness.ToArray();
    var reports = await Task.WhenAll(checks.Select(RunCheck));
    lock (gate) return new(state != "stopped" && reports.All(r => r.Ok || !r.Critical), state, Now - started, reports);
  }
  private async Task<HookReport> RunHook(LifecycleHook hook, string? reason, string label)
  {
    var begin = Now;
    var timeoutMs = hook.TimeoutMs ?? defaultHookTimeoutMs;
    try
    {
      await Limit(hook.Run(reason), timeoutMs);
      return new(hook.Name, true, Now - begin);
    }
    catch (Expired e)
    {
      logger.Error($"{label} hook '{hook.Name}' timed out after {timeoutMs}ms.");
      onHookError?.Invoke(hook.Name, e);
      return new(hook.Name, false, Now - begin, e.Message, true);
    }
    catch (Exception e)
    {
      logger.Error($"{label} hook '{hook.Name}' failed.", new { error = e });
      onHookError?.Invoke(hook.Name, e);
      return new(hook.Name, false, Now - begin, e.Message);
    }
  }
  public Task<WarmupReport> RunWarmup() => warmupGate.Run();
  private async Task<HookReport[]> Ordered(LifecycleHook[] hooks, string? reason, string label)
  {
    await Task.Yield();
    List<HookReport> reports = [];
    foreach (var hook in hooks.OrderBy(h => h.Order)) reports.Add(await RunHook(hook, reason, label));
    return reports.ToArray();
  }
  public Task<HookReport[]> RunDrainHooks(string? reason = null) { lock (gate) return drain ??= Ordered(draining.ToArray(), reason, "Drain"); }
  public Task<ShutdownReport> RunShutdownHooks(string? reason = null)
  {
    lock (gate)
    {
      if (shutdown != null) return shutdown;
      StartDraining(reason);
      return shutdown = Shutdown(requests, stopping.ToArray());
    }
  }
  private async Task<ShutdownReport> Shutdown(int count, LifecycleHook[] hooks)
  {
    var begin = Now;
    var reports = await Ordered(hooks, null, "Shutdown");
    lock (gate) { state = "stopped"; return new(state, drainReason, Now - begin, count, reports); }
  }
}
