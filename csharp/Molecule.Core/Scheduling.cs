using Molecule.Core.Delegates;
using System.Text.Json;

namespace Molecule.Core;

public sealed class ScheduledJobs : ISchedulerProvider, IDisposable
{
  sealed class Entry(ScheduledTask task)
  {
    public ScheduledTask Task = task;
    public ITimer? Timer;
    public DateTimeOffset? Last, Next, Success;
    public bool Running;
    public long? Duration;
    public int Runs, Failures;
    public string? Error;
    public void Stop() { Timer?.Dispose(); Timer = null; Next = null; }
    static string? Iso(DateTimeOffset? value) => value.HasValue ? AxiomIngester.Iso(value.Value) : null;
    public JsonElement Status() => JsonSerializer.SerializeToElement(new { name = Task.Name, lastRunAt = Iso(Last), nextRunAt = Iso(Next), isRunning = Running, lastError = Error, durationMs = Duration, totalRuns = Runs, totalFailures = Failures, lastSuccessAt = Iso(Success), enabled = Task.Enabled != false });
  }
  readonly Lock gate = new();
  readonly Dictionary<string, Entry> jobs = new();
  readonly List<string> order = [];
  readonly HashSet<string> active = [];
  readonly bool triggered, respectInterval;
  readonly TimeProvider clock;
  readonly ILogSink logger;
  readonly double stagger;
  bool started, sweeping;
  long index;
  public ScheduledJobs(bool triggered = false, bool respectInterval = false, double staggerMs = 2000, TimeProvider? clock = null, ILogSink? logger = null)
  {
    if (!double.IsFinite(staggerMs) || staggerMs < 0) throw new ArgumentException("The scheduler stagger must be nonnegative and finite");
    this.triggered = triggered; this.respectInterval = respectInterval; stagger = staggerMs; this.clock = clock ?? TimeProvider.System; this.logger = logger ?? new ConsoleLogger();
  }
  public JsonElement? GetStatus(string name) { lock (gate) return jobs.GetValueOrDefault(name)?.Status(); }
  public JsonElement[] GetAllStatuses() { lock (gate) return order.Select(name => jobs[name].Status()).ToArray(); }
  public void Schedule(ScheduledTask task)
  {
    if (!triggered && (!double.IsFinite(task.IntervalMs) || task.IntervalMs <= 0)) throw new ArgumentException("A scheduled task interval must be positive and finite");
    lock (gate)
    {
      if (jobs.TryGetValue(task.Name, out var old)) old.Stop(); else order.Add(task.Name);
      var entry = jobs[task.Name] = new(task);
      if (started && !triggered && task.Enabled != false) ScheduleTimer(entry);
    }
  }
  public bool Unschedule(string name)
  {
    lock (gate)
    {
      if (!jobs.Remove(name, out var entry)) return false;
      entry.Stop(); order.Remove(name); return true;
    }
  }
  void ScheduleTimer(Entry entry)
  {
    var delay = TimeSpan.FromMilliseconds(index++ % Math.Max(1, jobs.Values.Count(e => e.Task.Enabled != false)) * stagger);
    var period = TimeSpan.FromMilliseconds(Math.Max(1, entry.Task.IntervalMs));
    entry.Next = clock.GetUtcNow() + delay;
    ITimer? timer = null; timer = clock.CreateTimer(_state =>
    {
      lock (gate)
      {
        if (!started || entry.Timer != timer || jobs.GetValueOrDefault(entry.Task.Name) != entry) return;
        entry.Next = clock.GetUtcNow() + period;
      }
      _ = Run(entry);
    }, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    entry.Timer = timer;
    timer.Change(delay, period);
  }
  public void Start()
  {
    lock (gate)
    {
      if (started) return;
      started = true; index = 0;
      if (!triggered) foreach (string name in order) if (jobs[name].Task.Enabled != false) ScheduleTimer(jobs[name]);
    }
  }
  public void Stop() { lock (gate) { started = false; foreach (var e in jobs.Values) e.Stop(); } }
  public void Dispose() => Stop();
  async Task Run(Entry entry)
  {
    string name = entry.Task.Name;
    lock (gate)
    {
      if (!started || jobs.GetValueOrDefault(name) != entry) return;
      if (!active.Add(name)) { logger.Write(Severity.Warn, $"Scheduler task '{name}' skipped: previous execution still running"); return; }
      entry.Running = true;
    }
    long start = clock.GetTimestamp();
    Exception? failure = null;
    try { await entry.Task.Handler(); } catch (Exception e) { failure = e; }
    string type = failure == null || failure.GetType() == typeof(Exception) ? "Error" : failure.GetType().Name;
    lock (gate)
    {
      if (failure != null) { entry.Error = triggered ? type : failure.Message; entry.Failures++; }
      else { entry.Success = clock.GetUtcNow(); entry.Error = null; }
      entry.Running = false; active.Remove(name); entry.Duration = (long)clock.GetElapsedTime(start).TotalMilliseconds;
      entry.Runs++; entry.Last = clock.GetUtcNow();
    }
    if (failure != null) logger.Write(Severity.Error, $"Scheduler task '{name}' failed: {type}");
  }
  public async Task<JsonElement[]> RunDueTasks()
  {
    if (!triggered) throw new InvalidOperationException("Only externally triggered schedules support sweeps.");
    Entry[] snapshot;
    lock (gate)
    {
      if (!started) { logger.Write(Severity.Warn, "Cloudflare scheduler: runDueTasks() called before start(); nothing ran"); return []; }
      if (sweeping) return GetAllStatuses();
      sweeping = true; snapshot = order.Select(n => jobs[n]).ToArray();
    }
    try
    {
      var now = clock.GetUtcNow();
      foreach (var entry in snapshot)
      {
        lock (gate)
        {
          if (!started) break;
          if (entry.Task.Enabled == false || jobs.GetValueOrDefault(entry.Task.Name) != entry) continue;
          if (respectInterval && entry.Last is { } last && (now - last).TotalMilliseconds < entry.Task.IntervalMs) continue;
        }
        await Run(entry);
      }
      return GetAllStatuses();
    }
    finally { lock (gate) sweeping = false; }
  }
}
