using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

public interface IRolloutInstance
{
  string Id { get; }
  string? UpstreamUrl { get; }
}

public sealed record BasicRolloutInstance(string Id, string? UpstreamUrl = null) : IRolloutInstance;

public sealed record RolloutPolicy(
  int? Replicas = null,
  int? MinHealthy = null,
  int? MaxUnavailable = null,
  int? SoakMs = null,
  int? SoakProbeMs = null,
  int? SoakGraceMs = null,
  int? DrainMs = null,
  int? ReadinessTimeoutMs = null,
  string? Rollback = null,
  bool? Resume = null);

public sealed record ResolvedRolloutPolicy(
  int Replicas,
  int MinHealthy,
  int SoakMs,
  int SoakProbeMs,
  int SoakGraceMs,
  int DrainMs,
  int ReadinessTimeoutMs,
  string Rollback,
  bool Resume);

public sealed record RolloutFailure<TInstance>(TInstance Instance, string Step, Exception Error)
  where TInstance : IRolloutInstance;

public sealed record RolloutOutcome<TInstance>(
  string Status,
  TInstance[] Created,
  TInstance[] Upstreams,
  TInstance[] Retired,
  RolloutFailure<TInstance>[] Failures,
  string[] RolledBack,
  RolloutFailure<TInstance>[] RollbackFailures)
  where TInstance : IRolloutInstance;

public sealed record InPlaceRolloutOutcome<TInstance>(string[] Applied, TInstance[] Instances)
  where TInstance : IRolloutInstance;

public sealed class RolloutAbortedException : Exception
{
  public string ErrorKey => "deploy-rollout.error.aborted";
  public string? Role { get; }
  public string? Failed { get; }
  public string[] RolledBack { get; }
  public object[] RollbackFailures { get; }
  public object? Outcome { get; }

  public RolloutAbortedException(
    string message,
    string? role = null,
    string? failed = null,
    string[]? rolledBack = null,
    object[]? rollbackFailures = null,
    object? outcome = null,
    Exception? innerException = null)
    : base(message, innerException)
  {
    Role = role;
    Failed = failed;
    RolledBack = rolledBack ?? [];
    RollbackFailures = rollbackFailures ?? [];
    Outcome = outcome;
  }
}

public interface IInstanceProvider<TInstance> where TInstance : IRolloutInstance
{
  string Name { get; }
  Task<TInstance> CreateAsync(int index);
  Task<bool> WaitReadyAsync(TInstance instance, int timeoutMs);
  Task JoinAsync(TInstance instance);
  Task LeaveAsync(TInstance instance);
  Task DrainAsync(TInstance instance, int drainMs);
  Task DestroyAsync(TInstance instance);
  Func<TInstance, Task<bool>>? IsServing { get; }
  Func<Task<TInstance[]>>? List { get; }
}

public sealed class DelegateInstanceProvider<TInstance>(
  string name,
  Func<int, Task<TInstance>> create,
  Func<TInstance, int, Task<bool>> waitReady,
  Func<TInstance, Task> join,
  Func<TInstance, Task> leave,
  Func<TInstance, int, Task> drain,
  Func<TInstance, Task> destroy,
  Func<TInstance, Task<bool>>? isServing = null,
  Func<Task<TInstance[]>>? list = null)
  : IInstanceProvider<TInstance> where TInstance : IRolloutInstance
{
  public string Name { get; } = name;
  public Task<TInstance> CreateAsync(int index) => create(index);
  public Task<bool> WaitReadyAsync(TInstance instance, int timeoutMs) => waitReady(instance, timeoutMs);
  public Task JoinAsync(TInstance instance) => join(instance);
  public Task LeaveAsync(TInstance instance) => leave(instance);
  public Task DrainAsync(TInstance instance, int drainMs) => drain(instance, drainMs);
  public Task DestroyAsync(TInstance instance) => destroy(instance);
  public Func<TInstance, Task<bool>>? IsServing { get; } = isServing;
  public Func<Task<TInstance[]>>? List { get; } = list;
}

public interface IInPlaceInstanceProvider<TInstance> where TInstance : IRolloutInstance
{
  string Name { get; }
  Task<TInstance[]> ListAsync();
  Task<bool> IsServingAsync(TInstance instance);
  Task ReplaceAsync(TInstance instance);
  Task RestoreAsync(TInstance instance);
}

public sealed class DelegateInPlaceInstanceProvider<TInstance>(
  string name,
  Func<Task<TInstance[]>> list,
  Func<TInstance, Task<bool>> isServing,
  Func<TInstance, Task> replace,
  Func<TInstance, Task> restore)
  : IInPlaceInstanceProvider<TInstance> where TInstance : IRolloutInstance
{
  public string Name { get; } = name;
  public Task<TInstance[]> ListAsync() => list();
  public Task<bool> IsServingAsync(TInstance instance) => isServing(instance);
  public Task ReplaceAsync(TInstance instance) => replace(instance);
  public Task RestoreAsync(TInstance instance) => restore(instance);
}

public sealed record RolloutOptions<TInstance>(
  IInstanceProvider<TInstance> Provider,
  IReadOnlyList<TInstance>? Current = null,
  RolloutPolicy? Policy = null,
  bool PrimaryServing = false,
  Func<Task<bool>>? IsCancelled = null,
  Func<string, Task>? Log = null,
  Func<int, Task>? Sleep = null,
  Func<long>? Now = null)
  where TInstance : IRolloutInstance;

public sealed record InPlaceRolloutOptions<TInstance>(
  IReadOnlyList<TInstance>? Machines = null,
  IInPlaceInstanceProvider<TInstance>? Provider = null,
  Func<TInstance, Task>? Apply = null,
  Func<TInstance, Task>? Rollback = null,
  Func<string, Task<bool>>? ProbeServing = null,
  RolloutPolicy? Policy = null,
  int BetweenMs = 0,
  Func<Task<bool>>? IsCancelled = null,
  Func<string, Task>? Log = null,
  Func<int, Task>? Sleep = null,
  Func<long>? Now = null)
  where TInstance : IRolloutInstance;

public sealed class DefaultDeployRolloutProvider
{
  public const int DefaultRolloutDrainMs = 25_000;
  public const int DefaultRolloutReadinessTimeoutMs = 120_000;
  public const int DefaultSoakProbeMs = 2_000;
  public const int DefaultMinHealthy = 1;

  public string Name => "default";

  public static ResolvedRolloutPolicy ResolveRolloutPolicy(RolloutPolicy? policy, int instanceCount)
  {
    var soakMs = Math.Max(0, policy?.SoakMs ?? 0);
    var derivedFloor = policy?.MaxUnavailable is null
      ? DefaultMinHealthy
      : Math.Max(1, instanceCount - Math.Max(0, policy.MaxUnavailable.Value));
    return new ResolvedRolloutPolicy(
      Replicas: Math.Max(1, policy?.Replicas ?? instanceCount),
      MinHealthy: Math.Max(1, policy?.MinHealthy ?? derivedFloor),
      SoakMs: soakMs,
      SoakProbeMs: Math.Max(1, policy?.SoakProbeMs ?? DefaultSoakProbeMs),
      SoakGraceMs: Math.Max(1, policy?.SoakGraceMs ?? soakMs + 60_000),
      DrainMs: Math.Max(0, policy?.DrainMs ?? DefaultRolloutDrainMs),
      ReadinessTimeoutMs: Math.Max(1, policy?.ReadinessTimeoutMs ?? DefaultRolloutReadinessTimeoutMs),
      Rollback: policy?.Rollback ?? "reverse",
      Resume: policy?.Resume ?? true);
  }

  public static string? DescribeRolloutResult(int retiredCount, int replicas)
  {
    if (replicas <= 1) return null;
    var copies = replicas == 1 ? "copy" : "copies";
    var retiredWord = retiredCount == 1 ? "copy" : "copies";
    return $"Running {replicas} {copies} of this app. Replaced {retiredCount} old {retiredWord} one at a time. Each was told to finish its requests first.";
  }

  private static async Task<bool> IsCancelledAsync(Func<Task<bool>>? probe)
  {
    if (probe is null) return false;
    try { return await probe(); }
    catch { return false; }
  }

  private static Func<string, Task> SafeLog(Func<string, Task>? sink) =>
    async line =>
    {
      if (sink is null) return;
      try { await sink(line); }
      catch { }
    };

  private static async Task<bool> SoakServingAsync<TInstance>(
    TInstance instance,
    Func<TInstance, Task<bool>> isServing,
    ResolvedRolloutPolicy policy,
    Func<long> now,
    Func<int, Task> sleep,
    Func<string, Task> log)
    where TInstance : IRolloutInstance
  {
    var started = now();
    var deadline = started + policy.SoakGraceMs;
    long? healthySince = null;
    var lastHealthy = false;
    while (true)
    {
      bool healthy;
      try { healthy = await isServing(instance); }
      catch { healthy = false; }
      var at = now();
      if (healthy)
      {
        healthySince ??= at;
        if (at - healthySince.Value >= policy.SoakMs)
        {
          await log($"Instance {instance.Id}: healthy for {Math.Round(policy.SoakMs / 1000.0, MidpointRounding.AwayFromZero)} s.");
          return true;
        }
      }
      else
      {
        if (lastHealthy)
          await log($"Instance {instance.Id}: stopped answering — restarting its soak window.");
        healthySince = null;
      }
      lastHealthy = healthy;
      if (at >= deadline)
      {
        await log($"Instance {instance.Id}: never stayed healthy for the soak window — giving up.");
        return false;
      }
      await sleep((int)Math.Max(1L, Math.Min(policy.SoakProbeMs, deadline - at)));
    }
  }

