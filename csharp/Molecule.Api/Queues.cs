using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;

namespace Molecule.Api;

public sealed class RabbitQueue(ConnectionFactory factory) : IMessageQueue, IAsyncDisposable
{
  private readonly Dictionary<string, RabbitChannel> queues = [];
  private readonly SemaphoreSlim mutex = new(1, 1);
  private IConnection? connection;
  private IChannel? channel;
  private bool disposed;
  internal async Task<T> Run<T>(Func<IChannel, Task<T>> action, CancellationToken cancel = default)
  {
    await mutex.WaitAsync(cancel);
    try
    {
      ObjectDisposedException.ThrowIf(disposed, this);
      connection ??= await factory.CreateConnectionAsync(cancel);
      if (channel?.IsOpen != true)
      {
        if (channel != null) await channel.DisposeAsync();
        channel = await connection.CreateChannelAsync(new CreateChannelOptions(publisherConfirmationsEnabled: true, publisherConfirmationTrackingEnabled: false), cancel);
      }
      return await action(channel);
    }
    finally { mutex.Release(); }
  }
  public RabbitChannel Queue(string name)
  {
    lock (queues)
    {
      if (!queues.TryGetValue(name, out var q)) queues.Add(name, q = new(this, name));
      return q;
    }
  }
  IQueue IQueueProvider.Queue(string name) => Queue(name);
  public string[] ListQueues() { lock (queues) return queues.Keys.ToArray(); }
  async Task<IManagedQueue> IMessageQueue.CreateQueueAsync(string name, QueueCreateOptions? options) => await CreateQueueAsync(name, options);
  public async Task<RabbitChannel> CreateQueueAsync(string name, QueueCreateOptions? options = null)
  {
    var q = Queue(name);
    await Run(async channel =>
    {
      var args = new Dictionary<string, object?>();
      if (options?.MessageRetentionSeconds is > 0) args["x-message-ttl"] = (long)(options.MessageRetentionSeconds * 1000);
      if (options?.MaxMessageSize is > 0) args["x-max-length-bytes"] = options.MaxMessageSize.Value;
      if (options?.DeadLetterQueue is { } dead)
      {
        args["x-dead-letter-exchange"] = "";
        args["x-dead-letter-routing-key"] = dead.Name;
      }
      var result = await channel.QueueDeclareAsync(name, true, false, false, args);
      q.Arguments = args;
      return result;
    });
    return q;
  }
  public async Task DeleteQueueAsync(string name)
  {
    var q = Queue(name);
    await Run(async channel =>
    {
      await q.Declare(channel);
      return await channel.QueueDeleteAsync(name, false, false);
    });
    lock (queues) queues.Remove(name);
  }
  public Task PingAsync() => Run(channel => channel.QueueDeclareAsync("molecule:readiness-probe", false, false, true));
  public async Task SendAsync<T>(string queue, T message, CancellationToken cancel = default) =>
    await Queue(queue).Publish(new() { ["body"] = JsonSerializer.SerializeToNode(message) }, cancel);
  public async Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default)
  {
    var q = Queue(queue);
    var batch = await q.Read(1, cancel);
    if (batch.Count == 0) return default;
    var delivery = batch[0]!.AsObject();
    T? value;
    try { value = delivery["body"] is { } body ? body.Deserialize<T>() : default; }
    catch { await q.NackAsync(delivery); throw; }
    await q.AckAsync(delivery);
    return value;
  }
  public async ValueTask DisposeAsync()
  {
    await mutex.WaitAsync();
    if (disposed) { mutex.Release(); return; }
    disposed = true;
    mutex.Release();
    try { if (channel != null) await channel.DisposeAsync(); }
    finally { if (connection != null) await connection.DisposeAsync(); }
  }
}

