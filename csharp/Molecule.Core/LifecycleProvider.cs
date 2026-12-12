namespace Molecule.Core;

public sealed class LifecycleProvider(TimeProvider? time = null, int consecutiveReadyPasses = 2, int defaultCheckTimeoutMs = 2000, int defaultHookTimeoutMs = 10000, int defaultWarmupStepTimeoutMs = 45000, Action<string, Exception>? onHookError = null) : IProcessLifecycle
{
  private readonly object gate = new();
  private readonly long started = (time ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  private long Now => (time ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  private string state = "starting";
  private string? drainReason;
  private int requests, streak;
  private TaskCompletionSource? idle;
  private Task<ShutdownReport>? shutdown;
  private Task<WarmupReport>? warmup;
  private Task<HookReport[]>? drain;
  private readonly List<LifecycleCheck> readiness = [], liveness = [];
  private readonly List<LifecycleHook> warm = [], draining = [], stopping = [];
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
  public Action RegisterWarmupStep(LifecycleHook step) => Register(warm, step, c => c.Name);
  public Action RegisterDrainHook(LifecycleHook hook) => Register(draining, hook, c => c.Name, true);
  public Action RegisterShutdownHook(LifecycleHook hook) => Register(stopping, hook, c => c.Name, true);
  public string State() { lock (gate) return state; }
  public void MarkReady() { lock (gate) { if (state == "starting") state = "ready"; _ = RunWarmup(); } }
  public bool IsWarm() { lock (gate) return warmup?.IsCompletedSuccessfully == true; }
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
    try { await wait.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(0, timeoutMs))); return true; }
    catch (TimeoutException) { return false; }
  }
  private sealed class Expired(int ms) : Exception($"timed out after {ms}ms");
  private static async Task Limit(Task work, int ms, bool warmup = false)
  {
    if (ms <= 0 && !warmup) { await work; return; }
    try { await work.WaitAsync(TimeSpan.FromMilliseconds(Math.Max(0, ms))); }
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
      if (IsDraining()) return new(false, state, true, IsWarm(), requests, []);
      checks = readiness.ToArray();
    }
    var reports = await Task.WhenAll(checks.Select(RunCheck));
    lock (gate)
    {
      if (IsWarm() && state == "ready" && reports.All(r => r.Ok || !r.Critical)) streak++;
      else streak = 0;
      return new(streak >= Math.Max(1, consecutiveReadyPasses), state, false, IsWarm(), requests, reports);
    }
  }
  public async Task<LivenessReport> IsLive()
  {
    LifecycleCheck[] checks;
    lock (gate) checks = liveness.ToArray();
    var reports = await Task.WhenAll(checks.Select(RunCheck));
    lock (gate) return new(state != "stopped" && reports.All(r => r.Ok || !r.Critical), state, Now - started, reports);
  }
  private async Task<HookReport> RunHook(LifecycleHook hook, string? reason, bool startup = false)
  {
    var begin = Now;
    try
    {
      await Limit(hook.Run(reason), hook.TimeoutMs ?? (startup ? defaultWarmupStepTimeoutMs : defaultHookTimeoutMs), startup);
      return new(hook.Name, true, Now - begin);
    }
    catch (Exception e)
    {
      if (!startup) onHookError?.Invoke(hook.Name, e);
      return new(hook.Name, false, Now - begin, e.Message, e is Expired ? true : null);
    }
  }
  public Task<WarmupReport> RunWarmup() { lock (gate) return warmup ??= Warm(warm.ToArray()); }
  private async Task<WarmupReport> Warm(LifecycleHook[] steps)
  {
    var start = Now;
    if (steps.Length > 0) await Task.Yield();
    var results = await Task.WhenAll(steps.Select(s => RunHook(s, null, true)));
    return new(results.All(r => r.Ok), Now - start, results);
  }
  private async Task<HookReport[]> Ordered(LifecycleHook[] hooks, string? reason)
  {
    await Task.Yield();
    List<HookReport> reports = [];
    foreach (var hook in hooks.OrderBy(h => h.Order)) reports.Add(await RunHook(hook, reason));
    return reports.ToArray();
  }
  public Task<HookReport[]> RunDrainHooks(string? reason = null) { lock (gate) return drain ??= Ordered(draining.ToArray(), reason); }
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
    var reports = await Ordered(hooks, null);
    lock (gate) { state = "stopped"; return new(state, drainReason, Now - begin, count, reports); }
  }
}