  public async Task<RolloutOutcome<TInstance>> RunGrowThenShrinkAsync<TInstance>(RolloutOptions<TInstance> options)
    where TInstance : IRolloutInstance
  {
    var provider = options.Provider;
    var current = options.Current is null ? [] : options.Current.ToList();
    var policy = ResolveRolloutPolicy(options.Policy, current.Count > 0 ? current.Count : 1);
    var log = SafeLog(options.Log);
    var sleep = options.Sleep ?? (ms => Task.Delay(ms));
    var now = options.Now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    var created = new List<TInstance>();
    var joined = new List<TInstance>();
    var possiblyJoined = new HashSet<string>(StringComparer.Ordinal);
    var retired = new List<TInstance>();
    var failures = new List<RolloutFailure<TInstance>>();

    if (policy.SoakMs > 0 && provider.IsServing is null)
      throw new InvalidOperationException("soakMs requires provider.isServing");

    RolloutOutcome<TInstance> Outcome(string status) => new(
      status,
      [.. created],
      [.. joined],
      [.. retired],
      [.. failures],
      [],
      []);

    async Task<RolloutOutcome<TInstance>> AbortAsync(string role, string message, Exception? cause = null)
    {
      var rolledBack = new List<string>();
      var rollbackFailures = new List<RolloutFailure<TInstance>>();
      for (var i = created.Count - 1; i >= 0; i--)
      {
        var instance = created[i];
        if (possiblyJoined.Contains(instance.Id))
        {
          try { await provider.LeaveAsync(instance); }
          catch (Exception error)
          {
            rollbackFailures.Add(new RolloutFailure<TInstance>(instance, "leave", error));
            await log($"Could not remove a new copy from the edge: {error.Message}.");
          }
        }
        try
        {
          await provider.DestroyAsync(instance);
          rolledBack.Add(instance.Id);
        }
        catch (Exception error)
        {
          rollbackFailures.Add(new RolloutFailure<TInstance>(instance, "destroy", error));
          await log($"Could not destroy a new copy: {error.Message}.");
        }
      }
      throw new RolloutAbortedException(
        message,
        role: role,
        rolledBack: [.. rolledBack],
        rollbackFailures: rollbackFailures.Cast<object>().ToArray(),
        outcome: Outcome("aborted"),
        innerException: cause);
    }

    if (policy.Resume && provider.List is not null)
    {
      try
      {
        var listed = await provider.List();
        var ids = listed.Select(i => i.Id).Where(id => !string.IsNullOrEmpty(id)).ToHashSet(StringComparer.Ordinal);
        if (listed.Length == policy.Replicas && ids.Count == listed.Length)
        {
          var allServing = true;
          if (provider.IsServing is not null)
          {
            foreach (var instance in listed)
            {
              if (!await provider.IsServing(instance))
              {
                allServing = false;
                break;
              }
            }
          }
          if (allServing)
          {
            await log($"Rollout is already complete: {listed.Length} instance(s) serving.");
            return new RolloutOutcome<TInstance>("completed", [], [.. listed], [], [], [], []);
          }
        }
      }
      catch (Exception error)
      {
        await log($"Could not list the current instances ({error.Message}); rolling anyway.");
      }
    }

    for (var index = 0; index < policy.Replicas - 1; index++)
    {
      if (await IsCancelledAsync(options.IsCancelled))
        return await AbortAsync("cancelled", "The deploy was cancelled before all copies were started.");
      TInstance instance;
      try { instance = await provider.CreateAsync(index); }
      catch (Exception error) { return await AbortAsync("create", $"Could not start copy {index + 2}: {error.Message}", error); }
      created.Add(instance);

      bool ready;
      try { ready = await provider.WaitReadyAsync(instance, policy.ReadinessTimeoutMs); }
      catch (Exception error) { return await AbortAsync("ready", $"Copy {index + 2} did not become ready: {error.Message}", error); }
      if (!ready)
        return await AbortAsync("ready", $"Copy {index + 2} did not become ready in time.");

      possiblyJoined.Add(instance.Id);
      try { await provider.JoinAsync(instance); }
      catch (Exception error) { return await AbortAsync("join", $"Copy {index + 2} could not join the edge: {error.Message}", error); }
      joined.Add(instance);

      if (policy.SoakMs > 0 && provider.IsServing is not null)
      {
        var soaked = await SoakServingAsync(instance, provider.IsServing, policy, now, sleep, log);
        if (!soaked)
          return await AbortAsync("ready", $"Copy {index + 2} did not stay healthy for {Math.Round(policy.SoakMs / 1000.0, MidpointRounding.AwayFromZero)} s.");
      }
      await log($"Copy {index + 2} is ready and serving.");
    }

    if (await IsCancelledAsync(options.IsCancelled))
      return await AbortAsync("cancelled", "The deploy was cancelled before retiring the old instances.");
    if (joined.Count == 0) return Outcome("completed");

    var capacity = joined.Count + (options.PrimaryServing ? 1 : 0);
    if (current.Count > 0 && capacity < policy.MinHealthy)
      return await AbortAsync("capacity", $"Retiring the old set would leave {capacity} healthy instances, below the floor of {policy.MinHealthy}.");

    foreach (var old in current)
    {
      try { await provider.LeaveAsync(old); }
      catch (Exception error)
      {
        failures.Add(new RolloutFailure<TInstance>(old, "leave", error));
        await log($"Could not remove an old copy from the edge: {error.Message}.");
      }
      try { await provider.DrainAsync(old, policy.DrainMs); }
      catch (Exception error)
      {
        failures.Add(new RolloutFailure<TInstance>(old, "drain", error));
        await log($"An old copy did not finish draining cleanly: {error.Message}.");
      }
      try
      {
        await provider.DestroyAsync(old);
        retired.Add(old);
      }
      catch (Exception error)
      {
        failures.Add(new RolloutFailure<TInstance>(old, "destroy", error));
        await log($"Could not destroy an old copy: {error.Message}.");
      }
    }

    return Outcome("completed");
  }

  public async Task<InPlaceRolloutOutcome<TInstance>> RunInPlaceAsync<TInstance>(InPlaceRolloutOptions<TInstance> options)
    where TInstance : IRolloutInstance
  {
    var provider = options.Provider;
    Func<TInstance, Task>? apply = options.Apply ?? (provider is null ? null : provider.ReplaceAsync);
    Func<TInstance, Task>? restore = options.Policy?.Rollback == "none"
      ? null
      : (options.Rollback ?? (provider is null ? null : provider.RestoreAsync));
    var probe = options.ProbeServing;
    var sleep = options.Sleep ?? (ms => Task.Delay(ms));
    var now = options.Now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    var machines = options.Machines is null ? [] : options.Machines.ToList();
    if (machines.Count == 0 && provider is not null) machines = [.. await provider.ListAsync()];
    if (machines.Count == 0) throw new InvalidOperationException("runInPlace: no instances to roll");
    var ids = machines.Select(m => m.Id).ToHashSet(StringComparer.Ordinal);
    if (ids.Count != machines.Count || ids.Contains(""))
      throw new InvalidOperationException("runInPlace: missing or duplicate instance id in the target list");

    async Task<bool> ProbeServingAsync(string id)
    {
      if (probe is not null) return await probe(id);
      if (provider is not null)
      {
        var machine = machines.FirstOrDefault(m => m.Id == id);
        if (machine is not null) return await provider.IsServingAsync(machine);
      }
      throw new InvalidOperationException("runInPlace: no probeServing and no provider.isServing");
    }

    var policy = ResolveRolloutPolicy((options.Policy ?? new RolloutPolicy()) with { Replicas = machines.Count }, machines.Count);
    if (policy.SoakMs > 0 && probe is null && provider is null)
      throw new InvalidOperationException("runInPlace: soakMs requires probeServing — a soak needs something to ask");
    if (machines.Count > 1 && probe is null && provider is null)
      throw new InvalidOperationException("runInPlace: probeServing is required with more than one instance — without it the roll cannot prove another instance is serving before a restart");
    if (apply is null)
      throw new InvalidOperationException("runInPlace: nothing to apply — pass apply or a provider");
    if (restore is null && policy.Rollback == "reverse")
      throw new InvalidOperationException("runInPlace: nothing to roll back with — pass rollback or a provider");

    var log = SafeLog(options.Log);
    var touched = new List<TInstance>();
    var applied = new List<string>();
    var betweenMs = Math.Max(0, options.BetweenMs);

    static async Task<InPlaceRolloutOutcome<TInstance>> AbortInPlaceAsync(
      RolloutAbortedException abort,
      List<TInstance> touchedList,
      Func<TInstance, Task>? restoreFn,
      Func<string, Task> logFn)
    {
      var rolledBack = new List<string>();
      var rollbackFailures = new List<RolloutFailure<TInstance>>();
      if (restoreFn is not null)
      {
        for (var i = touchedList.Count - 1; i >= 0; i--)
        {
          var machine = touchedList[i];
          try
          {
            await logFn($"Rolling instance {machine.Id} back to the old build.");
            await restoreFn(machine);
            rolledBack.Add(machine.Id);
          }
          catch (Exception error)
          {
            rollbackFailures.Add(new RolloutFailure<TInstance>(machine, "restore", error));
            await logFn($"Could not roll instance {machine.Id} back: {error.Message}");
          }
        }
      }
      throw new RolloutAbortedException(
        abort.Message,
        role: abort.Role,
        failed: abort.Failed,
        rolledBack: [.. rolledBack],
        rollbackFailures: rollbackFailures.Cast<object>().ToArray(),
        outcome: abort.Outcome,
        innerException: abort.InnerException);
    }

    for (var index = 0; index < machines.Count; index++)
    {
      var machine = machines[index];
      if (await IsCancelledAsync(options.IsCancelled))
      {
        return await AbortInPlaceAsync(
          new RolloutAbortedException("The rollout was cancelled before the next instance.", role: "cancelled"),
          touched,
          restore,
          log);
      }

      if (machines.Count > 1)
      {
        var serving = 0;
        foreach (var other in machines)
        {
          if (other.Id == machine.Id) continue;
          try
          {
            if (await ProbeServingAsync(other.Id)) serving++;
          }
          catch { }
        }
        var floor = Math.Min(policy.MinHealthy, machines.Count - 1);
        if (serving < floor)
        {
          var error = new RolloutAbortedException(
            $"refusing to change instance {machine.Id}: {serving} other {(serving == 1 ? "instance is" : "instances are")} serving but {floor} {(floor == 1 ? "is" : "are")} required, so this step would take capacity below the floor",
            role: "capacity",
            failed: machine.Id);
          if (touched.Count > 0) return await AbortInPlaceAsync(error, touched, restore, log);
          throw error;
        }
        await log($"Instance {machine.Id}: {serving} other {(serving == 1 ? "instance is" : "instances are")} serving.");
      }

      touched.Add(machine);
      try { await apply(machine); }
      catch (Exception error)
      {
        return await AbortInPlaceAsync(
          new RolloutAbortedException($"instance {machine.Id} failed: {error.Message}", role: "replace", failed: machine.Id, innerException: error),
          touched,
          restore,
          log);
      }

      if (policy.SoakMs > 0)
      {
        var soaked = await SoakServingAsync(machine, candidate => ProbeServingAsync(candidate.Id), policy, now, sleep, log);
        if (!soaked)
        {
          return await AbortInPlaceAsync(
            new RolloutAbortedException(
              $"instance {machine.Id} did not stay healthy for {Math.Round(policy.SoakMs / 1000.0, MidpointRounding.AwayFromZero)} s after the change — refusing to take the next instance out of rotation",
              role: "ready",
              failed: machine.Id),
            touched,
            restore,
            log);
        }
      }

      applied.Add(machine.Id);
      if (betweenMs > 0 && index < machines.Count - 1) await sleep(betweenMs);
    }

    return new InPlaceRolloutOutcome<TInstance>([.. applied], [.. machines]);
  }
}

