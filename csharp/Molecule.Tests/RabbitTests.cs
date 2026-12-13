using Molecule.Api;
using Molecule.Core;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using RabbitMQ.Client;

namespace Molecule.Tests;

public class RabbitTests
{
  private static JsonArray Normalize(JsonArray messages)
  {
    var copy = messages.DeepClone().AsArray();
    foreach (var item in copy)
    {
      Assert.True(ulong.TryParse(item!["receiptHandle"]!.ToString(), out _));
      item.AsObject().Remove("receiptHandle");
    }
    return copy;
  }

  private static ConnectionFactory Factory() =>
    new() { Uri = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_RABBITMQ") ?? "amqp://127.0.0.1:5672") };

  private static async Task PublishRawAsync(string queueName, string id, byte[] payload, long unixSeconds)
  {
    await using var conn = await Factory().CreateConnectionAsync();
    await using var ch = await conn.CreateChannelAsync();
    await ch.QueueDeclareAsync(queueName, true, false, false);
    var props = new BasicProperties { Persistent = true, MessageId = id, Timestamp = new AmqpTimestamp(unixSeconds) };
    await ch.BasicPublishAsync("", queueName, false, props, payload);
  }

  [Fact]
  public async Task PublishedBidirectionalDeliveries()
  {
    var name = "cs-test-" + Guid.NewGuid().ToString("N");
    await using var provider = new RabbitQueue(Factory());
    var queue = await provider.CreateQueueAsync(name);
    try
    {
      var input = JsonNode.Parse("""[{"id":"a","body":{"hello":"翻訳"},"attributes":{"count":7,"key":"value","enabled":true}},{"id":"b","body":[true,1,"two"],"attributes":{}}]""")!.AsArray();
      var ids = await queue.SendBatchAsync(input.Select(m => m!.AsObject()));
      Assert.Equal(new[] { "a", "b" }, ids);
      Assert.Equal(2, await queue.SizeAsync());
      var expected = JsonNode.Parse(await Published.Run("rabbit.mjs", name))!;
      foreach (var item in input) item!["receiveCount"] = 1;
      Assert.True(JsonNode.DeepEquals(input, expected["initial"]), expected.ToString());
      var received = await queue.ReceiveAsync();
      Assert.Equal(2, received.Count);
      var initial = Normalize(received);
      Assert.Equal(0, await queue.SizeAsync());
      await queue.NackAsync(received[0]!.AsObject());
      await queue.AckAsync(received[0]!.AsObject());
      await queue.AckAsync(received[1]!.AsObject());
      var redelivered = await queue.ReceiveAsync(new() { ["maxMessages"] = 1 });
      Assert.Single(redelivered);
      await queue.AckAsync(redelivered[0]!.AsObject());
      var replay = Normalize(redelivered);
      var actual = JsonSerializer.SerializeToNode(new { initial, ids, replay });
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
      await queue.SendAsync(new() { ["body"] = 1 });
      await queue.PurgeAsync();
      Assert.Empty(await queue.ReceiveAsync());
    }
    finally { await provider.DeleteQueueAsync(name); }
  }

  [Fact]
  public async Task BatchCompletionConfirmsBrokerAcceptance()
  {
    var name = "cs-test-" + Guid.NewGuid().ToString("N");
    await using var producer = new RabbitQueue(Factory());
    await using var observer = new RabbitQueue(Factory());
    var queue = await producer.CreateQueueAsync(name);
    var monitor = await observer.CreateQueueAsync(name);
    try
    {
      for (int batch = 0; batch < 32; batch++)
      {
        var sent = await queue.SendBatchAsync([new JsonObject { ["body"] = batch * 2 }, new JsonObject { ["body"] = batch * 2 + 1 }]);
        Assert.Equal(2, sent.Length);
        Assert.Equal(2 * (batch + 1), await monitor.SizeAsync());
      }
    }
    finally { await producer.DeleteQueueAsync(name); }
  }

  [Fact]
  public async Task PublishedSubscribeDelayDlqAndLifecycleContracts()
  {
    // Backoff schedule matches TS: 1s -> 2s -> 4s -> 8s -> 16s -> 30s -> 30s
    Assert.Equal(
      new[] { 1000, 2000, 4000, 8000, 16000, 30000, 30000 },
      Enumerable.Range(0, 7).Select(i => RabbitQueue.ComputeReconnectDelayMs(i)).ToArray());

    var stem = "cs-test-" + Guid.NewGuid().ToString("N");
    var nodeWork = stem + "-work";
    var nodeDlq = stem + "-dlq";
    var nodeRaw = stem + "-raw";
    var nodeDelay = stem + "-delay";

    var csStem = "cs-test-" + Guid.NewGuid().ToString("N");
    var csWork = csStem + "-work";
    var csDlq = csStem + "-dlq";
    var csRaw = csStem + "-raw";
    var csDelay = csStem + "-delay";
    var csDrop = csStem + "-drop";
    var csRecover = csStem + "-recover";
    var csConflict = csStem + "-conflict";

    await using var provider = new RabbitQueue(Factory(), prefetch: 2, reconnectInitialDelayMs: 50, reconnectMaxDelayMs: 200);
    await using var cleaner = new RabbitQueue(Factory());
    try
    {
      // Lifecycle registration: non-critical "queue" readiness check & order-10 shutdown hook.
      var lifecycle = new ProcessLifecycle(new Bonds([]));
      var dedicated = new RabbitQueue(Factory());
      var created = false;
      RabbitQueue.RegisterLifecycle(lifecycle, () => { created = true; return dedicated; }, () => created);
      lifecycle.SetProvider(new LifecycleProvider(TimeProvider.System));
      var ready = Assert.Single((await lifecycle.IsReady()).Checks);
      Assert.Equal("queue", ready.Name);
      Assert.True(ready.Ok);
      Assert.False(ready.Critical);
      var shutdown = Assert.Single((await lifecycle.RunShutdownHooks()).Hooks);
      Assert.Equal("queue", shutdown.Name);
      Assert.True(shutdown.Ok);
      await Assert.ThrowsAsync<ObjectDisposedException>(() => dedicated.PingAsync());
      await dedicated.DisposeAsync();

      await provider.PingAsync();

      // Publish raw non-JSON message with POSIX timestamp for BOTH Node and C#.
      const long stamp = 1700000000;
      await PublishRawAsync(nodeRaw, "raw-1", Encoding.UTF8.GetBytes("plain-not-json"), stamp);
      await PublishRawAsync(csRaw, "raw-1", Encoding.UTF8.GetBytes("plain-not-json"), stamp);

      var expected = JsonNode.Parse(await Published.Run("rabbit.mjs", JsonSerializer.Serialize(new
      {
        workQueue = nodeWork,
        dlqQueue = nodeDlq,
        rawQueue = nodeRaw,
        delayQueue = nodeDelay
      })))!;

      // Raw non-JSON fallback + ISO sentTimestamp parity.
      var rawBatch = await provider.Queue(csRaw).ReceiveAsync(new() { ["maxMessages"] = 1 });
      var rawMsg = Assert.Single(rawBatch)!.AsObject();
      await provider.Queue(csRaw).AckAsync(rawMsg);
      var actualRaw = JsonSerializer.SerializeToNode(new
      {
        id = rawMsg["id"]!.ToString(),
        body = rawMsg["body"]!.ToString(),
        sentTimestamp = rawMsg["sentTimestamp"]?.ToString(),
        receiveCount = rawMsg["receiveCount"]!.GetValue<int>()
      });
      Assert.True(JsonNode.DeepEquals(expected["rawSummary"], actualRaw), $"expected {expected["rawSummary"]}, got {actualRaw}");

      // CreateQueue options (MessageRetentionSeconds, MaxMessageSize, DeadLetterQueue) + ListQueues.
      await provider.CreateQueueAsync(csDlq);
      var work = await provider.CreateQueueAsync(csWork, new QueueCreateOptions(
        MessageRetentionSeconds: 60,
        MaxMessageSize: 1048576,
        DeadLetterQueue: new DeadLetterQueue(csDlq, 2)));
      Assert.Contains(csDlq, provider.ListQueues());
      Assert.Contains(csWork, provider.ListQueues());

      // SubscribeAsync: auto-ack, settle-once, requeue-once on throw, DLQ on 2nd fail + x-death receiveCount.
      var events = new JsonArray();
      var poisonSeen = 0;
      var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var unsub = await work.SubscribeAsync(async msg =>
      {
        var id = msg["id"]!.ToString();
        events.Add(new JsonObject { ["id"] = id, ["body"] = msg["body"]?.DeepClone() });
        if (id == "auto") return;
        if (id == "settle-once")
        {
          await work.AckAsync(msg);
          await work.NackAsync(msg);
          await work.AckAsync(msg);
          return;
        }
        if (id == "poison")
        {
          if (Interlocked.Increment(ref poisonSeen) == 2) done.TrySetResult();
          throw new InvalidOperationException("poison");
        }
      }, new() { ["maxMessages"] = 1 });

      await work.SendAsync(new() { ["id"] = "auto", ["body"] = new JsonObject { ["ok"] = true } });
      await work.SendAsync(new() { ["id"] = "settle-once", ["body"] = "manual" });
      await work.SendAsync(new() { ["id"] = "poison", ["body"] = "bad" });
      await done.Task.WaitAsync(TimeSpan.FromSeconds(10));
      await Task.Delay(150);
      await unsub();

      // After unsubscribe, newly published message stays queued.
      await work.SendAsync(new() { ["id"] = "after-unsub", ["body"] = "waiting" });
      await Task.Delay(150);
      Assert.Equal(1, await work.SizeAsync());
      var leftover = await work.ReceiveAsync(new() { ["maxMessages"] = 1 });
      var leftoverMsg = Assert.Single(leftover)!.AsObject();
      await work.AckAsync(leftoverMsg);
      Assert.Equal(expected["leftoverId"]!.ToString(), leftoverMsg["id"]!.ToString());
      Assert.True(JsonNode.DeepEquals(expected["events"], events), $"expected {expected["events"]}, got {events}");

      // DLQ received dead-lettered message with x-death receiveCount matching published npm.
      var dlq = provider.Queue(csDlq);
      JsonArray dead = [];
      for (int i = 0; i < 40 && dead.Count == 0; i++)
      {
        dead = await dlq.ReceiveAsync(new() { ["maxMessages"] = 1 });
        if (dead.Count == 0) await Task.Delay(50);
      }
      var deadMsg = Assert.Single(dead)!.AsObject();
      await dlq.AckAsync(deadMsg);
      var actualDlq = JsonSerializer.SerializeToNode(new
      {
        id = deadMsg["id"]!.ToString(),
        body = deadMsg["body"]!.ToString(),
        receiveCount = deadMsg["receiveCount"]!.GetValue<int>()
      });
      Assert.True(JsonNode.DeepEquals(expected["dlqSummary"], actualDlq), $"expected {expected["dlqSummary"]}, got {actualDlq}");

      // Drop on 2nd failure when no DLQ is configured (must not hot-loop).
      var dropQ = await provider.CreateQueueAsync(csDrop);
      var dropAttempts = 0;
      var dropDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var unsubDrop = await dropQ.SubscribeAsync(_ =>
      {
        if (Interlocked.Increment(ref dropAttempts) == 2) dropDone.TrySetResult();
        throw new InvalidOperationException("drop-me");
      }, new() { ["maxMessages"] = 1 });
      await dropQ.SendAsync(new() { ["id"] = "drop-1", ["body"] = 1 });
      await dropDone.Task.WaitAsync(TimeSpan.FromSeconds(5));
      await Task.Delay(200);
      await unsubDrop();
      Assert.Equal(2, dropAttempts);
      Assert.Equal(0, await dropQ.SizeAsync());

      // Delayed delivery (delaySeconds).
      var delayQ = await provider.CreateQueueAsync(csDelay);
      await delayQ.SendAsync(new() { ["id"] = "late", ["body"] = "arrived", ["delaySeconds"] = 0.3 });
      Assert.Empty(await delayQ.ReceiveAsync(new() { ["maxMessages"] = 1 }));
      JsonArray arrived = [];
      for (int i = 0; i < 40 && arrived.Count == 0; i++)
      {
        await Task.Delay(50);
        arrived = await delayQ.ReceiveAsync(new() { ["maxMessages"] = 1 });
      }
      var arrivedMsg = Assert.Single(arrived)!.AsObject();
      await delayQ.AckAsync(arrivedMsg);
      var actualDelay = JsonSerializer.SerializeToNode(new { id = arrivedMsg["id"]!.ToString(), body = arrivedMsg["body"]!.ToString() });
      Assert.True(JsonNode.DeepEquals(expected["delaySummary"], actualDelay));

      // Auto-reconnect + subscriber re-attachment after a channel-killing 406 broker error.
      var recoverQ = await provider.CreateQueueAsync(csRecover);
      var recoveredReceived = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
      var unsubRecover = await recoverQ.SubscribeAsync(msg =>
      {
        recoveredReceived.TrySetResult(msg["body"]!.ToString());
        return Task.CompletedTask;
      });
      await cleaner.CreateQueueAsync(csConflict, new QueueCreateOptions(MessageRetentionSeconds: 120));
      await Assert.ThrowsAnyAsync<Exception>(() => provider.Queue(csConflict).SizeAsync());
      for (int i = 0; i < 40 && !provider.IsConnected; i++) await Task.Delay(50);
      Assert.True(provider.IsConnected);
      await cleaner.Queue(csRecover).SendAsync(new() { ["body"] = "after-reconnect" });
      Assert.Equal("after-reconnect", await recoveredReceived.Task.WaitAsync(TimeSpan.FromSeconds(5)));
      await unsubRecover();
    }
    finally
    {
      foreach (var q in new[] { nodeWork, nodeDlq, nodeRaw, nodeDelay, nodeDelay + ".delay.300", csWork, csDlq, csRaw, csDelay, csDelay + ".delay.300", csDrop, csRecover, csConflict })
      {
        try
        {
          await using var conn = await Factory().CreateConnectionAsync();
          await using var ch = await conn.CreateChannelAsync();
          await ch.QueueDeleteAsync(q, false, false);
        }
        catch { /* Ignore missing queues during cleanup. */ }
      }
    }
  }
}
