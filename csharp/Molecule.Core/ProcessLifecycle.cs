namespace Molecule.Core;

public sealed record CheckResult(bool Ok = true, string? Detail = null);
public sealed record LifecycleCheck(string Name, Func<Task<CheckResult>> Check, int? TimeoutMs = null, bool Critical = true, string? Description = null);
public sealed record LifecycleHook(string Name, Func<string?, Task> Run, int Order = 0, int? TimeoutMs = null);
public sealed record CheckReport(string Name, bool Ok, bool Critical, long DurationMs, string? Detail = null, bool? TimedOut = null);
public sealed record HookReport(string Name, bool Ok, long DurationMs, string? Error = null, bool? TimedOut = null);
public sealed record ReadinessReport(bool Ready, string State, bool Draining, bool Warm, int InFlightRequests, CheckReport[] Checks);
public sealed record LivenessReport(bool Live, string State, long UptimeMs, CheckReport[] Checks);
public sealed record WarmupReport(bool Ok, long DurationMs, HookReport[] Steps);
public sealed record ShutdownReport(string State, string? Reason, long DurationMs, int InFlightAtStart, HookReport[] Hooks);

public interface IProcessLifecycle
{
  string State();
  void MarkReady();
  bool IsDraining();
  void StartDraining(string? reason = null);
  Action BeginRequest();
  int InFlightRequests();
  Task<bool> WaitForRequestsToDrain(int timeoutMs);
  Action RegisterReadinessCheck(LifecycleCheck check);
  Action RegisterLivenessCheck(LifecycleCheck check);
  Action RegisterShutdownHook(LifecycleHook hook);
  Action RegisterWarmupStep(LifecycleHook step);
  Action RegisterDrainHook(LifecycleHook hook);
  Task<ReadinessReport> IsReady();
  Task<LivenessReport> IsLive();
  Task<WarmupReport> RunWarmup();
  bool IsWarm();
  Task<HookReport[]> RunDrainHooks(string? reason = null);
  Task<ShutdownReport> RunShutdownHooks(string? reason = null);
}

public sealed class ProcessLifecycle(Bonds bonds)
{
  private const string Category = "process-lifecycle";
  private sealed class Registration(int phase, Func<IProcessLifecycle, Action> apply)
  {
    internal readonly int Phase = phase;
    internal Action? Undo;
    internal void Attach(IProcessLifecycle provider) => Undo = apply(provider);
  }
  private readonly List<Registration> registrations = [];
  public bool HasProvider() => bonds.IsBonded(Category);
  public IProcessLifecycle GetProvider() => bonds.Get<IProcessLifecycle>(Category) ?? throw new InvalidOperationException("No process-lifecycle provider set. Bond one (e.g. @molecule/api-process-lifecycle-express) at startup.");
  public void SetProvider(IProcessLifecycle provider)
  {
    lock (registrations)
    {
      bonds.Bond(Category, provider);
      foreach (var item in registrations.OrderBy(r => r.Phase).ToArray()) item.Attach(provider);
    }
  }
  public void ResetRegistrationsForTests() { lock (registrations) registrations.Clear(); }
  private Action Add(int phase, Func<IProcessLifecycle, Action> apply)
  {
    var item = new Registration(phase, apply);
    lock (registrations)
    {
      registrations.Add(item);
      if (HasProvider()) item.Attach(GetProvider());
    }
    return () => { lock (registrations) { registrations.Remove(item); item.Undo?.Invoke(); item.Undo = null; } };
  }
  public Action RegisterReadinessCheck(LifecycleCheck check) => Add(0, p => p.RegisterReadinessCheck(check));
  public Action RegisterLivenessCheck(LifecycleCheck check) => Add(1, p => p.RegisterLivenessCheck(check));
  public Action RegisterShutdownHook(LifecycleHook hook) => Add(2, p => p.RegisterShutdownHook(hook));
  public Action RegisterWarmupStep(LifecycleHook step) => Add(3, p => p.RegisterWarmupStep(step));
  public Action RegisterDrainHook(LifecycleHook hook) => Add(4, p => p.RegisterDrainHook(hook));
  public Task<ReadinessReport> IsReady() => GetProvider().IsReady();
  public Task<LivenessReport> IsLive() => GetProvider().IsLive();
  public Task<WarmupReport> RunWarmup() => GetProvider().RunWarmup();
  public bool IsWarm() => GetProvider().IsWarm();
  public bool IsDraining() => GetProvider().IsDraining();
  public void StartDraining(string? reason = null) => GetProvider().StartDraining(reason);
  public Action BeginRequest() => GetProvider().BeginRequest();
  public int InFlightRequests() => GetProvider().InFlightRequests();
  public Task<HookReport[]> RunDrainHooks(string? reason = null) => GetProvider().RunDrainHooks(reason);
  public Task<ShutdownReport> RunShutdownHooks(string? reason = null) => GetProvider().RunShutdownHooks(reason);
}