public sealed record FlyMachine(
  string Id,
  string State,
  string? ImageRef,
  string? Version,
  long GracePeriodMs,
  string? UpstreamUrl = null) : IRolloutInstance;

public sealed record FlyCommandResult(int? Status, string Stdout, string Stderr = "");

public delegate Task<FlyCommandResult> FlyCommandRunner(string[] args);

public sealed record HomogeneousFlyMachines(
  string[] Ids,
  string ImageRef,
  Dictionary<string, string> MachineVersions);

public sealed record FlyInPlaceOptions(
  string App,
  Func<string, Task<bool>> IsServing,
  FlyCommandRunner? Run = null,
  Func<string, Task>? Replace = null,
  Func<string, Task>? Restore = null,
  int RestartBudgetMs = 360_000,
  int PollMs = 5_000);

public sealed record FlyInstanceOptions(
  string App,
  Func<int, Task<FlyMachine>> Launch,
  Func<FlyMachine, Task<bool>> IsServing,
  FlyCommandRunner? Run = null,
  Func<FlyMachine, Task>? Join = null,
  Func<FlyMachine, Task>? Leave = null,
  int StopBudgetMs = 60_000);

public static partial class FlyDeployRollout
{
  [GeneratedRegex(@"^(?:[0-9]+(?:ms|s|m|h))+$")]
  private static partial Regex DurationRegex();

  [GeneratedRegex(@"(\d+)(ms|s|m|h)")]
  private static partial Regex DurationPartRegex();

  [GeneratedRegex(@"^[a-z0-9][a-z0-9-]{0,62}$")]
  private static partial Regex AppNameRegex();

  [GeneratedRegex(@"^[0-9a-f]{14}$")]
  private static partial Regex MachineIdRegex();

  public static FlyCommandRunner FlyctlRunner(string? cwd = null) => async args =>
  {
    var psi = new System.Diagnostics.ProcessStartInfo("flyctl")
    {
      UseShellExecute = false,
      RedirectStandardOutput = true,
      RedirectStandardError = true,
      WorkingDirectory = cwd ?? Environment.CurrentDirectory,
    };
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    try
    {
      using var process = System.Diagnostics.Process.Start(psi) ?? throw new InvalidOperationException("Failed to start flyctl");
      var stdoutTask = process.StandardOutput.ReadToEndAsync();
      var stderrTask = process.StandardError.ReadToEndAsync();
      using var cts = new CancellationTokenSource(300_000);
      await process.WaitForExitAsync(cts.Token);
      return new FlyCommandResult(process.ExitCode, await stdoutTask, await stderrTask);
    }
    catch (Exception ex)
    {
      return new FlyCommandResult(null, "", ex.Message);
    }
  };

  public static long ParseFlyDurationMs(object? value)
  {
    if (value is not string s || s != s.Trim() || !DurationRegex().IsMatch(s)) return 0;
    long total = 0;
    foreach (Match match in DurationPartRegex().Matches(s))
    {
      var amount = long.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
      var scale = match.Groups[2].Value switch
      {
        "ms" => 1L,
        "s" => 1_000L,
        "m" => 60_000L,
        "h" => 3_600_000L,
        _ => 0L,
      };
      total += amount * scale;
    }
    return total;
  }

  public static long ServiceCheckGraceMs(JsonNode? machine)
  {
    long longest = 0;
    if (machine is not JsonObject obj) return 0;
    if (obj["config"] is not JsonObject cfg || cfg["services"] is not JsonArray services) return 0;
    foreach (var serviceNode in services)
    {
      if (serviceNode is not JsonObject service || service["checks"] is not JsonArray checks) continue;
      foreach (var checkNode in checks)
      {
        if (checkNode is not JsonObject check) continue;
        var grace = check["grace_period"] is JsonValue gv && gv.TryGetValue<string>(out var gs) ? gs : null;
        longest = Math.Max(longest, ParseFlyDurationMs(grace));
      }
    }
    return longest;
  }

  private static string? ReadImageRef(JsonNode? node)
  {
    if (node is JsonValue v && v.TryGetValue<string>(out var s))
      return string.IsNullOrEmpty(s) ? null : s;
    if (node is not JsonObject obj) return null;
    static string? Part(JsonObject o, string key) =>
      o[key] is JsonValue jv && jv.TryGetValue<string>(out var str) && str.Length > 0 ? str : null;
    var registry = Part(obj, "registry");
    var repository = Part(obj, "repository");
    if (registry is null || repository is null) return null;
    var digest = Part(obj, "digest");
    if (digest is not null) return $"{registry}/{repository}@{digest}";
    var tag = Part(obj, "tag");
    return tag is not null ? $"{registry}/{repository}:{tag}" : null;
  }

  public static FlyMachine[] ParseFlyMachineList(string json)
  {
    JsonNode? parsed;
    try { parsed = JsonNode.Parse(json); }
    catch { throw new InvalidOperationException("could not parse the flyctl Machine list"); }
    if (parsed is not JsonArray arr)
      throw new InvalidOperationException("flyctl machine list did not return an array");
    var result = new List<FlyMachine>(arr.Count);
    foreach (var item in arr)
    {
      var machine = item as JsonObject;
      var config = machine?["config"] as JsonObject;
      var imageRef = ReadImageRef(config?["image"]) ?? ReadImageRef(machine?["image_ref"]);
      var id = machine?["id"] is JsonValue idVal && idVal.TryGetValue<string>(out var idStr) ? idStr : "";
      var state = machine?["state"] is JsonValue stVal && stVal.TryGetValue<string>(out var stStr) ? stStr : "";
      string? version = null;
      if (machine?["instance_id"] is JsonValue instVal && instVal.TryGetValue<string>(out var instStr) && instStr.Length > 0)
        version = instStr;
      else if (machine?["version"] is JsonValue verVal && verVal.TryGetValue<string>(out var verStr) && verStr.Length > 0)
        version = verStr;
      result.Add(new FlyMachine(id, state, imageRef, version, ServiceCheckGraceMs(machine)));
    }
    return [.. result];
  }

  private static void RequireAppName(string app)
  {
    if (app != app.Trim() || !AppNameRegex().IsMatch(app))
      throw new InvalidOperationException("A valid Fly app name is required");
  }

  private static void RequireMachineId(string id)
  {
    if (id.Length != 14 || !MachineIdRegex().IsMatch(id))
      throw new InvalidOperationException("unexpected machine id from flyctl");
  }

  private static async Task<string> MachineCommandAsync(FlyCommandRunner run, string[] args)
  {
    var result = await run(args);
    if (result.Status != 0)
      throw new InvalidOperationException($"flyctl {args[0]} {args[1]} failed (exit {(result.Status.HasValue ? result.Status.Value.ToString(CultureInfo.InvariantCulture) : "unknown")})");
    return result.Stdout;
  }

  public static HomogeneousFlyMachines AssertHomogeneousFlyMachines(IReadOnlyList<FlyMachine> machines, string? appName = null)
  {
    var app = appName ?? "the app";
    if (machines.Count == 0) throw new InvalidOperationException($"{app} has no Machines");
    var stopped = machines.Where(m => m.State != "started").ToList();
    if (stopped.Count > 0)
    {
      throw new InvalidOperationException(
        $"{app} machine(s) {string.Join(", ", stopped.Select(m => $"{m.Id} ({m.State})"))} are not started — start them before rolling so every Machine gets the change");
    }
    var seen = new HashSet<string>(StringComparer.Ordinal);
    foreach (var machine in machines)
    {
      RequireMachineId(machine.Id);
      if (!seen.Add(machine.Id)) throw new InvalidOperationException($"Duplicate machine {machine.Id} in {app}");
      if (string.IsNullOrEmpty(machine.ImageRef))
        throw new InvalidOperationException($"machine {machine.Id} has no readable image ref — a change that cannot name its image would outlive it");
      if (string.IsNullOrEmpty(machine.Version))
        throw new InvalidOperationException($"machine {machine.Id} has no configuration version (instance_id/version) — a change bound only to the image ref survives a same-tag redeploy");
    }
    var imageRefs = machines.Select(m => m.ImageRef!).Distinct(StringComparer.Ordinal).ToList();
    if (imageRefs.Count > 1)
    {
      throw new InvalidOperationException(
        $"{app} Machines are running MIXED builds (images: {string.Join(", ", imageRefs)}) — a deploy is in flight or a Machine was started separately. Wait for it to settle, then re-run.");
    }
    return new HomogeneousFlyMachines(
      machines.Select(m => m.Id).ToArray(),
      imageRefs[0],
      machines.ToDictionary(m => m.Id, m => m.Version!, StringComparer.Ordinal));
  }

  public static async Task<FlyMachine[]> ListFlyMachinesAsync(string app, FlyCommandRunner? run = null)
  {
    RequireAppName(app);
    var runner = run ?? FlyctlRunner();
    return ParseFlyMachineList(await MachineCommandAsync(runner, ["machine", "list", "--app", app, "--json"]));
  }

  public static async Task<bool> RestartFlyMachineAsync(
    string app,
    string machineId,
    FlyCommandRunner? run = null,
    int restartBudgetMs = 360_000,
    int pollMs = 5_000)
  {
    RequireAppName(app);
    RequireMachineId(machineId);
    var runner = run ?? FlyctlRunner();
    var budget = Math.Max(0, restartBudgetMs);
    var poll = Math.Max(1, pollMs);
    await MachineCommandAsync(runner, ["machine", "restart", machineId, "--app", app]);
    var sw = System.Diagnostics.Stopwatch.StartNew();
    var started = false;
    while (true)
    {
      var state = (await ListFlyMachinesAsync(app, runner)).FirstOrDefault(m => m.Id == machineId)?.State;
      if (state == "started") return true;
      if (!started && state is "stopped" or "suspended")
      {
        await MachineCommandAsync(runner, ["machine", "start", machineId, "--app", app]);
        started = true;
      }
      var remaining = budget - sw.ElapsedMilliseconds;
      if (remaining <= 0) return false;
      await Task.Delay((int)Math.Min(poll, remaining));
    }
  }

