using Molecule.Api;
using Molecule.Core;
using Microsoft.Extensions.Configuration;
using StackExchange.Redis;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class RedisQueueTests
{
  private sealed class CaptureSink : ILogSink
  {
    public readonly List<(Severity Level, string Message)> Entries = [];
    public void Write(Severity level, params object?[] args)
    {
      lock (Entries) Entries.Add((level, string.Join(" ", args.Select(a => a?.ToString() ?? ""))));
    }
  }

  private static int ReserveClosedPort()
  {
    using var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    var port = ((IPEndPoint)listener.LocalEndpoint).Port;
    listener.Stop();
    return port;
  }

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

  [Fact]
  public async Task PublishedPrefixInteropFailuresAndValidation()
  {
    var prefix = "csq-" + Guid.NewGuid().ToString("N");
    var defaultQueue = "def-" + Guid.NewGuid().ToString("N");
    var address = Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379";
    using var connection = await ConnectionMultiplexer.ConnectAsync(address);
    var db = connection.GetDatabase();
    var sink = new CaptureSink();

    // Default trailing-colon prefix ("molecule:queue:") live interop against published BullMQ!
    await using var defaultProvider = new RedisQueue(connection, logger: sink);
    await using var provider = new RedisQueue(connection, prefix, logger: sink);
    try
    {
      // Validation: queue names, prefixes, and reserved/invalid job IDs.
      Assert.Throws<ArgumentException>(() => provider.Queue("bad:name"));
      Assert.Throws<ArgumentException>(() => provider.Queue(""));
      Assert.Throws<ArgumentException>(() => provider.Queue("bad space"));
      await using var badPrefix = new RedisQueue(connection, "bad prefix");
      Assert.Throws<ArgumentException>(() => badPrefix.Queue("ok"));
      var validQ = provider.Queue("validation");
      foreach (var badId in new[] { "", "a:b", "id", "meta", "wait", "active", "marker", "delayed", "failed", "completed", "events", "paused", "stalled", "prioritized" })
        await Assert.ThrowsAsync<ArgumentException>(() => validQ.SendAsync(new() { ["id"] = badId, ["body"] = 1 }));

      // Empty SendBatchAsync & ReceiveAsync(maxMessages <= 0) & visibilityTimeout warning & DeleteQueueAsync on unseen queue.
      Assert.Empty(await validQ.SendBatchAsync([]));
      Assert.Empty(await validQ.ReceiveAsync(new() { ["maxMessages"] = 0 }));
      Assert.Empty(await validQ.ReceiveAsync(new() { ["maxMessages"] = -3 }));
      Assert.Empty(await validQ.ReceiveAsync(new() { ["visibilityTimeout"] = 30 }));
      Assert.Contains(sink.Entries, e => e.Level == Severity.Warn && e.Message.Contains("has no effect — receive() is a PEEK"));
      var unseenName = "unseen-" + Guid.NewGuid().ToString("N")[..8];
      await provider.DeleteQueueAsync(unseenName);
      Assert.DoesNotContain(unseenName, provider.ListQueues());

      // Seed default-prefix queue from C# for Node BullMQ to receive.
      var dq = defaultProvider.Queue(defaultQueue);
      await dq.SendAsync(new() { ["id"] = "from-cs-default", ["body"] = new JsonObject { ["hi"] = "bullmq" }, ["attributes"] = new JsonObject { ["k"] = "v" } });

      // Seed a legacy non-envelope job directly into Redis for BOTH Node and C# to decode.
      var legacyRoot = prefix + ":legacy:";
      var legacyPayload = """{"legacy":true,"__molecule_queue_envelope":"1"}""";
      var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      await db.HashSetAsync(legacyRoot + "leg-1", [new("name", "message"), new("data", legacyPayload), new("opts", "{}"), new("timestamp", nowMs)]);
      await db.ListLeftPushAsync(legacyRoot + "wait", "leg-1");
      var csLegacyRoot = prefix + ":cslegacy:";
      await db.HashSetAsync(csLegacyRoot + "leg-1", [new("name", "message"), new("data", legacyPayload), new("opts", "{}"), new("timestamp", nowMs)]);
      await db.ListLeftPushAsync(csLegacyRoot + "wait", "leg-1");

      var expected = JsonNode.Parse(await Published.Run("redis-queue.mjs", JsonSerializer.Serialize(new
      {
        mode = "extended",
        prefix,
        defaultQueue,
        legacyQueue = "legacy",
        permFailQueue = "nodefail"
      })))!;

      // Verify Node decoded our default-prefix job and sent one back under default "molecule:queue:" prefix.
      Assert.Equal("from-cs-default", expected["defaultFromCs"]!["id"]!.ToString());
      Assert.Equal("bullmq", expected["defaultFromCs"]!["body"]!["hi"]!.ToString());
      Assert.Equal("v", expected["defaultFromCs"]!["attributes"]!["k"]!.ToString());
      var backFromNode = await dq.ReceiveAsync(new() { ["maxMessages"] = 1 });
      var nodeJob = Assert.Single(backFromNode)!.AsObject();
      Assert.Equal("from-node-default", nodeJob["id"]!.ToString());
      Assert.Equal("bullmq", nodeJob["body"]!["src"]!.ToString());
      Assert.Equal(1, nodeJob["attributes"]!["v"]!.GetValue<int>());
      await dq.AckAsync(nodeJob);

      // Verify C# legacy non-envelope decoding matches Node BullMQ.
      var csLegacy = await provider.Queue("cslegacy").ReceiveAsync(new() { ["maxMessages"] = 1 });
      var leg = Assert.Single(csLegacy)!.AsObject();
      var actualLegacy = JsonSerializer.SerializeToNode(new
      {
        id = leg["id"]!.ToString(),
        body = leg["body"],
        hasAttributes = leg.ContainsKey("attributes")
      });
      Assert.True(JsonNode.DeepEquals(expected["legacyDecoded"], actualLegacy), $"expected {expected["legacyDecoded"]}, got {actualLegacy}");
      await provider.Queue("cslegacy").AckAsync(leg);

      // Verify Node's permanent-failure job landed in BullMQ's failed ZSET, and verify C# matches!
      Assert.Equal(3, expected["permFailAttempts"]!.GetValue<int>());
      Assert.NotNull(await db.SortedSetScoreAsync(prefix + ":nodefail:failed", "doom"));

      var csFailQ = provider.Queue("csfail");
      await csFailQ.SendAsync(new() { ["id"] = "doom", ["body"] = "boom" });
      var csAttempts = 0;
      var failDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var unsubFail = csFailQ.Subscribe(_ =>
      {
        if (Interlocked.Increment(ref csAttempts) == 3) failDone.TrySetResult();
        throw new InvalidOperationException("always-fails");
      });
      try
      {
        await failDone.Task.WaitAsync(TimeSpan.FromSeconds(15));
        for (int i = 0; i < 60 && await csFailQ.SizeAsync() > 0; i++) await Task.Delay(50);
        Assert.Equal(0, await csFailQ.SizeAsync());
        Assert.NotNull(await db.SortedSetScoreAsync(prefix + ":csfail:failed", "doom"));
      }
      finally { unsubFail(); }

      // Subscribe auto-ack, maxMessages > 1 concurrency, and unsubscribe stops processing.
      var autoQ = provider.Queue("auto");
      var processed = new ConcurrentBag<string>();
      var inFlight = 0;
      var maxConcurrent = 0;
      var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var allTwo = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var unsubAuto = autoQ.Subscribe(async delivery =>
      {
        var current = Interlocked.Increment(ref inFlight);
        int prev;
        do { prev = maxConcurrent; } while (current > prev && Interlocked.CompareExchange(ref maxConcurrent, current, prev) != prev);
        if (current >= 2) gate.TrySetResult();
        await gate.Task.WaitAsync(TimeSpan.FromSeconds(5));
        processed.Add(delivery["id"]!.ToString());
        Interlocked.Decrement(ref inFlight);
        if (processed.Count >= 2) allTwo.TrySetResult();
      }, new() { ["maxMessages"] = 2 });
      try
      {
        await autoQ.SendBatchAsync([new() { ["id"] = "c1", ["body"] = 1 }, new() { ["id"] = "c2", ["body"] = 2 }]);
        await allTwo.Task.WaitAsync(TimeSpan.FromSeconds(10));
        for (int i = 0; i < 40 && await autoQ.SizeAsync() > 0; i++) await Task.Delay(30);
        Assert.Equal(2, maxConcurrent);
        Assert.Equal(0, await autoQ.SizeAsync());
        Assert.NotNull(await db.SortedSetScoreAsync(prefix + ":auto:completed", "c1"));
        Assert.NotNull(await db.SortedSetScoreAsync(prefix + ":auto:completed", "c2"));
      }
      finally { unsubAuto(); }
      await Task.Delay(120);
      await autoQ.SendAsync(new() { ["id"] = "after-unsub", ["body"] = 3 });
      await Task.Delay(150);
      Assert.Equal(1, await autoQ.SizeAsync());

      // Actionable unreachable-Redis error matches published npm.
      var closedPort = ReserveClosedPort();
      var nodeErr = JsonNode.Parse(await Published.Run("redis-queue.mjs", JsonSerializer.Serialize(new { mode = "unreachable", closedPort })))!["message"]!.ToString();
      var downCfg = new ConfigurationOptions { AbortOnConnectFail = false, ConnectTimeout = 200, AsyncTimeout = 200, SyncTimeout = 200 };
      downCfg.EndPoints.Add("127.0.0.1", closedPort);
      using var downMux = await ConnectionMultiplexer.ConnectAsync(downCfg);
      await using var downProvider = new RedisQueue(downMux, prefix);
      var csErr = await Assert.ThrowsAsync<InvalidOperationException>(() => downProvider.Queue("down").SendAsync(new() { ["body"] = 1 }));
      Assert.Equal(nodeErr, csErr.Message);
    }
    finally
    {
      await defaultProvider.DeleteQueueAsync(defaultQueue);
      foreach (var q in new[] { "validation", "legacy", "cslegacy", "nodefail", "csfail", "auto" })
        await provider.DeleteQueueAsync(q);
    }
  }
}
