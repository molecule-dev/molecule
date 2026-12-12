using Cronos;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class CronJobs(string? timezone = null, TimeProvider? time = null, ILogSink? log = null) : ICronProvider, IDisposable
{
  readonly TimeProvider clock = time ?? TimeProvider.System;
  readonly Lock gate = new();
  readonly Dictionary<string, Job> jobs = [];
  readonly List<string> order = [];
  sealed class Job(string name, string cron, Func<Task> handler, JsonObject options, CronExpression expression, TimeZoneInfo zone)
  {
    public string Name = name, Id = Guid.NewGuid().ToString(), Status = "active", Cron = cron;
    public Func<Task> Handler = handler;
    public int Runs, Running;
    public bool Limit => options["maxRuns"] is { } max && Runs >= max.GetValue<int>();
    public bool NoOverlap => options["noOverlap"]?.GetValue<bool>() == true;
    public DateTimeOffset? Start = Date(options["startDate"]), End = Date(options["endDate"]), Last, Next;
    static DateTimeOffset? Date(JsonNode? n) => DateTimeOffset.TryParse(n?.ToString(), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal, out var dt) ? dt : null;
    public DateTimeOffset? Upcoming(DateTimeOffset now) => expression.GetNextOccurrence(now, zone);
    public ITimer? Timer;
    public void Stop(string status) { Status = status; Next = null; Timer?.Dispose(); Timer = null; }
    public JsonElement Describe()
    {
      JsonObject doc = new() { ["id"] = Id, ["name"] = Name, ["cron"] = Cron, ["status"] = Status, ["runCount"] = Runs };
      if (Last != null) doc["lastRun"] = AxiomIngester.Iso(Last.Value);
      if (Next != null) doc["nextRun"] = AxiomIngester.Iso(Next.Value);
      return JsonSerializer.SerializeToElement(doc);
    }
  }
  Job Find(string id) => jobs.TryGetValue(id, out var job) ? job : throw new InvalidOperationException("Cron job not found: " + id);
  public async Task<string> Schedule(string name, string cron, Func<Task> handler, JsonElement? options = null)
  {
    var opts = options?.Deserialize<JsonObject>() ?? new();
    var format = cron.Split(' ', StringSplitOptions.RemoveEmptyEntries).Length == 6 ? CronFormat.IncludeSeconds : CronFormat.Standard;
    if (!CronExpression.TryParse(cron, format, out var expression)) throw new ArgumentException($"Invalid cron expression for job '{name}': \"{cron}\". Expected 5 or 6 space-separated fields (e.g. '0 3 * * *' or '*/10 * * * * *').");
    var tz = opts["timezone"]?.ToString() ?? timezone;
    var job = new Job(name, cron, handler, opts, expression, tz == null ? TimeZoneInfo.Local : TimeZoneInfo.FindSystemTimeZoneById(tz));
    lock (gate) Arm(job);
    if (opts["runOnInit"]?.GetValue<bool>() == true) await Execute(job, false);
    lock (gate) { jobs.Add(job.Id, job); order.Add(job.Id); }
    return job.Id;
  }
  void Arm(Job job)
  {
    var now = clock.GetUtcNow();
    job.Next = job.Upcoming(now);
    if (job.Next == null) return;
    job.Timer ??= clock.CreateTimer(_ => Tick(job), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    var delay = job.Next.Value - now;
    job.Timer.Change(delay.TotalDays > 1 ? TimeSpan.FromDays(1) : delay, Timeout.InfiniteTimeSpan);
  }
  void Tick(Job job)
  {
    lock (gate)
    {
      if (job.Status != "active") return;
      bool due = job.Next <= clock.GetUtcNow();
      Arm(job);
      if (!due) return;
    }
    _ = Execute(job, false);
  }
  async Task Execute(Job job, bool manual)
  {
    lock (gate)
    {
      var now = clock.GetUtcNow();
      if (!manual)
      {
        if (job.Status != "active" || job.Limit || job.NoOverlap && job.Running > 0 || job.Start > now) return;
        if (job.End < now) { job.Stop("completed"); return; }
      }
      else if (job.Limit) throw new InvalidOperationException($"Cron job {job.Id} reached its execution limit.");
      job.Running++; job.Runs++; job.Last = now;
    }
    try { await job.Handler(); }
    catch (Exception e) when (!manual) { (log ?? new ConsoleLogger()).Write(Severity.Error, "Cron job handler threw — job stays scheduled for its next tick", new Dictionary<string, object> { { "error", e }, { "jobId", job.Id }, { "name", job.Name } }); }
    finally { lock (gate) { job.Running--; if (job.Limit) job.Stop("completed"); } }
  }
  public Task Cancel(string jobId) { lock (gate) { Find(jobId).Stop("cancelled"); jobs.Remove(jobId); order.Remove(jobId); } return Task.CompletedTask; }
  public Task Pause(string jobId) { lock (gate) Find(jobId).Stop("paused"); return Task.CompletedTask; }
  public Task Resume(string jobId)
  {
    lock (gate) { var job = Find(jobId); if (job.Limit) job.Stop("completed"); else { job.Status = "active"; Arm(job); } }
    return Task.CompletedTask;
  }
  public Task RunNow(string jobId) { Job job; lock (gate) job = Find(jobId); return Execute(job, true); }
  public Task<JsonElement[]> List() { lock (gate) return Task.FromResult(order.Select(id => jobs[id].Describe()).ToArray()); }
  public Task Close() { Dispose(); return Task.CompletedTask; }
  public void Dispose() { lock (gate) { foreach (var job in jobs.Values) job.Stop("cancelled"); jobs.Clear(); order.Clear(); } }
}