  public static IInPlaceInstanceProvider<FlyMachine> CreateFlyInPlaceProvider(FlyInPlaceOptions options)
  {
    RequireAppName(options.App);
    var runner = options.Run ?? FlyctlRunner();
    return new DelegateInPlaceInstanceProvider<FlyMachine>(
      name: $"fly:{options.App}",
      list: () => ListFlyMachinesAsync(options.App, runner),
      isServing: machine => options.IsServing(machine.Id),
      replace: async machine =>
      {
        if (options.Replace is not null)
        {
          await options.Replace(machine.Id);
          return;
        }
        var ok = await RestartFlyMachineAsync(options.App, machine.Id, runner, options.RestartBudgetMs, options.PollMs);
        if (!ok) throw new InvalidOperationException($"machine {machine.Id} did not reach started after a restart");
      },
      restore: async machine =>
      {
        if (options.Restore is null)
          throw new InvalidOperationException("Fly in-place rollout has no restore path — pass options.restore");
        await options.Restore(machine.Id);
      });
  }

  public static IInstanceProvider<FlyMachine> CreateFlyInstanceProvider(FlyInstanceOptions options)
  {
    RequireAppName(options.App);
    var runner = options.Run ?? FlyctlRunner();
    return new DelegateInstanceProvider<FlyMachine>(
      name: $"fly:{options.App}",
      create: async index =>
      {
        var machine = await options.Launch(index);
        RequireMachineId(machine.Id);
        return machine;
      },
      waitReady: async (machine, timeoutMs) =>
      {
        var probeTask = options.IsServing(machine);
        var delayTask = Task.Delay(Math.Max(0, timeoutMs));
        var winner = await Task.WhenAny(probeTask, delayTask);
        return ReferenceEquals(winner, probeTask) && await probeTask;
      },
      join: machine => options.Join?.Invoke(machine) ?? Task.CompletedTask,
      leave: machine => options.Leave?.Invoke(machine) ?? Task.CompletedTask,
      drain: async (machine, drainMs) =>
      {
        var budget = Math.Min(drainMs, options.StopBudgetMs);
        if (budget <= 0) return;
        RequireMachineId(machine.Id);
        await MachineCommandAsync(runner, ["machine", "stop", machine.Id, "--app", options.App]);
        var sw = System.Diagnostics.Stopwatch.StartNew();
        while (true)
        {
          var state = (await ListFlyMachinesAsync(options.App, runner)).FirstOrDefault(m => m.Id == machine.Id)?.State;
          if (state is null or "stopped" or "destroyed") return;
          var remaining = budget - sw.ElapsedMilliseconds;
          if (remaining <= 0) return;
          await Task.Delay((int)Math.Min(2_000, remaining));
        }
      },
      destroy: async machine =>
      {
        RequireMachineId(machine.Id);
        await MachineCommandAsync(runner, ["machine", "destroy", machine.Id, "--app", options.App, "--force"]);
      },
      isServing: options.IsServing,
      list: () => ListFlyMachinesAsync(options.App, runner));
  }
}

public sealed record SandboxExecOutput(int ExitCode, string Stdout, string Stderr);

public interface IRolloutSandboxHandle
{
  string Id { get; }
  Task<SandboxExecOutput> ExecAsync(string command, int timeoutMs);
}

public interface IRolloutSandboxProvider
{
  string Name { get; }
  Task DestroyAsync(string id);
}

public sealed record SandboxRolloutInstance(
  string Id,
  string? UpstreamUrl,
  IRolloutSandboxHandle? Sandbox) : IRolloutInstance;

public sealed record SandboxInstanceOptions(
  IRolloutSandboxProvider Provider,
  Func<int, Task<(IRolloutSandboxHandle Sandbox, string UpstreamUrl)>> Launch,
  Func<SandboxRolloutInstance, Task<bool>>? WaitReady = null,
  Func<SandboxRolloutInstance, Task<bool>>? ReadinessProbe = null,
  int? ReadinessTimeoutMs = null,
  int? ReadinessPollMs = null,
  string? DrainCommand = null,
  Func<int, string>? DrainCommandFactory = null,
  Func<SandboxRolloutInstance, Task>? Join = null,
  Func<SandboxRolloutInstance, Task>? Leave = null,
  Func<Task<SandboxRolloutInstance[]>>? List = null,
  HttpClient? Http = null);

public static class SandboxDeployRollout
{
  public const int DefaultSandboxReadinessTimeoutMs = 120_000;
  public const int DefaultSandboxReadinessPollMs = 2_000;

  public static string SigtermNodeProcessesCommand(int drainMs)
  {
    var seconds = Math.Max(1, (int)Math.Ceiling(drainMs / 1000.0));
    return string.Join('\n',
    [
      "for p in /proc/[0-9]*; do",
      "  c=$(tr \"\\0\" \" \" < \"$p/cmdline\" 2>/dev/null) || continue",
      "  case \"$c\" in",
      "    *node*) kill -TERM \"${p#/proc/}\" 2>/dev/null;;",
      "  esac",
      "done",
      "end=$(( $(date +%s) + " + seconds.ToString(CultureInfo.InvariantCulture) + " ))",
      "while [ \"$(date +%s)\" -lt \"$end\" ]; do",
      "  alive=0",
      "  for p in /proc/[0-9]*; do",
      "    c=$(tr \"\\0\" \" \" < \"$p/cmdline\" 2>/dev/null) || continue",
      "    case \"$c\" in",
      "      *node*) alive=1;;",
      "    esac",
      "  done",
      "  [ \"$alive\" = 0 ] && break",
      "  sleep 1",
      "done",
      "exit 0",
    ]);
  }

  public static async Task<bool> ProbeSandboxReadinessAsync(
    SandboxRolloutInstance instance,
    HttpClient? http = null,
    int timeoutMs = 5_000)
  {
    if (string.IsNullOrEmpty(instance.UpstreamUrl)) return false;
    var baseUrl = instance.UpstreamUrl.TrimEnd('/');
    var ownClient = http is null;
    var client = http ?? new HttpClient();
    try
    {
      foreach (var path in new[] { "/health/ready", "/health" })
      {
        try
        {
          using var cts = new CancellationTokenSource(timeoutMs);
          using var response = await client.GetAsync(baseUrl + path, cts.Token);
          if (response.IsSuccessStatusCode) return true;
          if (path == "/health/ready" && response.StatusCode is HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed)
            continue;
          return false;
        }
        catch
        {
          return false;
        }
      }
      return false;
    }
    finally
    {
      if (ownClient) client.Dispose();
    }
  }

  public static IInstanceProvider<SandboxRolloutInstance> CreateSandboxInstanceProvider(SandboxInstanceOptions options)
  {
    var probe = options.ReadinessProbe ?? (instance => ProbeSandboxReadinessAsync(instance, options.Http));
    return new DelegateInstanceProvider<SandboxRolloutInstance>(
      name: $"sandbox:{options.Provider.Name}",
      create: async index =>
      {
        var (sandbox, upstreamUrl) = await options.Launch(index);
        return new SandboxRolloutInstance(sandbox.Id, upstreamUrl, sandbox);
      },
      waitReady: async (instance, timeoutMs) =>
      {
        if (options.WaitReady is not null) return await options.WaitReady(instance);
        var budget = Math.Max(0, timeoutMs > 0 ? timeoutMs : (options.ReadinessTimeoutMs ?? DefaultSandboxReadinessTimeoutMs));
        var pollMs = Math.Max(1, options.ReadinessPollMs ?? DefaultSandboxReadinessPollMs);
        for (var waited = 0; waited <= budget; waited += pollMs)
        {
          if (await probe(instance)) return true;
          await Task.Delay(pollMs);
        }
        return false;
      },
      join: instance => options.Join?.Invoke(instance) ?? Task.CompletedTask,
      leave: instance => options.Leave?.Invoke(instance) ?? Task.CompletedTask,
      drain: async (instance, drainMs) =>
      {
        if (drainMs <= 0 || instance.Sandbox is null) return;
        var cmd = options.DrainCommandFactory is not null
          ? options.DrainCommandFactory(drainMs)
          : (options.DrainCommand ?? SigtermNodeProcessesCommand(drainMs));
        var result = await instance.Sandbox.ExecAsync(cmd, drainMs + 15_000);
        if (result.ExitCode != 0)
        {
          var trimmed = result.Stderr.Trim();
          if (trimmed.Length > 200) trimmed = trimmed[..200];
          throw new InvalidOperationException($"drain command exited {result.ExitCode}: {trimmed}");
        }
      },
      destroy: instance => options.Provider.DestroyAsync(instance.Id),
      isServing: probe,
      list: options.List);
  }
}

public sealed class DeployTargetException(string message, string code, Exception? inner = null)
  : Exception(message, inner)
{
  public string Code { get; } = code;
}

public sealed record DeployTargetFile(string Path, byte[] Body, string? ContentType = null);

public sealed record DeployTargetRouting(string? BasePath, string UnmatchedPaths);

public sealed record DeployTargetRequest(
  string SiteId,
  string ReleaseId,
  IReadOnlyList<DeployTargetFile> Files,
  DeployTargetRouting Routing,
  Func<string, Task>? OnPhase = null,
  Func<string, Task>? Log = null,
  Func<Task<bool>>? IsCancelled = null);

public sealed record StaticSiteManifestEntry(string ContentType, int Size, string Etag);

public sealed record DeployTargetOrigin(string Kind, string FilesBaseUrl, string ManifestUrl);

public sealed record DeployTargetRelease(
  string Target,
  string SiteId,
  string ReleaseId,
  DeployTargetOrigin Origin,
  string? Url,
  DeployTargetRouting Routing,
  int FileCount,
  long Bytes);

public sealed record S3DeleteError(string? Key, string? Code, string? Message);

public sealed record S3ListPage(string[] Keys, bool IsTruncated, string? NextContinuationToken);

public sealed class S3StorageStatusException(int statusCode, string message) : Exception(message)
{
  public int HttpStatusCode { get; } = statusCode;
}

public interface IS3DeployClient
{
  Task HeadObjectAsync(string bucket, string key, CancellationToken cancel = default);
  Task PutObjectAsync(string bucket, string key, byte[] body, string contentType, string cacheControl, string? ifNoneMatch, CancellationToken cancel = default);
  Task<S3ListPage> ListObjectsV2Async(string bucket, string prefix, string? continuationToken, CancellationToken cancel = default);
  Task<S3DeleteError[]> DeleteObjectsAsync(string bucket, string[] keys, CancellationToken cancel = default);
}

