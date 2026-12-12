using Molecule.Api;
using Molecule.Core;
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
  [Fact]
  public async Task PublishedBidirectionalDeliveries()
  {
    var name = "cs-test-" + Guid.NewGuid().ToString("N");
    var factory = new ConnectionFactory { Uri = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_RABBITMQ") ?? "amqp://127.0.0.1:5672") };
    await using var provider = new RabbitQueue(factory);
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
    var factory = new ConnectionFactory { Uri = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_RABBITMQ") ?? "amqp://127.0.0.1:5672") };
    await using var producer = new RabbitQueue(factory);
    await using var observer = new RabbitQueue(factory);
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
}