public sealed class RabbitChannel(RabbitQueue provider, string name) : IManagedQueue
{
  public string Name => name;
  internal Dictionary<string, object?>? Arguments;
  private sealed record Receipt(IChannel Channel, ulong Tag);
  private readonly ConditionalWeakTable<JsonObject, Receipt> deliveries = new();
  internal Task<QueueDeclareOk> Declare(IChannel ch) => ch.QueueDeclareAsync(name, true, false, false, Arguments);
  public Task<int> SizeAsync() => provider.Run(async ch => checked((int)(await Declare(ch)).MessageCount));
  public Task PurgeAsync() => provider.Run(async ch => { await Declare(ch); return await ch.QueuePurgeAsync(name); });
  private static object? Header(JsonNode? n) => n?.GetValueKind() switch
  {
    JsonValueKind.True => true,
    JsonValueKind.False => false,
    JsonValueKind.String => n.ToString(),
    JsonValueKind.Number => n.Deserialize<double>(),
    _ => null
  };
  public Task<string> SendAsync(JsonObject message) => Publish(message, default);
  internal Task<string> Publish(JsonObject message, CancellationToken cancel) => provider.Run(async ch =>
  {
    var id = message["id"]?.ToString() ?? Guid.NewGuid().ToString();
    var props = new BasicProperties { Persistent = true, MessageId = id, Headers = message["attributes"]?.AsObject().ToDictionary(p => p.Key, p => Header(p.Value)) };
    var bytes = JsonSerializer.SerializeToUtf8Bytes(message["body"]);
    await Declare(ch);
    var target = name;
    if (message["delaySeconds"]?.Deserialize<double>() is > 0 and var seconds)
    {
      var ms = checked((long)Math.Floor(seconds * 1000 + 0.5));
      target += $".delay.{ms}";
      await ch.QueueDeclareAsync(target, true, false, false, new Dictionary<string, object?>
      {
        ["x-message-ttl"] = ms,
        ["x-dead-letter-exchange"] = "",
        ["x-dead-letter-routing-key"] = name
      });
    }
    // RabbitQueue.Run serializes writers. Automatic confirm tracking adds a
    // transport header that leaks into the public message attributes.
    var tag = await ch.GetNextPublishSequenceNumberAsync(cancel);
    var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    Task Confirm(object sender, BasicAckEventArgs ack)
    {
      if (ack.DeliveryTag == tag || ack.Multiple && ack.DeliveryTag >= tag) completion.TrySetResult();
      return Task.CompletedTask;
    }
    Task Reject(object sender, BasicNackEventArgs nack)
    {
      if (nack.DeliveryTag == tag || nack.Multiple && nack.DeliveryTag >= tag) completion.TrySetException(new IOException("RabbitMQ rejected the publish."));
      return Task.CompletedTask;
    }
    Task Returned(object sender, BasicReturnEventArgs args)
    {
      if (args.BasicProperties.MessageId == id) completion.TrySetException(new IOException("RabbitMQ returned an unroutable message."));
      return Task.CompletedTask;
    }
    Task Closed(object sender, ShutdownEventArgs args)
    {
      completion.TrySetException(new IOException("RabbitMQ closed the channel before confirming the publish."));
      return Task.CompletedTask;
    }
    ch.BasicAcksAsync += Confirm;
    ch.BasicNacksAsync += Reject;
    ch.BasicReturnAsync += Returned;
    ch.ChannelShutdownAsync += Closed;
    try
    {
      await ch.BasicPublishAsync("", target, true, props, bytes, cancel);
      await completion.Task.WaitAsync(TimeSpan.FromSeconds(30), cancel);
    }
    finally
    {
      ch.BasicAcksAsync -= Confirm;
      ch.BasicNacksAsync -= Reject;
      ch.BasicReturnAsync -= Returned;
      ch.ChannelShutdownAsync -= Closed;
    }
    return id;
  }, cancel);
  public async Task<string[]> SendBatchAsync(IEnumerable<JsonObject> batch)
  {
    List<string> ids = [];
    foreach (var item in batch) ids.Add(await SendAsync(item));
    return ids.ToArray();
  }
  private static JsonNode? Decode(object? value) => value switch
  {
    byte[] bytes => JsonValue.Create(Encoding.UTF8.GetString(bytes)),
    AmqpTimestamp stamp => JsonValue.Create(stamp.UnixTime),
    IDictionary<string, object?> map => new JsonObject(map.Select(p => KeyValuePair.Create(p.Key, Decode(p.Value)))),
    IList<object?> list => new JsonArray(list.Select(Decode).ToArray()),
    _ => JsonSerializer.SerializeToNode(value)
  };
  private JsonObject Wrap(IChannel ch, ulong tag, IReadOnlyBasicProperties props, ReadOnlyMemory<byte> bytes)
  {
    JsonNode? body;
    try { body = JsonNode.Parse(bytes.Span); } catch (JsonException) { body = JsonValue.Create(Encoding.UTF8.GetString(bytes.Span)); }
    var headers = Decode(props.Headers) ?? new JsonObject();
    var count = headers["x-death"] is JsonArray { Count: > 0 } deaths ? deaths[0]?["count"]?.DeepClone() : null;
    var item = new JsonObject { ["body"] = body, ["id"] = props.MessageId ?? tag.ToString(), ["receiptHandle"] = tag.ToString(), ["attributes"] = headers, ["receiveCount"] = count ?? 1 };
    if (props.Timestamp.UnixTime != 0) item["sentTimestamp"] = DateTimeOffset.FromUnixTimeSeconds(props.Timestamp.UnixTime).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    deliveries.Add(item, new(ch, tag));
    return item;
  }
  public Task<JsonArray> ReceiveAsync(JsonObject? options = null) => Read(options?["maxMessages"]?.GetValue<int>() ?? 10, default);
  internal Task<JsonArray> Read(int max, CancellationToken cancel) => provider.Run(async ch =>
  {
    await Declare(ch);
    var batch = new JsonArray();
    while (batch.Count < max && await ch.BasicGetAsync(name, false, cancel) is { } msg)
      batch.Add(Wrap(ch, msg.DeliveryTag, msg.BasicProperties, msg.Body));
    return batch;
  }, cancel);
  public Task AckAsync(JsonObject delivery) => Settle(delivery, true, false);
  public Task NackAsync(JsonObject delivery) => Settle(delivery, false, true);
  private Task Settle(JsonObject delivery, bool ack, bool requeue) => provider.Run(async ch =>
  {
    if (deliveries.TryGetValue(delivery, out var receipt) && deliveries.Remove(delivery) && receipt.Channel == ch)
    {
      if (ack) await ch.BasicAckAsync(receipt.Tag, false);
      else await ch.BasicNackAsync(receipt.Tag, false, requeue);
    }
    return true;
  });
  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var registration = provider.Run(async ch =>
    {
      await Declare(ch);
      if (options?["maxMessages"]?.GetValue<int>() is > 0 and var max) await ch.BasicQosAsync(0, checked((ushort)max), false);
      var consumer = new AsyncEventingBasicConsumer(ch);
      consumer.ReceivedAsync += async (_, msg) =>
      {
        var item = Wrap(ch, msg.DeliveryTag, msg.BasicProperties, msg.Body);
        try { await handler(item); }
        catch (Exception) { await Settle(item, false, !msg.Redelivered); return; }
        await AckAsync(item);
      };
      return await ch.BasicConsumeAsync(name, false, consumer);
    });
    async Task Stop()
    {
      var tag = await registration;
      await provider.Run(async ch => { await ch.BasicCancelAsync(tag); return true; });
    }
    return () => { _ = Stop(); };
  }
}
