using Molecule.Api;
using Molecule.Core;
using Microsoft.Extensions.Configuration;
using StackExchange.Redis;
using System.Diagnostics;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class RedisQueueTests
{
  [Fact]
  public async Task PublishedBidirectionalJobs()
  {
    var prefix = "csq-" + Guid.NewGuid().ToString("N");
    var address = Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379";
    using var connection = await ConnectionMultiplexer.ConnectAsync(address);
    await using var provider = new RedisQueue(connection, prefix);
    var q = provider.Queue("messages");
    try
    {
      var options = RedisQueue.ConnectionOptions(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["REDIS_URL"] = "rediss://localhost:6381/3" }).Build());
      Assert.True(options.Ssl); Assert.Equal(3, options.DefaultDatabase);
      var lifecycle = new ProcessLifecycle(new Bonds([]));
      RedisQueue.RegisterLifecycle(lifecycle, () => provider);
      lifecycle.SetProvider(new LifecycleProvider(TimeProvider.System));
      var readiness = Assert.Single((await lifecycle.IsReady()).Checks);
      Assert.True(readiness.Ok); Assert.False(readiness.Critical);
      Assert.Equal("queue", readiness.Name);
      await provider.PingAsync();
      var ids = await q.SendBatchAsync([new() { ["id"] = "one", ["body"] = new JsonObject { ["text"] = "hello 😊" }, ["attributes"] = new JsonObject { ["tag"] = 2, ["ok"] = true } }, new() { ["id"] = "one", ["body"] = "ignored" }, new() { ["deduplicationId"] = "two", ["body"] = new JsonArray("world", 2) }]);
      Assert.Equal(new[] { "one", "one", "two" }, ids);
      var names = provider.ListQueues();
      Assert.Equal(2, await q.SizeAsync());
      var initial = await q.ReceiveAsync();
      Assert.Equal(2, initial.Count);
      Assert.True(JsonNode.DeepEquals(initial, await q.ReceiveAsync()));
      foreach (var item in initial) await q.NackAsync(item!.AsObject());
      var probe = provider.Queue("probe");
      await probe.SendAsync(new() { ["id"] = "node", ["body"] = "delivery" });
      var expected = JsonNode.Parse(await Published.Run("redis-queue.mjs", prefix))!;
      Assert.True(JsonNode.DeepEquals(initial, expected["initial"]), $"expected {expected["initial"]} got {initial}");
      Assert.True(JsonNode.DeepEquals(new JsonArray(ids.Select(i => JsonValue.Create(i)).ToArray()), expected["ids"]));
      Assert.True(JsonNode.DeepEquals(new JsonArray(names.Select(i => JsonValue.Create(i)).ToArray()), expected["names"]));
      var next = await q.ReceiveAsync();
      Assert.True(JsonNode.DeepEquals(next, expected["next"]), $"expected {expected["next"]} got {next}");
      foreach (var item in next) await q.AckAsync(item!.AsObject());
      Assert.Equal(0, await q.SizeAsync());
      var history = new JsonArray();
      List<long> times = [];
      var timer = Stopwatch.StartNew();
      var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var unsubscribe = probe.Subscribe(async delivery =>
      {
        history.Add(new JsonArray(delivery["id"]!.DeepClone(), delivery["body"]!.DeepClone(), delivery["receiveCount"]!.DeepClone()));
        times.Add(timer.ElapsedMilliseconds);
        if (times.Count == 1) throw new InvalidOperationException("test failure");
        if (times.Count == 2) await probe.NackAsync(delivery);
        else { await probe.AckAsync(delivery); done.TrySetResult(); }
      });
      try
      {
        await done.Task.WaitAsync(TimeSpan.FromSeconds(15));
        Assert.True(times[1] - times[0] >= 950);
        Assert.True(times[2] - times[1] >= 1900);
        Assert.True(JsonNode.DeepEquals(history, expected["history"]), $"expected {expected["history"]} got {history}");
      }
      finally { unsubscribe(); }
      await q.SendAsync(new() { ["body"] = "data" });
      await q.PurgeAsync();
      Assert.Empty(await q.ReceiveAsync());
      await q.SendAsync(new() { ["body"] = "delayed", ["delaySeconds"] = 1 });
      Assert.Equal(1, await q.SizeAsync());
      Assert.Empty(await q.ReceiveAsync());
      await Task.Delay(1100);
      Assert.Equal("delayed", await provider.ReceiveAsync<string>("messages"));
      Assert.True(Assert.Single((await lifecycle.RunShutdownHooks()).Hooks).Ok);
    }
    finally
    {
      await provider.DeleteQueueAsync("messages");
      await provider.DeleteQueueAsync("probe");
      Assert.Empty(provider.ListQueues());
    }
  }
}