public sealed record S3DeployTargetConfig(
  string Bucket,
  string PublicBaseUrl,
  string? Endpoint = null,
  string? Region = null,
  string? AccessKeyId = null,
  string? SecretAccessKey = null,
  bool ForcePathStyle = false,
  string? KeyPrefix = null,
  string? Name = null,
  int Concurrency = 16,
  IS3DeployClient? Client = null);

public interface IDeployTargetProvider
{
  string Name { get; }
  string Hosts { get; }
  Task<DeployTargetRelease> DeployAsync(DeployTargetRequest request, CancellationToken cancel = default);
  Task RemoveAsync(string siteId, IReadOnlyList<string>? keepReleaseIds = null, CancellationToken cancel = default);
}

public sealed partial class S3DeployTarget : IDeployTargetProvider
{
  private const int MaxPathLength = 800;
  private const string ImmutableCacheControl = "public, max-age=31536000, immutable";

  [GeneratedRegex(@"^[A-Za-z0-9_-]{1,128}$")]
  private static partial Regex IdRegex();

  [GeneratedRegex(@"[\u0000-\u001f\u007f]")]
  private static partial Regex ControlCharRegex();

  private static readonly Dictionary<string, string> ContentTypes = new(StringComparer.Ordinal)
  {
    [".html"] = "text/html; charset=utf-8",
    [".htm"] = "text/html; charset=utf-8",
    [".js"] = "text/javascript; charset=utf-8",
    [".mjs"] = "text/javascript; charset=utf-8",
    [".cjs"] = "text/javascript; charset=utf-8",
    [".css"] = "text/css; charset=utf-8",
    [".json"] = "application/json; charset=utf-8",
    [".webmanifest"] = "application/manifest+json",
    [".map"] = "application/json",
    [".xml"] = "application/xml",
    [".rss"] = "application/rss+xml",
    [".atom"] = "application/atom+xml",
    [".txt"] = "text/plain; charset=utf-8",
    [".md"] = "text/markdown; charset=utf-8",
    [".csv"] = "text/csv; charset=utf-8",
    [".svg"] = "image/svg+xml",
    [".png"] = "image/png",
    [".jpg"] = "image/jpeg",
    [".jpeg"] = "image/jpeg",
    [".gif"] = "image/gif",
    [".webp"] = "image/webp",
    [".avif"] = "image/avif",
    [".ico"] = "image/x-icon",
    [".bmp"] = "image/bmp",
    [".woff"] = "font/woff",
    [".woff2"] = "font/woff2",
    [".ttf"] = "font/ttf",
    [".otf"] = "font/otf",
    [".eot"] = "application/vnd.ms-fontobject",
    [".wasm"] = "application/wasm",
    [".mp3"] = "audio/mpeg",
    [".wav"] = "audio/wav",
    [".ogg"] = "audio/ogg",
    [".mp4"] = "video/mp4",
    [".webm"] = "video/webm",
    [".pdf"] = "application/pdf",
    [".zip"] = "application/zip",
  };

  private readonly string bucket;
  private readonly string publicBase;
  private readonly string keyPrefix;
  private readonly int concurrency;
  private readonly Func<IS3DeployClient> getClient;
  private readonly TimeProvider clock;

  public string Name { get; }
  public string Hosts => "static-files";

  public S3DeployTarget(S3DeployTargetConfig config, Func<S3DeployTargetConfig, IS3DeployClient>? defaultClientFactory = null, TimeProvider? clock = null)
  {
    if (string.IsNullOrEmpty(config.Bucket))
      throw new InvalidOperationException("createS3DeployTarget: `bucket` is required");
    if (string.IsNullOrEmpty(config.PublicBaseUrl))
      throw new InvalidOperationException("createS3DeployTarget: `publicBaseUrl` is required");
    bucket = config.Bucket;
    publicBase = config.PublicBaseUrl.TrimEnd('/');
    var trimmedPrefix = (config.KeyPrefix ?? "sites/").Trim('/');
    keyPrefix = trimmedPrefix.Length > 0 ? $"{trimmedPrefix}/" : "";
    Name = config.Name ?? "s3";
    concurrency = Math.Max(1, config.Concurrency);
    this.clock = clock ?? TimeProvider.System;
    IS3DeployClient? cached = config.Client;
    getClient = () => cached ??= (defaultClientFactory ?? throw new InvalidOperationException("No S3 client configured."))(config);
  }

  public static S3DeployTarget FromConfiguration(IConfiguration config, Func<S3DeployTargetConfig, IS3DeployClient> clientFactory, TimeProvider? clock = null)
  {
    var bucket = config["DEPLOY_TARGET_S3_BUCKET"];
    var publicUrl = config["DEPLOY_TARGET_S3_PUBLIC_URL"];
    if (string.IsNullOrEmpty(bucket) || string.IsNullOrEmpty(publicUrl))
    {
      throw new InvalidOperationException(
        "The S3 deploy target is not configured: set DEPLOY_TARGET_S3_BUCKET and DEPLOY_TARGET_S3_PUBLIC_URL (plus DEPLOY_TARGET_S3_ENDPOINT and credentials for an S3-compatible store).");
    }
    return new S3DeployTarget(
      new S3DeployTargetConfig(
        Bucket: bucket,
        PublicBaseUrl: publicUrl,
        Endpoint: string.IsNullOrEmpty(config["DEPLOY_TARGET_S3_ENDPOINT"]) ? null : config["DEPLOY_TARGET_S3_ENDPOINT"],
        Region: string.IsNullOrEmpty(config["DEPLOY_TARGET_S3_REGION"]) ? null : config["DEPLOY_TARGET_S3_REGION"],
        AccessKeyId: string.IsNullOrEmpty(config["DEPLOY_TARGET_S3_ACCESS_KEY_ID"]) ? null : config["DEPLOY_TARGET_S3_ACCESS_KEY_ID"],
        SecretAccessKey: string.IsNullOrEmpty(config["DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"]) ? null : config["DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"],
        ForcePathStyle: string.Equals(config["DEPLOY_TARGET_S3_FORCE_PATH_STYLE"], "true", StringComparison.Ordinal)),
      clientFactory,
      clock);
  }

  public static string ContentTypeFor(string path, string? given = null)
  {
    if (!string.IsNullOrWhiteSpace(given)) return given.Trim();
    var slash = path.LastIndexOf('/');
    var fileName = slash >= 0 ? path[(slash + 1)..] : path;
    var dot = fileName.LastIndexOf('.');
    if (dot <= 0) return "application/octet-stream";
    return ContentTypes.TryGetValue(fileName[dot..].ToLowerInvariant(), out var ct) ? ct : "application/octet-stream";
  }

  public static string? InvalidSitePath(string? path)
  {
    if (path is null || !path.StartsWith('/')) return "must start with \"/\"";
    if (path.Length > MaxPathLength) return $"is longer than {MaxPathLength} characters";
    if (path.EndsWith('/')) return "names a directory, not a file";
    if (path.Contains('\\')) return "contains a backslash";
    if (ControlCharRegex().IsMatch(path)) return "contains a control character";
    var segments = path[1..].Split('/');
    if (segments.Any(s => s is "" or "." or "..")) return "contains an empty, \".\" or \"..\" segment";
    return null;
  }

  private static string? NormalizeBase(string? basePath)
  {
    if (basePath is null) return null;
    var trimmed = basePath.Trim().TrimEnd('/');
    if (trimmed.Length == 0) return null;
    if (!trimmed.StartsWith('/') || InvalidSitePath(trimmed) is not null)
      throw new DeployTargetException($"Invalid basePath \"{basePath}\"", "invalid-request");
    return trimmed;
  }

  private string SiteRoot(string siteId) => $"{keyPrefix}{siteId}/";
  private string ReleaseRoot(string siteId, string releaseId) => $"{SiteRoot(siteId)}{releaseId}/";
  private string PublicUrl(string key) =>
    $"{publicBase}/{string.Join('/', key.Split('/').Select(Uri.EscapeDataString))}";

  private async Task<List<string>> ListKeysAsync(string prefix, CancellationToken cancel)
  {
    var keys = new List<string>();
    string? token = null;
    do
    {
      var page = await getClient().ListObjectsV2Async(bucket, prefix, token, cancel);
      foreach (var k in page.Keys)
        if (!string.IsNullOrEmpty(k)) keys.Add(k);
      token = page.IsTruncated ? page.NextContinuationToken : null;
    } while (!string.IsNullOrEmpty(token));
    return keys;
  }

  private async Task DeleteKeysAsync(IReadOnlyList<string> keys, CancellationToken cancel)
  {
    for (var i = 0; i < keys.Count; i += 1000)
    {
      var batch = keys.Skip(i).Take(1000).ToArray();
      var errors = await getClient().DeleteObjectsAsync(bucket, batch, cancel);
      if (errors.Length > 0)
      {
        var first = errors[0];
        throw new InvalidOperationException(
          $"Could not delete {errors.Length} of {batch.Length} objects (first: {first.Key} — {first.Code ?? ""} {first.Message ?? ""})");
      }
    }
  }

  public async Task RemoveAsync(string siteId, IReadOnlyList<string>? keepReleaseIds = null, CancellationToken cancel = default)
  {
    if (!IdRegex().IsMatch(siteId))
      throw new DeployTargetException($"Invalid siteId \"{siteId}\"", "invalid-request");
    var keep = new HashSet<string>(keepReleaseIds ?? [], StringComparer.Ordinal);
    var root = SiteRoot(siteId);
    var keys = (await ListKeysAsync(root, cancel))
      .Where(key =>
      {
        var releaseId = key[root.Length..].Split('/')[0];
        return !keep.Contains(releaseId);
      })
      .ToList();
    await DeleteKeysAsync(keys, cancel);
  }

