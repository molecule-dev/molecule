using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CronTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.Parse("2026-03-04T10:01:07.000Z"); }

  sealed class ManualClock(DateTimeOffset start) : TimeProvider
  {
    private DateTimeOffset now = start;
    private readonly List<ManualTimer> timers = [];
    public override DateTimeOffset GetUtcNow() => now;
    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
      var timer = new ManualTimer(this, callback, state);
      lock (timers) timers.Add(timer);
      timer.Change(dueTime, period);
      return timer;
    }
    public void Advance(TimeSpan delta)
    {
      now += delta;
      while (true)
      {
        ManualTimer[] due;
        lock (timers) due = timers.Where(t => !t.Disposed && t.DueAt <= now).ToArray();
        if (due.Length == 0) break;
        foreach (var timer in due) timer.Fire();
      }
    }
    sealed class ManualTimer(ManualClock owner, TimerCallback callback, object? state) : ITimer
    {
      public DateTimeOffset? DueAt;
      public bool Disposed;
      public bool Change(TimeSpan dueTime, TimeSpan period)
      {
        if (Disposed) return false;
        DueAt = dueTime == Timeout.InfiniteTimeSpan ? null : owner.now + dueTime;
        return true;
      }
      public void Fire()
      {
        if (Disposed) return;
        DueAt = null;
        callback(state);
      }
      public void Dispose() { Disposed = true; DueAt = null; }
      public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
    }
  }

  [Fact]
  public async Task PublishedLifecycle()
  {
    var data = JsonNode.Parse(await Published.Run("cron.mjs"))!;
    var rows = data["rows"]!.AsArray(); Assert.Equal(35, rows.Count);
    foreach (var row in rows)
    {
      using var provider = new CronJobs("UTC", new Clock());
      int executions = 0;
      Task<string> Start() => provider.Schedule("job", row!["expression"]!.ToString(), () => { if (++executions == 3) throw new Exception("fixture"); return Task.CompletedTask; }, row["options"]!.Deserialize<JsonElement>());
      if (row!["error"] != null)
      {
        var e = await Assert.ThrowsAsync<ArgumentException>(Start);
        Assert.Equal(row["error"]!.ToString(), e.Message); continue;
      }
      var id = await Start();
      Assert.True(Guid.TryParseExact(id, "D", out _));
      int index = 0;
      async Task Snap(string? error = null)
      {
        var state = new JsonObject { ["jobs"] = JsonNode.Parse(JsonSerializer.Serialize(await provider.List()).Replace(id, "$id")), ["executions"] = executions };
        if (index != 0) state["error"] = error?.Replace(id, "$id");
        var expected = row["states"]![index++];
        Assert.True(JsonNode.DeepEquals(expected, state), $"{index} expected {expected} got {state}");
      }
      await Snap();
      foreach (Func<string, Task> method in new Func<string, Task>[] { provider.Pause, provider.RunNow, provider.Resume, provider.RunNow, provider.RunNow, provider.Pause, provider.Resume, provider.Cancel, provider.Resume, provider.Pause, provider.RunNow, provider.Cancel })
      {
        var error = await Record.ExceptionAsync(() => method(id));
        await Snap(error?.Message);
      }
      Assert.Equal(row["states"]!.AsArray().Count, index);
      await provider.Close(); Assert.Empty(await provider.List());
    }

    // Extended cron expressions & impossible dates
    var extended = data["extended"]!.AsArray();
    Assert.Equal(27, extended.Count);
    foreach (var row in extended)
    {
      using var provider = new CronJobs("UTC", new Clock());
      var expression = row!["expression"]!.ToString();
      if (row["error"] != null)
      {
        var e = await Assert.ThrowsAsync<ArgumentException>(() => provider.Schedule("ext", expression, () => Task.CompletedTask));
        Assert.Equal(row["error"]!.ToString(), e.Message);
      }
      else
      {
        await provider.Schedule("ext", expression, () => Task.CompletedTask);
        var job = (await provider.List()).Single();
        Assert.Equal(row["nextRun"]!.ToString(), job.GetProperty("nextRun").GetString());
      }
    }

    // Invalid timezone throws
    Assert.True(data["invalidTimezoneThrows"]!.GetValue<bool>());
    using (var tzProvider = new CronJobs("UTC", new Clock()))
    {
      await Assert.ThrowsAsync<TimeZoneNotFoundException>(() =>
        tzProvider.Schedule("tz", "* * * * *", () => Task.CompletedTask, JsonSerializer.SerializeToElement(new { timezone = "Mars/Olympus_Mons" })));
    }

    var live = data["live"]!.AsObject();

    // noOverlap: true skips ticks while previous execution is in flight
    {
      var exp = live["noOverlapTrue"]!.AsObject();
      var clock = new ManualClock(DateTimeOffset.Parse("2026-03-04T10:01:07.000Z"));
      using var provider = new CronJobs("UTC", clock);
      int running = 0, maxConcurrent = 0, calls = 0;
      var gate = new TaskCompletionSource();
      await provider.Schedule("no-overlap", "* * * * * *", async () =>
      {
        calls++;
        running++;
        if (running > maxConcurrent) maxConcurrent = running;
        await gate.Task;
        running--;
      }, JsonSerializer.SerializeToElement(new { noOverlap = true }));
      clock.Advance(TimeSpan.FromSeconds(1));
      clock.Advance(TimeSpan.FromSeconds(1));
      Assert.Equal(exp["maxConcurrent"]!.GetValue<int>(), maxConcurrent);
      Assert.Equal(exp["overlapped"]!.GetValue<bool>(), maxConcurrent > 1);
      Assert.Equal(exp["calls"]!.GetValue<int>(), calls);
      gate.SetResult();
      Assert.Equal(0, running);
      clock.Advance(TimeSpan.FromSeconds(1));
      Assert.Equal(2, calls);
    }

    // noOverlap: false allows overlapping ticks
    {
      var exp = live["noOverlapFalse"]!.AsObject();
      var clock = new ManualClock(DateTimeOffset.Parse("2026-03-04T10:01:07.000Z"));
      using var provider = new CronJobs("UTC", clock);
      int running = 0, maxConcurrent = 0, calls = 0;
      var gate = new TaskCompletionSource();
      await provider.Schedule("allow-overlap", "* * * * * *", async () =>
      {
        calls++;
        running++;
        if (running > maxConcurrent) maxConcurrent = running;
        await gate.Task;
        running--;
      }, JsonSerializer.SerializeToElement(new { noOverlap = false }));
      clock.Advance(TimeSpan.FromSeconds(1));
      clock.Advance(TimeSpan.FromSeconds(1));
      Assert.Equal(exp["overlapped"]!.GetValue<bool>(), maxConcurrent > 1);
      Assert.True(maxConcurrent >= 2);
      Assert.Equal(2, calls);
      gate.SetResult();
    }

    // Scheduled tick throwing logs error and keeps job active for next tick
    {
      var exp = live["throwingTick"]!.AsObject();
      var clock = new ManualClock(DateTimeOffset.Parse("2026-03-04T10:01:07.000Z"));
      List<(Severity Level, object?[] Args)> logs = [];
      using var provider = new CronJobs("UTC", clock, new ConsoleLogger((level, args) => logs.Add((level, args))));
      int calls = 0;
      var id = await provider.Schedule("flaky", "* * * * * *", () =>
      {
        calls++;
        if (calls == 1) throw new InvalidOperationException("transient");
        return Task.CompletedTask;
      });
      clock.Advance(TimeSpan.FromSeconds(1));
      var afterFirst = (await provider.List()).Single();
      Assert.Equal(exp["statusAfterFirst"]!.ToString(), afterFirst.GetProperty("status").GetString());
      var entry = Assert.Single(logs);
      Assert.Equal(Severity.Error, entry.Level);
      Assert.Equal(exp["logMessage"]!.ToString(), entry.Args[0]!.ToString());
      var meta = Assert.IsType<Dictionary<string, object>>(entry.Args[1]);
      Assert.Equal(exp["logName"]!.ToString(), meta["name"]);
      Assert.Equal(exp["logJobIdMatches"]!.GetValue<bool>(), Equals(meta["jobId"], id));
      Assert.Equal(exp["logError"]!.ToString(), Assert.IsType<InvalidOperationException>(meta["error"]).Message);
      clock.Advance(TimeSpan.FromSeconds(1));
      var afterSecond = (await provider.List()).Single();
      Assert.Equal(exp["calls"]!.GetValue<int>(), calls);
      Assert.Equal(exp["statusAfterSecond"]!.ToString(), afterSecond.GetProperty("status").GetString());
      Assert.Equal(exp["runCount"]!.GetValue<int>(), afterSecond.GetProperty("runCount").GetInt32());
    }

    // maxRuns reached on scheduled ticks transitions job to completed
    {
      var exp = live["maxRunsScheduled"]!.AsObject();
      var clock = new ManualClock(DateTimeOffset.Parse("2026-03-04T10:01:07.000Z"));
      using var provider = new CronJobs("UTC", clock);
      int calls = 0;
      await provider.Schedule("limited", "* * * * * *", () => { calls++; return Task.CompletedTask; }, JsonSerializer.SerializeToElement(new { maxRuns = 2 }));
      clock.Advance(TimeSpan.FromSeconds(1));
      Assert.Equal("active", (await provider.List()).Single().GetProperty("status").GetString());
      clock.Advance(TimeSpan.FromSeconds(1));
      var done = (await provider.List()).Single();
      Assert.Equal(exp["calls"]!.GetValue<int>(), calls);
      Assert.Equal(exp["status"]!.ToString(), done.GetProperty("status").GetString());
      Assert.Equal(exp["runCount"]!.GetValue<int>(), done.GetProperty("runCount").GetInt32());
      Assert.Equal(exp["hasNextRun"]!.GetValue<bool>(), done.TryGetProperty("nextRun", out _));
      clock.Advance(TimeSpan.FromSeconds(1));
      Assert.Equal(2, calls);
    }

    // startDate and endDate transitions on scheduled ticks
    {
      var exp = live["windowTransitions"]!.AsObject();
      var baseTime = DateTimeOffset.Parse("2026-03-04T10:01:07.000Z");
      var clock = new ManualClock(baseTime);
      using var provider = new CronJobs("UTC", clock);
      var startAt = baseTime.AddSeconds(2);
      DateTimeOffset? firstStartRun = null;
      await provider.Schedule("delayed-start", "* * * * * *", () => { firstStartRun ??= clock.GetUtcNow(); return Task.CompletedTask; }, JsonSerializer.SerializeToElement(new { startDate = startAt.ToString("O") }));
      var endAt = baseTime.AddSeconds(1);
      int endRuns = 0;
      var endId = await provider.Schedule("ending-soon", "* * * * * *", () => { endRuns++; return Task.CompletedTask; }, JsonSerializer.SerializeToElement(new { endDate = endAt.ToString("O") }));

      clock.Advance(TimeSpan.FromSeconds(1)); // +1s: before startAt, at endAt
      Assert.Null(firstStartRun);
      Assert.Equal(1, endRuns);

      clock.Advance(TimeSpan.FromSeconds(1)); // +2s: at startAt, past endAt
      Assert.NotNull(firstStartRun);
      Assert.Equal(exp["ranAtOrAfterStart"]!.GetValue<bool>(), firstStartRun >= startAt);
      var endJob = (await provider.List()).Single(j => j.GetProperty("id").GetString() == endId);
      Assert.Equal(exp["endStatus"]!.ToString(), endJob.GetProperty("status").GetString());
      Assert.Equal(exp["endHasNextRun"]!.GetValue<bool>(), endJob.TryGetProperty("nextRun", out _));
      Assert.Equal(exp["endRanBeforeExpiry"]!.GetValue<bool>(), endRuns >= 1);
      Assert.Equal(1, endRuns);
    }

    using var real = new CronJobs("UTC");
    TaskCompletionSource fired = new(TaskCreationOptions.RunContinuationsAsynchronously);
    await real.Schedule("test", "* * * * * *", () => { fired.TrySetResult(); return Task.CompletedTask; }, JsonSerializer.SerializeToElement(new { maxRuns = 1 }));
    await fired.Task.WaitAsync(TimeSpan.FromSeconds(5));
    Assert.Equal(1, (await real.List()).Single().GetProperty("runCount").GetInt32());
  }
}
