using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CronTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.Parse("2026-03-04T10:01:07.000Z"); }
  [Fact]
  public async Task PublishedLifecycle()
  {
    var rows = JsonNode.Parse(await Published.Run("cron.mjs"))!.AsArray(); Assert.Equal(35, rows.Count);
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
    using var real = new CronJobs("UTC");
    TaskCompletionSource fired = new(TaskCreationOptions.RunContinuationsAsynchronously);
    await real.Schedule("test", "* * * * * *", () => { fired.TrySetResult(); return Task.CompletedTask; }, JsonSerializer.SerializeToElement(new { maxRuns = 1 }));
    await fired.Task.WaitAsync(TimeSpan.FromSeconds(5));
    Assert.Equal(1, (await real.List()).Single().GetProperty("runCount").GetInt32());
  }
}