  public async Task<DeployTargetRelease> DeployAsync(DeployTargetRequest request, CancellationToken cancel = default)
  {
    var siteId = request.SiteId;
    var releaseId = request.ReleaseId;
    if (!IdRegex().IsMatch(siteId))
      throw new DeployTargetException($"Invalid siteId \"{siteId}\"", "invalid-request");
    if (!IdRegex().IsMatch(releaseId))
      throw new DeployTargetException($"Invalid releaseId \"{releaseId}\"", "invalid-request");
    var files = request.Files ?? [];
    if (files.Count == 0)
      throw new DeployTargetException("A static deploy needs the build output, and none was given", "invalid-request");

    var seen = new HashSet<string>(StringComparer.Ordinal);
    foreach (var file in files)
    {
      var problem = InvalidSitePath(file.Path);
      if (problem is not null)
        throw new DeployTargetException($"Invalid file path \"{file.Path}\": {problem}", "invalid-request");
      if (!seen.Add(file.Path))
        throw new DeployTargetException($"File \"{file.Path}\" is listed twice", "invalid-request");
    }
    if (!seen.Contains("/index.html"))
    {
      throw new DeployTargetException(
        "The build output has no /index.html, so the site would have no page to serve — check that the build wrote its output where the deploy reads it",
        "invalid-request");
    }

    var routing = new DeployTargetRouting(NormalizeBase(request.Routing.BasePath), request.Routing.UnmatchedPaths);
    async Task LogAsync(string line)
    {
      if (request.Log is null) return;
      try { await request.Log(line); } catch { }
    }
    async Task<bool> CancelledAsync() => request.IsCancelled is not null && await request.IsCancelled();

    var root = ReleaseRoot(siteId, releaseId);
    var manifestKey = $"{root}manifest.json";
    var manifestFiles = new Dictionary<string, StaticSiteManifestEntry>(StringComparer.Ordinal);
    long totalBytes = 0;
    foreach (var file in files)
    {
      if (Encoding.UTF8.GetByteCount($"{root}files{file.Path}") > 1024)
        throw new DeployTargetException("The file path exceeds the S3 key length limit", "invalid-request");
      var etag = Convert.ToHexStringLower(SHA256.HashData(file.Body))[..32];
      manifestFiles[file.Path] = new StaticSiteManifestEntry(ContentTypeFor(file.Path, file.ContentType), file.Body.Length, etag);
      totalBytes += file.Body.Length;
    }

    try
    {
      await getClient().HeadObjectAsync(bucket, manifestKey, cancel);
      throw new DeployTargetException("The static release already exists", "release-exists");
    }
    catch (S3StorageStatusException ex) when (ex.HttpStatusCode == 404)
    {
      // Release does not exist yet.
    }

    if (request.OnPhase is not null)
    {
      try { await request.OnPhase("publishing"); } catch { }
    }
    var mb = (totalBytes / 1024.0 / 1024.0).ToString("0.00", CultureInfo.InvariantCulture);
    await LogAsync($"[deploy-target:{Name}] Uploading {files.Count} files ({mb} MB) to {bucket}/{root}");

    var written = new List<string>();
    var writtenGate = new object();
    async Task PutAsync(string key, byte[] body, string contentType)
    {
      try
      {
        await getClient().PutObjectAsync(bucket, key, body, contentType, ImmutableCacheControl, "*", cancel);
        lock (writtenGate) written.Add(key);
      }
      catch (S3StorageStatusException ex) when (ex.HttpStatusCode == 412)
      {
        throw new DeployTargetException("An immutable release object already exists", "release-exists", ex);
      }
    }

    try
    {
      var nextIndex = -1;
      var uploaded = 0;
      Exception? firstError = null;
      var laneCount = Math.Max(1, Math.Min(concurrency, files.Count));
      var lanes = Enumerable.Range(0, laneCount).Select(_ => Task.Run(async () =>
      {
        while (Volatile.Read(ref firstError) is null)
        {
          var idx = Interlocked.Increment(ref nextIndex);
          if (idx >= files.Count) break;
          var file = files[idx];
          try
          {
            var count = Volatile.Read(ref uploaded);
            if (count % 32 == 0 && await CancelledAsync())
              throw new DeployTargetException("Deployment cancelled", "cancelled");
            await PutAsync($"{root}files{file.Path}", file.Body, manifestFiles[file.Path].ContentType);
            Interlocked.Increment(ref uploaded);
          }
          catch (Exception ex)
          {
            Interlocked.CompareExchange(ref firstError, ex, null);
          }
        }
      }, cancel)).ToArray();
      await Task.WhenAll(lanes);
      if (firstError is not null) throw firstError;
      if (await CancelledAsync())
        throw new DeployTargetException("Deployment cancelled", "cancelled");

      var manifestObj = new JsonObject
      {
        ["format"] = "molecule-static-site/1",
        ["siteId"] = siteId,
        ["releaseId"] = releaseId,
        ["publishedAt"] = clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        ["routing"] = new JsonObject
        {
          ["basePath"] = routing.BasePath,
          ["unmatchedPaths"] = routing.UnmatchedPaths,
        },
        ["files"] = new JsonObject(manifestFiles.Select(kv => new KeyValuePair<string, JsonNode?>(
          kv.Key,
          new JsonObject
          {
            ["contentType"] = kv.Value.ContentType,
            ["size"] = kv.Value.Size,
            ["etag"] = kv.Value.Etag,
          }))),
      };
      var manifestBytes = Encoding.UTF8.GetBytes(manifestObj.ToJsonString());
      await PutAsync(manifestKey, manifestBytes, "application/json; charset=utf-8");
    }
    catch
    {
      string[] toDelete;
      lock (writtenGate) toDelete = [.. written];
      try { await DeleteKeysAsync(toDelete, CancellationToken.None); }
      catch (Exception cleanupError)
      {
        await LogAsync($"[deploy-target:{Name}] Could not remove the partial release {root}: {cleanupError.Message}");
      }
      throw;
    }

    return new DeployTargetRelease(
      Target: Name,
      SiteId: siteId,
      ReleaseId: releaseId,
      Origin: new DeployTargetOrigin(
        Kind: "static-files",
        FilesBaseUrl: $"{PublicUrl($"{root}files")}/",
        ManifestUrl: PublicUrl($"{root}manifest.json")),
      Url: null,
      Routing: routing,
      FileCount: files.Count,
      Bytes: totalBytes);
  }
}

public sealed record StagingEnvironmentInfo(
  string Slug,
  string Branch,
  string Type,
  string Name,
  string CreatedAt,
  string Driver,
  Dictionary<string, object?>? DriverMeta = null);

public sealed record StagingDriverConfig(string ProjectPath);

public sealed record ComposeGeneratorConfig(
  int ApiPort,
  int AppPort,
  int DbPort,
  string ApiContext = "../../api",
  string AppContext = "../../app",
  string DockerfilePath = ".");

public sealed record ApiDeploymentArtifactOptions(
  string NodeImage = DockerComposeStagingProvider.NodeDeploymentImage,
  string[]? BuildCommand = null,
  string[]? RuntimeCommand = null,
  string[]? RuntimePaths = null,
  string RuntimeDirectory = ".",
  string[]? BuildPackages = null,
  string[]? RuntimePackages = null,
  int Port = 4000);

public sealed record ApiDeploymentArtifacts(
  string Dockerfile,
  string BuildScript,
  string Dockerignore);

public sealed record ComposeVersion(int Major, int Minor);

public sealed record ComposeContainerStatus(string Service, string State, string Health);

public sealed record StagingHealthStatus(bool Healthy, string ApiStatus, string AppStatus);

public sealed record StagingLogsResult(string[] Lines, string Service);

public sealed record StagingUrls(string Api, string App);

public delegate Task<(string Stdout, string Stderr)> DockerCommandRunner(string fileName, string[] args, string? cwd, int timeoutMs);

public sealed partial class DockerComposeStagingProvider
{
  public const string NodeDeploymentImage = "node:22.23.4-trixie-slim";
  private const string StagingDir = ".molecule/staging";
  private const int ComposeBuildTimeoutMs = 15 * 60 * 1000;
  private const int ComposeQueryTimeoutMs = 2 * 60 * 1000;

  [GeneratedRegex(@"^[a-z0-9][a-z0-9-]{0,62}$")]
  private static partial Regex SafeSlugRegex();

  [GeneratedRegex(@"v?(\d+)\.(\d+)\.(\d+)")]
  private static partial Regex VersionRegex();

  [GeneratedRegex(@"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$")]
  private static partial Regex NodeImageRegex();

  [GeneratedRegex(@"^[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*$")]
  private static partial Regex RelativePathRegex();

  [GeneratedRegex(@"^[a-z0-9][a-z0-9+.-]*$")]
  private static partial Regex DebianPackageRegex();

  [GeneratedRegex(@"[\0\r\n]")]
  private static partial Regex MultilineOrNullRegex();

  [GeneratedRegex(@"^# Branch: (.+)$", RegexOptions.Multiline)]
  private static partial Regex BranchHeaderRegex();

  [GeneratedRegex(@"^# Slug: (.+)$", RegexOptions.Multiline)]
  private static partial Regex SlugHeaderRegex();

  [GeneratedRegex(@"^# Created: (.+)$", RegexOptions.Multiline)]
  private static partial Regex CreatedHeaderRegex();

  private readonly DockerCommandRunner run;

  public string Name => "docker-compose";

  public DockerComposeStagingProvider(DockerCommandRunner? runner = null)
  {
    run = runner ?? DefaultDockerRunner;
  }

  private static async Task<(string Stdout, string Stderr)> DefaultDockerRunner(string fileName, string[] args, string? cwd, int timeoutMs)
  {
    var psi = new System.Diagnostics.ProcessStartInfo(fileName)
    {
      UseShellExecute = false,
      RedirectStandardOutput = true,
      RedirectStandardError = true,
      WorkingDirectory = cwd ?? Environment.CurrentDirectory,
    };
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    using var process = System.Diagnostics.Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start {fileName}");
    var stdoutTask = process.StandardOutput.ReadToEndAsync();
    var stderrTask = process.StandardError.ReadToEndAsync();
    using var cts = new CancellationTokenSource(timeoutMs);
    await process.WaitForExitAsync(cts.Token);
    var stdout = await stdoutTask;
    var stderr = await stderrTask;
    if (process.ExitCode != 0)
      throw new InvalidOperationException($"{fileName} exited with {process.ExitCode}: {stderr}");
    return (stdout, stderr);
  }

  private static string QuoteShell(string value) =>
    "'" + value.Replace("'", "'\"'\"'", StringComparison.Ordinal) + "'";

  private static string FormatCommand(string[] argv)
  {
    if (argv.Length == 0 || string.IsNullOrEmpty(argv[0]) || argv.Any(v => v is null || MultilineOrNullRegex().IsMatch(v)))
      throw new InvalidOperationException("Commands must be nonempty arrays of single-line string arguments");
    return string.Join(' ', argv.Select(QuoteShell));
  }

  private static string ValidateRelativePath(string value)
  {
    if (string.IsNullOrEmpty(value) || !RelativePathRegex().IsMatch(value) || value.Split('/').Any(p => p == ".."))
      throw new InvalidOperationException("Artifact paths must be relative paths without traversal or substitutions");
    return value;
  }

  private static string AptInstall(IEnumerable<string> packages)
  {
    var list = packages.ToArray();
    if (list.Any(p => string.IsNullOrEmpty(p) || !DebianPackageRegex().IsMatch(p)))
      throw new InvalidOperationException("System packages must be Debian package names");
    return $"apt-get update\napt-get install -y --no-install-recommends {string.Join(' ', list.Select(QuoteShell))}\nrm -rf /var/lib/apt/lists/*";
  }

