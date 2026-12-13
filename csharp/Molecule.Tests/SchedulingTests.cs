using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SchedulingTests
{
  sealed class Clock : TimeProvider
  {
    long now = 1700000000000;
    readonly List<Timer> timers = [];
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(now);
    public override long GetTimestamp() => now;
    public override long TimestampFrequency => 1000;
    sealed class Timer(Clock clock, TimerCallback callback, object? state) : ITimer
    {
      public long Due = long.MaxValue;
      long period;
      public void Tick() { Due += period; callback(state); }
      public bool Change(TimeSpan delay, TimeSpan interval)
      {
        Due = delay == Timeout.InfiniteTimeSpan ? long.MaxValue : clock.now + (long)delay.TotalMilliseconds;
        period = (long)interval.TotalMilliseconds; return true;
      }
      public void Dispose() => clock.timers.Remove(this);
      public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
    }
    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan delay, TimeSpan interval)
    {
      var t = new Timer(this, callback, state); timers.Add(t); t.Change(delay, interval); return t;
    }
    public void Advance(long ms)
    {
      long end = now + ms;
      while (timers.MinBy(t => t.Due) is { } next && next.Due <= end) { now = next.Due; next.Tick(); }
      now = end;
    }
  }
  [Fact]
  public async Task PublishedSchedules()
  {
    var rows = JsonNode.Parse(await Published.Run("scheduler.mjs"))!.AsArray(); Assert.Equal(3, rows.Count);
    foreach (var row in rows)
    {
      var kind = row!["kind"]!.ToString();
      Clock clock = new();
      using var jobs = new ScheduledJobs(kind != "local", kind == "respect", 5, clock, new ConsoleLogger((_, _) => { }));
      List<string> calls = [];
      int index = 0;
      void Snap()
      {
        var state = JsonSerializer.SerializeToNode(new { all = jobs.GetAllStatuses(), one = jobs.GetStatus("alpha"), unknown = jobs.GetStatus("absent"), calls });
        var expected = row["states"]![index++];
        Assert.True(JsonNode.DeepEquals(expected, state), $"{kind} {index} expected {expected} got {state}");
      }
      void Add(string name, int interval, bool enabled = true) => jobs.Schedule(new(name, interval, () =>
      {
        calls.Add(name);
        if (name == "beta" && calls.Count(n => n == "beta") % 2 == 1) throw new Exception("fixture");
        return Task.CompletedTask;
      }, enabled));
      async Task Tick(int ms) { clock.Advance(ms); if (kind != "local") await jobs.RunDueTasks(); Snap(); }
      Add("alpha", 20); Add("off", 12, false); Add("beta", 30); Snap();
      if (kind != "local") Assert.Empty(await jobs.RunDueTasks());
      jobs.Start(); jobs.Start(); Snap();
      foreach (int n in new[] { 0, 5, 15, 15, 5, 20, 5 }) await Tick(n);
      Add("alpha", 20); Snap(); await Tick(0); Add("late", 10); Snap(); await Tick(10);
      Assert.Equal(row["removed"]!.Deserialize<bool[]>(), new[] { jobs.Unschedule("alpha"), jobs.Unschedule("alpha"), jobs.Unschedule("none") });
      await Tick(10); jobs.Stop(); Snap(); await Tick(50); jobs.Start(); Snap(); await Tick(0); await Tick(5); jobs.Stop(); Snap();
      Assert.Equal(row["states"]!.AsArray().Count, index);
    }
    Assert.Throws<ArgumentException>(() => new ScheduledJobs(staggerMs: -1));
    using var regular = new ScheduledJobs();
    Assert.Throws<ArgumentException>(() => regular.Schedule(new("bad", 0, () => Task.CompletedTask)));
    using var triggered = new ScheduledJobs(triggered: true);
    TaskCompletionSource release = new(TaskCreationOptions.RunContinuationsAsynchronously);
    int executed = 0;
    triggered.Schedule(new("block", 10, async () => { executed++; await release.Task; }));
    triggered.Start(); var pending = triggered.RunDueTasks();
    Assert.True((await triggered.RunDueTasks()).Single().GetProperty("isRunning").GetBoolean());
    release.SetResult(); await pending;
    Assert.Equal(1, executed);
  }
}
