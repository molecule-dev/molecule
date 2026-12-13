using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class MemoryQueueTests
{
  private static JsonArray Show(JsonArray batch)
  {
    var output = new JsonArray();
    foreach (var item in batch)
    {
      var message = item!;
      Assert.True(Guid.TryParseExact(message["receiptHandle"]!.ToString(), "D", out _));
      Assert.True(DateTimeOffset.TryParse(message["sentTimestamp"]!.ToString(), out _));
      output.Add(new JsonArray(message["id"]?.DeepClone(), message["body"]?.DeepClone(), message["attributes"]?.DeepClone(), message["receiveCount"]?.DeepClone()));
    }
    return output;
  }
  [Fact]
  public async Task PublishedLeasesAndRedelivery()
  {
    var expected = JsonNode.Parse(await Published.Run("memory-queue.mjs"));
    using var service = new MemoryQueue(new(HandlerFailureRedeliveryDelaySeconds: 0));
    var queue = service.CreateQueue("tasks", new(Fifo: true, DeadLetterQueue: new("dead", 2)));
    List<object> trace = [ReferenceEquals(queue, ((IQueueProvider)service).Queue("tasks")), queue.Name];
    var input = JsonNode.Parse("""{"id":"a","body":{"value":1},"attributes":{"tag":"t"},"groupId":"one","deduplicationId":"x"}""")!.AsObject();
    var duplicate = input.DeepClone().AsObject(); duplicate["id"] = "ignored";
    trace.Add(await queue.SendBatchAsync([input, duplicate, new() { ["id"] = "b", ["body"] = "two", ["groupId"] = "one" }, new() { ["id"] = "c", ["body"] = 3, ["groupId"] = "other" }]));
    input["body"]!["value"] = 0;
    trace.Add(queue.Size);
    var batch = await queue.ReceiveAsync();
    trace.Add(Show(batch));
    batch[0]!["body"]!["value"] = 99;
    queue.Nack(batch[0]!.AsObject());
    queue.Ack(batch[1]!.AsObject());
    var again = await queue.ReceiveAsync();
    trace.Add(Show(again));
    trace.Add(again[0]!["receiptHandle"]!.ToString() != batch[0]!["receiptHandle"]!.ToString());
    queue.Ack(batch[0]!.AsObject());
    trace.Add(queue.Size);
    trace.Add(Show(await queue.ReceiveAsync()));
    queue.Nack(again[0]!.AsObject());
    trace.Add(Show(await queue.ReceiveAsync()));
    trace.Add(service.ListQueues());
    trace.Add(Show(await service.Queue("dead").ReceiveAsync()));
    trace.Add(Show(await queue.ReceiveAsync(new() { ["visibilityTimeout"] = 0 })));
    var replay = await queue.ReceiveAsync();
    trace.Add(Show(replay));
    queue.Ack(replay[0]!.AsObject());
    var wait = queue.ReceiveAsync(new() { ["waitTimeSeconds"] = 2 });
    await queue.SendAsync(new() { ["id"] = "later", ["body"] = false });
    trace.Add(Show(await wait));
    queue.Purge();
    var expired = service.CreateQueue("expired", new(MessageRetentionSeconds: 0));
    await expired.SendAsync(new() { ["id"] = "skip", ["body"] = true });
    trace.Add(Show(await expired.ReceiveAsync()));
    trace.Add(expired.Size);
    List<int> retries = [];
    var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var stop = queue.Subscribe(message =>
    {
      retries.Add(message["receiveCount"]!.GetValue<int>());
      if (retries.Count == 1) throw new Exception("retry");
      done.TrySetResult(); return Task.CompletedTask;
    });
    await queue.SendAsync(new() { ["id"] = "subscription", ["body"] = 1 });
    await done.Task.WaitAsync(TimeSpan.FromSeconds(3));
    for (int i = 0; i < 100 && queue.Size != 0; i++) await Task.Delay(5);
    stop();
    trace.Add(retries);
    trace.Add(queue.Size);
    var pending = queue.ReceiveAsync(new() { ["waitTimeSeconds"] = 5 });
    service.DeleteQueue("tasks");
    trace.Add(await pending.WaitAsync(TimeSpan.FromSeconds(1)));
    trace.Add(await queue.ReceiveAsync());
    trace.Add(service.ListQueues());
    trace.Add((await Assert.ThrowsAsync<InvalidOperationException>(() => queue.SendAsync(new() { ["body"] = 1 }))).Message);
    service.Dispose();
    trace.Add(service.ListQueues());
    var actual = JsonSerializer.SerializeToNode(trace);
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }
}