  public static string AssertSafeSlug(string slug)
  {
    if (!SafeSlugRegex().IsMatch(slug))
      throw new InvalidOperationException($"Unsafe staging environment slug: {JsonSerializer.Serialize(slug)} — expected [a-z0-9-] only");
    return slug;
  }

  public static ComposeVersion? ParseComposeVersion(string output)
  {
    var match = VersionRegex().Match(output);
    if (!match.Success) return null;
    return new ComposeVersion(
      int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture),
      int.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture));
  }

  public static bool IsComposeVersionSufficient(ComposeVersion version) =>
    version.Major != 2 ? version.Major > 2 : version.Minor >= 24;

  public static int FallbackPort(int basePort, string slug, int range = 100)
  {
    uint hash = 0x811c9dc5;
    foreach (var ch in slug)
    {
      hash ^= ch;
      hash = unchecked(hash * 0x01000193);
    }
    return basePort + (int)(hash % (uint)range);
  }

  public static bool IsContainerHealthy(ComposeContainerStatus? container) =>
    container is not null &&
    (!string.IsNullOrEmpty(container.Health) ? container.Health == "healthy" : container.State == "running");

  public static string ContainerStatus(ComposeContainerStatus? container) =>
    container is null ? "not found" : (!string.IsNullOrEmpty(container.Health) ? container.Health : container.State);

  public static ApiDeploymentArtifacts GenerateApiDeploymentArtifacts(ApiDeploymentArtifactOptions? options = null)
  {
    var opts = options ?? new ApiDeploymentArtifactOptions();
    if (string.IsNullOrEmpty(opts.NodeImage) || !NodeImageRegex().IsMatch(opts.NodeImage))
      throw new InvalidOperationException("nodeImage must be one Debian/apt-based image reference");
    if (opts.Port < 1 || opts.Port > 65535)
      throw new InvalidOperationException("port must be between 1 and 65535");
    var runtimePathsRaw = opts.RuntimePaths ?? ["dist"];
    if (runtimePathsRaw.Length == 0)
      throw new InvalidOperationException("runtimePaths must name built output");
    var paths = runtimePathsRaw.Select(ValidateRelativePath).Distinct(StringComparer.Ordinal).ToArray();
    if (paths.Contains(".", StringComparer.Ordinal))
      throw new InvalidOperationException("Name runtime output paths explicitly, not the whole context");
    var directory = ValidateRelativePath(opts.RuntimeDirectory);
    var buildCmd = opts.BuildCommand ?? ["npm", "run", "build"];
    var runtimeCmd = opts.RuntimeCommand ?? ["node", "dist/server.js"];
    var buildLine = FormatCommand(buildCmd);
    _ = FormatCommand(runtimeCmd);
    var buildPkgs = new[] { "ca-certificates", "python3", "make", "g++" }
      .Concat(opts.BuildPackages ?? [])
      .Distinct(StringComparer.Ordinal);
    var runtimePkgs = new[] { "ca-certificates" }
      .Concat(opts.RuntimePackages ?? [])
      .Distinct(StringComparer.Ordinal);
    var prerequisites = AptInstall(buildPkgs);
    var runtimePrerequisites = AptInstall(runtimePkgs).Replace("\n", " && ", StringComparison.Ordinal);

    static string CopyInstruction(string source, string destination) =>
      $"COPY --from=build --chown=node:node {JsonSerializer.Serialize(new[] { $"/app/{source}", destination })}";

    var buildScript =
      "#!/bin/sh\n" +
      "set -eu\n" +
      "# Native install scripts may fall back to node-gyp on any target architecture.\n" +
      $"{prerequisites}\n" +
      "# Source and workspace manifests must exist before prepare/postinstall run.\n" +
      "npm ci --include=dev --ignore-scripts=false --no-audit --no-fund\n" +
      $"{buildLine}\n" +
      "# Preserve compiled native addons; never reinstall in a tool-less runtime.\n" +
      "npm prune --omit=dev --ignore-scripts --no-audit --no-fund\n" +
      "mkdir -p node_modules\n";

    var workdirSuffix = directory == "." ? "" : $"/{directory}";
    var dockerfile =
      "# syntax=docker/dockerfile:1\n" +
      "# Generated by @molecule/api-staging-docker-compose\n" +
      $"FROM {opts.NodeImage} AS build\n" +
      "WORKDIR /app\n" +
      "COPY . .\n" +
      "RUN <<'MOLECULE_BUILD'\n" +
      $"{buildScript}MOLECULE_BUILD\n\n" +
      $"FROM {opts.NodeImage} AS runtime\n" +
      "WORKDIR /app\n" +
      $"RUN {runtimePrerequisites}\n" +
      $"ENV NODE_ENV=production PORT={opts.Port}\n" +
      $"{CopyInstruction("package.json", "./package.json")}\n" +
      $"{CopyInstruction("node_modules", "./node_modules")}\n" +
      $"{string.Join('\n', paths.Select(p => CopyInstruction(p, $"./{p}")))}\n" +
      "USER node\n" +
      $"WORKDIR /app{workdirSuffix}\n" +
      $"EXPOSE {opts.Port}\n" +
      $"CMD {JsonSerializer.Serialize(runtimeCmd)}\n";

    var dockerignore =
      "**/node_modules\n" +
      "**/dist\n" +
      "**/.git\n" +
      "**/.keys\n" +
      "**/.env*\n" +
      "!**/.env.example\n" +
      "**/coverage\n" +
      "**/test-results\n" +
      "*.log\n";

    return new ApiDeploymentArtifacts(dockerfile, buildScript, dockerignore);
  }

  public static string GenerateApiDockerfile(ApiDeploymentArtifactOptions? options = null) =>
    GenerateApiDeploymentArtifacts(options).Dockerfile;

  public static string GenerateAppDockerfile(IReadOnlyDictionary<string, string>? envVars = null)
  {
    var keys = envVars?.Keys.ToArray() ?? [];
    var argLines = string.Join('\n', keys.Select(k => $"ARG {k}"));
    var envLines = string.Join('\n', keys.Select(k => $"ENV {k}=${k}"));
    return
      "# Generated by @molecule/api-staging-docker-compose\n" +
      $"FROM {NodeDeploymentImage} AS build\n" +
      "WORKDIR /app\n" +
      "COPY package*.json ./\n" +
      "RUN npm ci\n" +
      "COPY . .\n" +
      $"{argLines}\n" +
      $"{envLines}\n" +
      "RUN npm run build\n\n" +
      "FROM nginx:alpine\n" +
      "COPY --from=build /app/dist /usr/share/nginx/html\n" +
      "COPY --from=staging nginx.conf /etc/nginx/conf.d/default.conf\n" +
      "EXPOSE 80\n";
  }

  public static string GenerateNginxConf() =>
    "# Generated by @molecule/api-staging-docker-compose\n" +
    "server {\n" +
    "    listen 80;\n" +
    "    server_name localhost;\n" +
    "    root /usr/share/nginx/html;\n" +
    "    index index.html;\n\n" +
    "    location / {\n" +
    "        add_header Cache-Control \"no-cache\";\n" +
    "        try_files $uri $uri/ /index.html;\n" +
    "    }\n\n" +
    "    # Content-hashed build output: Vite's assets/, SvelteKit's _app/immutable/.\n" +
    "    location ~ ^/(assets|_app/immutable)/ {\n" +
    "        add_header Cache-Control \"public, max-age=31536000, immutable\";\n" +
    "        try_files $uri =404;\n" +
    "    }\n" +
    "}\n";

  public static string GenerateComposeFile(StagingEnvironmentInfo env, ComposeGeneratorConfig config)
  {
    var network = $"staging-{env.Slug}";
    var volume = $"staging-{env.Slug}-db";
    return
      "# Generated by @molecule/api-staging-docker-compose\n" +
      $"# Branch: {env.Branch}\n" +
      $"# Slug: {env.Slug}\n" +
      $"# Created: {env.CreatedAt}\n\n" +
      "services:\n" +
      "  api:\n" +
      "    build:\n" +
      $"      context: {config.ApiContext}\n" +
      $"      dockerfile: {config.DockerfilePath}/Dockerfile.api\n" +
      "    ports:\n" +
      $"      - \"{config.ApiPort}:4000\"\n" +
      "    env_file:\n" +
      "      # Base layers are optional — most projects have no .env/.env.staging and\n" +
      "      # docker compose would otherwise refuse to start (\"env file ... not found\").\n" +
      "      - path: ../../.env\n" +
      "        required: false\n" +
      "      - path: ../../.env.staging\n" +
      "        required: false\n" +
      $"      - path: ../../.env.staging.{env.Slug}\n" +
      "        required: true\n" +
      "    environment:\n" +
      "      - DATABASE_URL=postgresql://dev:dev@db:5432/molecule\n" +
      "      # PORT must stay 4000 INSIDE the container (the host port mapping and the\n" +
      "      # Dockerfile EXPOSE both target 4000). The branch env file sets\n" +
      $"      # PORT={config.ApiPort} for HOST-side tooling; without this override the\n" +
      $"      # env_file would make the API listen on {config.ApiPort} inside the\n" +
      $"      # container and the \"{config.ApiPort}:4000\" mapping would point at nothing.\n" +
      "      - PORT=4000\n" +
      "      - NODE_ENV=staging\n" +
      $"      - STAGING_SLUG={env.Slug}\n" +
      $"      - STAGING_BRANCH={env.Branch}\n" +
      "    depends_on:\n" +
      "      db:\n" +
      "        condition: service_healthy\n" +
      "    healthcheck:\n" +
      "      test: [\"CMD\", \"node\", \"-e\", \"fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"]\n" +
      "      interval: 5s\n" +
      "      timeout: 5s\n" +
      "      retries: 5\n" +
      "      start_period: 10s\n" +
      "    networks:\n" +
      $"      - {network}\n\n" +
      "  app:\n" +
      "    build:\n" +
      $"      context: {config.AppContext}\n" +
      $"      dockerfile: {config.DockerfilePath}/Dockerfile.app\n" +
      "      # The generated nginx.conf lives in the staging dir, NOT in the app build\n" +
      "      # context — expose it as a named context for the Dockerfile's COPY.\n" +
      "      additional_contexts:\n" +
      $"        staging: {config.DockerfilePath}\n" +
      "      args:\n" +
      $"        VITE_API_URL: http://localhost:{config.ApiPort}/api\n" +
      "    ports:\n" +
      $"      - \"{config.AppPort}:80\"\n" +
      "    healthcheck:\n" +
      "      test: [\"CMD-SHELL\", \"wget -qO- http://localhost:80/ || exit 1\"]\n" +
      "      interval: 5s\n" +
      "      timeout: 5s\n" +
      "      retries: 5\n" +
      "      start_period: 5s\n" +
      "    networks:\n" +
      $"      - {network}\n\n" +
      "  db:\n" +
      "    image: postgres:16\n" +
      "    ports:\n" +
      $"      - \"{config.DbPort}:5432\"\n" +
      "    environment:\n" +
      "      - POSTGRES_USER=dev\n" +
      "      - POSTGRES_PASSWORD=dev\n" +
      "      - POSTGRES_DB=molecule\n" +
      "    volumes:\n" +
      $"      - {volume}:/var/lib/postgresql/data\n" +
      "    healthcheck:\n" +
      "      test: [\"CMD-SHELL\", \"pg_isready -U dev\"]\n" +
      "      interval: 5s\n" +
      "      timeout: 5s\n" +
      "      retries: 5\n" +
      "    networks:\n" +
      $"      - {network}\n\n" +
      "volumes:\n" +
      $"  {volume}:\n\n" +
      "networks:\n" +
      $"  {network}:\n" +
      $"    name: {network}\n";
  }

  private static string ComposeFilePath(string projectPath, string slug) =>
    Path.Combine(projectPath, StagingDir, $"docker-compose.staging-{slug}.yml");

  private Task<(string Stdout, string Stderr)> ComposeAsync(string projectPath, string slug, string[] command, int timeoutMs = ComposeBuildTimeoutMs)
  {
    AssertSafeSlug(slug);
    var file = ComposeFilePath(projectPath, slug);
    var args = new[] { "compose", "-f", file, "-p", $"molecule-staging-{slug}" }.Concat(command).ToArray();
    return run("docker", args, projectPath, timeoutMs);
  }

  public async Task<(bool Met, string[] Missing)> CheckPrerequisitesAsync()
  {
    var missing = new List<string>();
    try { await run("docker", ["--version"], null, ComposeQueryTimeoutMs); }
    catch { missing.Add("docker"); }
    try
    {
      var (stdout, _) = await run("docker", ["compose", "version"], null, ComposeQueryTimeoutMs);
      var version = ParseComposeVersion(stdout);
      if (version is not null && !IsComposeVersionSufficient(version))
        missing.Add($"docker-compose >= 2.24 (found {version.Major}.{version.Minor})");
    }
    catch
    {
      missing.Add("docker-compose");
    }
    return (missing.Count == 0, [.. missing]);
  }

  public async Task<StagingUrls> UpAsync(StagingEnvironmentInfo env, StagingDriverConfig config)
  {
    AssertSafeSlug(env.Slug);
    var stagingDir = Path.Combine(config.ProjectPath, StagingDir);
    Directory.CreateDirectory(stagingDir);

    static int ReadPort(Dictionary<string, object?>? meta, string key, int fallback) =>
      meta is not null && meta.TryGetValue(key, out var val) && val is not null ? Convert.ToInt32(val, CultureInfo.InvariantCulture) : fallback;

    var apiPort = ReadPort(env.DriverMeta, "apiPort", FallbackPort(4001, env.Slug));
    var appPort = ReadPort(env.DriverMeta, "appPort", FallbackPort(5174, env.Slug));
    var dbPort = ReadPort(env.DriverMeta, "dbPort", FallbackPort(5433, env.Slug));

    var apiArtifacts = GenerateApiDeploymentArtifacts();
    await File.WriteAllTextAsync(Path.Combine(stagingDir, "Dockerfile.api"), apiArtifacts.Dockerfile);
    await File.WriteAllTextAsync(Path.Combine(stagingDir, "Dockerfile.api.dockerignore"), apiArtifacts.Dockerignore);
    await File.WriteAllTextAsync(
      Path.Combine(stagingDir, "Dockerfile.app"),
      GenerateAppDockerfile(new Dictionary<string, string> { ["VITE_API_URL"] = $"http://localhost:{apiPort}/api" }));
    await File.WriteAllTextAsync(Path.Combine(stagingDir, "Dockerfile.app.dockerignore"), apiArtifacts.Dockerignore);
    await File.WriteAllTextAsync(Path.Combine(stagingDir, "nginx.conf"), GenerateNginxConf());

    var composeContent = GenerateComposeFile(env, new ComposeGeneratorConfig(apiPort, appPort, dbPort, DockerfilePath: stagingDir));
    await File.WriteAllTextAsync(ComposeFilePath(config.ProjectPath, env.Slug), composeContent);

    var envContent = string.Join('\n',
    [
      "# Auto-generated by mlcl stage up",
      $"# Branch: {env.Branch}",
      $"# Slug: {env.Slug}",
      "NODE_ENV=staging",
      $"PORT={apiPort}",
      $"DATABASE_URL=postgresql://dev:dev@localhost:{dbPort}/molecule",
      $"STAGING_SLUG={env.Slug}",
      $"STAGING_BRANCH={env.Branch}",
      "",
    ]);
    await File.WriteAllTextAsync(Path.Combine(config.ProjectPath, $".env.staging.{env.Slug}"), envContent);

    await ComposeAsync(config.ProjectPath, env.Slug, ["up", "-d", "--build"]);
    return new StagingUrls($"http://localhost:{apiPort}", $"http://localhost:{appPort}");
  }

  public async Task DownAsync(StagingEnvironmentInfo env, StagingDriverConfig config)
  {
    try { await ComposeAsync(config.ProjectPath, env.Slug, ["down", "-v"], ComposeQueryTimeoutMs); }
    catch { }

    var stagingDir = Path.Combine(config.ProjectPath, StagingDir);
    var filesToRemove = new List<string>
    {
      ComposeFilePath(config.ProjectPath, env.Slug),
      Path.Combine(config.ProjectPath, $".env.staging.{env.Slug}"),
    };

    var composeFilesLeft = Array.Empty<string>();
    if (Directory.Exists(stagingDir))
    {
      var currentName = $"docker-compose.staging-{env.Slug}.yml";
      composeFilesLeft = Directory.GetFiles(stagingDir)
        .Select(Path.GetFileName)
        .Where(f => f is not null && f.StartsWith("docker-compose.staging-", StringComparison.Ordinal) && f.EndsWith(".yml", StringComparison.Ordinal) && f != currentName)
        .Cast<string>()
        .ToArray();
    }
    if (composeFilesLeft.Length == 0)
    {
      filesToRemove.AddRange(
      [
        Path.Combine(stagingDir, "Dockerfile.api"),
        Path.Combine(stagingDir, "Dockerfile.api.dockerignore"),
        Path.Combine(stagingDir, "Dockerfile.app"),
        Path.Combine(stagingDir, "Dockerfile.app.dockerignore"),
        Path.Combine(stagingDir, "nginx.conf"),
      ]);
    }

    foreach (var path in filesToRemove)
    {
      try { if (File.Exists(path)) File.Delete(path); }
      catch { }
    }
  }

  public async Task<StagingHealthStatus> HealthAsync(StagingEnvironmentInfo env, StagingDriverConfig config)
  {
    try
    {
      var (stdout, _) = await ComposeAsync(config.ProjectPath, env.Slug, ["ps", "--format", "json"], ComposeQueryTimeoutMs);
      var containers = new List<ComposeContainerStatus>();
      foreach (var line in stdout.Trim().Split('\n', StringSplitOptions.RemoveEmptyEntries))
      {
        try
        {
          if (JsonNode.Parse(line) is JsonObject obj)
          {
            containers.Add(new ComposeContainerStatus(
              obj["Service"]?.GetValue<string>() ?? "",
              obj["State"]?.GetValue<string>() ?? "",
              obj["Health"]?.GetValue<string>() ?? ""));
          }
        }
        catch { }
      }
      var api = containers.FirstOrDefault(c => c.Service == "api");
      var app = containers.FirstOrDefault(c => c.Service == "app");
      return new StagingHealthStatus(
        IsContainerHealthy(api) && IsContainerHealthy(app),
        ContainerStatus(api),
        ContainerStatus(app));
    }
    catch
    {
      return new StagingHealthStatus(false, "unreachable", "unreachable");
    }
  }

  public async Task<StagingLogsResult> LogsAsync(StagingEnvironmentInfo env, StagingDriverConfig config, string service = "all", int tail = 100, bool follow = false)
  {
    if (follow)
    {
      throw new InvalidOperationException(
        "@molecule/api-staging-docker-compose: logs({ follow: true }) is not supported — this driver returns a single log snapshot, not a stream. Omit 'follow' (or poll logs()) to get the current tail.");
    }
    var args = new List<string> { "logs", "--tail", tail.ToString(CultureInfo.InvariantCulture) };
    if (service != "all") args.Add(service);
    var (stdout, _) = await ComposeAsync(config.ProjectPath, env.Slug, [.. args]);
    return new StagingLogsResult(stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries), service);
  }

  public async Task<StagingEnvironmentInfo[]> ListAsync(StagingDriverConfig config)
  {
    var stagingDir = Path.Combine(config.ProjectPath, StagingDir);
    if (!Directory.Exists(stagingDir)) return [];
    var files = Directory.GetFiles(stagingDir)
      .Select(Path.GetFileName)
      .Where(f => f is not null && f.StartsWith("docker-compose.staging-", StringComparison.Ordinal) && f.EndsWith(".yml", StringComparison.Ordinal))
      .Cast<string>()
      .Order(StringComparer.Ordinal)
      .ToArray();
    var environments = new List<StagingEnvironmentInfo>(files.Length);
    foreach (var file in files)
    {
      var content = await File.ReadAllTextAsync(Path.Combine(stagingDir, file));
      var branchMatch = BranchHeaderRegex().Match(content);
      var slugMatch = SlugHeaderRegex().Match(content);
      var createdMatch = CreatedHeaderRegex().Match(content);
      var fileSlug = file["docker-compose.staging-".Length..^".yml".Length];
      var slug = slugMatch.Success ? slugMatch.Groups[1].Value : fileSlug;
      environments.Add(new StagingEnvironmentInfo(
        Slug: slug,
        Branch: branchMatch.Success ? branchMatch.Groups[1].Value : slug,
        Type: "staging",
        Name: $"staging-{slug}",
        CreatedAt: createdMatch.Success ? createdMatch.Groups[1].Value : "",
        Driver: "docker-compose"));
    }
    return [.. environments];
  }
}
