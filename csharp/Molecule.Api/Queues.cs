using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using RabbitMQ.Client;
using RabbitMQ.Client.Events;

namespace Molecule.Api;

public sealed class RabbitQueue(
  ConnectionFactory factory,
  ushort? prefetch = null,
  ILogSink? logger = null,
  int reconnectInitialDelayMs = 1000,
  int reconnectMaxDelayMs = 30000) : IMessageQueue, IAsyncDisposable
{
  private readonly Dictionary<string, RabbitChannel> queues = [];
  private readonly SemaphoreSlim mutex = new(1, 1);
  private readonly Lock reconnectGate = new();
  private IConnection? connection;
  private IChannel? channel;
  private bool disposed;
  private int reconnectAttempt;
  private CancellationTokenSource? reconnectCts;
  private Task? reconnectTask;

  public bool IsConnected => connection?.IsOpen == true && channel?.IsOpen == true;

  public static int ComputeReconnectDelayMs(int attempt, int initialMs = 1000, int maxMs = 30000)
  {
    var clamped = Math.Clamp(attempt, 0, 20);
    return (int)Math.Min(maxMs, Math.Min(int.MaxValue, initialMs * (1L << clamped)));
  }

  public static (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(
    ProcessLifecycle lifecycle,
    Func<RabbitQueue> resolve,
    Func<bool>? created = null)
  {
    RabbitQueue? initialized = null;
    var readiness = lifecycle.RegisterReadinessCheck(new("queue", async () =>
    {
      initialized = resolve();
      await initialized.PingAsync();
      return new CheckResult();
    }, 1000, false, "RabbitMQ answers an AMQP round trip"));
    var shutdown = lifecycle.RegisterShutdownHook(new("queue", async _ =>
    {
      var isCreated = created?.Invoke() ?? (initialized != null);
      if (!isCreated) return;
      var target = initialized ?? resolve();
      await target.DisposeAsync();
    }, 10, 10000));
    return (readiness, shutdown);
  }

  public (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(ProcessLifecycle lifecycle) =>
    RegisterLifecycle(lifecycle, () => this, () => true);

  private async Task<(IConnection Connection, IChannel Channel)> DialAsync(CancellationToken cancel)
  {
    var conn = await factory.CreateConnectionAsync(cancel);
    try
    {
      var ch = await conn.CreateChannelAsync(
        new CreateChannelOptions(publisherConfirmationsEnabled: true, publisherConfirmationTrackingEnabled: false),
        cancel);
      if (prefetch is > 0 and var count)
        await ch.BasicQosAsync(0, count, false, cancel);
      return (conn, ch);
    }
    catch
    {
      try { await conn.DisposeAsync(); } catch { /* Best-effort cleanup on failed channel open. */ }
      throw;
    }
  }

  private void AttachConnectionHandler(IConnection conn)
  {
    conn.ConnectionShutdownAsync += (_, args) => OnDown("connection", conn, args);
  }

  private void AttachChannelHandler(IConnection conn, IChannel ch)
  {
    ch.ChannelShutdownAsync += (_, args) => OnDown("channel", conn, args);
  }

  private Task OnDown(string source, IConnection conn, ShutdownEventArgs args)
  {
    bool shouldReconnect;
    lock (reconnectGate) shouldReconnect = !disposed && ReferenceEquals(connection, conn);
    if (!shouldReconnect) return Task.CompletedTask;
    logger?.Write(
      Severity.Error,
      $"RabbitMQ {source} closed unexpectedly — reconnecting (subscriptions pause until reconnected; RABBITMQ_URL/RABBITMQ_HOST may be wrong or the broker may be down)",
      args.ReplyText);
    ScheduleReconnect();
    return Task.CompletedTask;
  }

  private void ScheduleReconnect()
  {
    CancellationToken token;
    lock (reconnectGate)
    {
      if (disposed || (reconnectTask != null && !reconnectTask.IsCompleted)) return;
      reconnectCts?.Dispose();
      reconnectCts = new CancellationTokenSource();
      token = reconnectCts.Token;
      reconnectTask = Task.Run(() => ReconnectLoopAsync(token), token);
    }
  }

  private async Task ReconnectLoopAsync(CancellationToken token)
  {
    while (!token.IsCancellationRequested)
    {
      int delayMs;
      lock (reconnectGate)
      {
        if (disposed) return;
        delayMs = ComputeReconnectDelayMs(reconnectAttempt++, reconnectInitialDelayMs, reconnectMaxDelayMs);
      }
      try { await Task.Delay(delayMs, token); }
      catch (OperationCanceledException) { return; }

      try
      {
        await mutex.WaitAsync(token);
        try
        {
          if (disposed) return;
          if (connection?.IsOpen == true && channel?.IsOpen == true)
          {
            lock (reconnectGate) reconnectAttempt = 0;
            return;
          }
          var oldChannel = channel;
          var oldConnection = connection;
          channel = null;
          connection = null;
          if (oldChannel != null) { try { await oldChannel.DisposeAsync(); } catch { /* Ignore closed channel teardown. */ } }
          if (oldConnection != null) { try { await oldConnection.DisposeAsync(); } catch { /* Ignore closed connection teardown. */ } }
          var (conn, ch) = await DialAsync(token);
          connection = conn;
          channel = ch;
          lock (reconnectGate) reconnectAttempt = 0;
          AttachConnectionHandler(conn);
          AttachChannelHandler(conn, ch);
          logger?.Write(Severity.Debug, "RabbitMQ reconnected");
        }
        finally { mutex.Release(); }

        await ResubscribeAllAsync();
        return;
      }
      catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
      catch (Exception error)
      {
        logger?.Write(Severity.Error, "RabbitMQ reconnect attempt failed — will retry:", error);
      }
    }
  }

  private async Task ResubscribeAllAsync()
  {
    RabbitChannel[] snapshot;
    lock (queues) snapshot = queues.Values.ToArray();
    foreach (var q in snapshot)
    {
      try { await q.ReattachSubscribersAsync(); }
      catch (Exception error)
      {
        logger?.Write(Severity.Error, $"RabbitMQ resubscribe error for queue \"{q.Name}\" after reconnect:", error);
      }
    }
  }

  internal async Task<T> Run<T>(Func<IChannel, Task<T>> action, CancellationToken cancel = default)
  {
    var reattached = false;
    T result;
    await mutex.WaitAsync(cancel);
    try
    {
      ObjectDisposedException.ThrowIf(disposed, this);
      if (connection == null || !connection.IsOpen)
      {
        var hadPrior = connection != null;
        if (channel != null) { try { await channel.DisposeAsync(); } catch { /* Ignore closed channel teardown. */ } channel = null; }
        if (connection != null) { try { await connection.DisposeAsync(); } catch { /* Ignore closed connection teardown. */ } connection = null; }
        var (conn, ch) = await DialAsync(cancel);
        connection = conn;
        channel = ch;
        lock (reconnectGate) reconnectAttempt = 0;
        AttachConnectionHandler(conn);
        AttachChannelHandler(conn, ch);
        reattached = hadPrior;
      }
      else if (channel == null || !channel.IsOpen)
      {
        var hadPrior = channel != null;
        if (channel != null) { try { await channel.DisposeAsync(); } catch { /* Ignore closed channel teardown. */ } channel = null; }
        var ch = await connection.CreateChannelAsync(
          new CreateChannelOptions(publisherConfirmationsEnabled: true, publisherConfirmationTrackingEnabled: false),
          cancel);
        if (prefetch is > 0 and var count)
          await ch.BasicQosAsync(0, count, false, cancel);
        channel = ch;
        AttachChannelHandler(connection, ch);
        reattached = hadPrior;
      }
      result = await action(channel);
    }
    finally { mutex.Release(); }
    if (reattached) await ResubscribeAllAsync();
    return result;
  }

  public RabbitChannel Queue(string name)
  {
    lock (queues)
    {
      if (!queues.TryGetValue(name, out var q)) queues.Add(name, q = new(this, name, logger));
      return q;
    }
  }
  IQueue IQueueProvider.Queue(string name) => Queue(name);
  public string[] ListQueues() { lock (queues) return queues.Keys.ToArray(); }
  async Task<IManagedQueue> IMessageQueue.CreateQueueAsync(string name, QueueCreateOptions? options) => await CreateQueueAsync(name, options);
  public async Task<RabbitChannel> CreateQueueAsync(string name, QueueCreateOptions? options = null)
  {
    var q = Queue(name);
    await Run(async ch =>
    {
      var args = new Dictionary<string, object?>();
      if (options?.MessageRetentionSeconds is > 0) args["x-message-ttl"] = (long)(options.MessageRetentionSeconds * 1000);
      if (options?.MaxMessageSize is > 0) args["x-max-length-bytes"] = options.MaxMessageSize.Value;
      if (options?.DeadLetterQueue is { } dead)
      {
        args["x-dead-letter-exchange"] = "";
        args["x-dead-letter-routing-key"] = dead.Name;
      }
      q.Arguments = args;
      return await ch.QueueDeclareAsync(name, true, false, false, args);
    });
    return q;
  }
  public async Task DeleteQueueAsync(string name)
  {
    var q = Queue(name);
    await Run(async ch =>
    {
      await q.Declare(ch);
      return await ch.QueueDeleteAsync(name, false, false);
    });
    lock (queues) queues.Remove(name);
  }
  public Task PingAsync() => Run(ch => ch.QueueDeclareAsync("molecule:readiness-probe", false, false, true));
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
    Task? pendingReconnect;
    lock (reconnectGate)
    {
      if (disposed) return;
      disposed = true;
      reconnectCts?.Cancel();
      pendingReconnect = reconnectTask;
    }
    if (pendingReconnect != null)
    {
      try { await pendingReconnect; } catch { /* Ignore cancellation during shutdown. */ }
    }
    RabbitChannel[] snapshot;
    lock (queues) { snapshot = queues.Values.ToArray(); queues.Clear(); }
    foreach (var q in snapshot) q.ClearSubscriptions();
    await mutex.WaitAsync();
    try
    {
      try { if (channel != null) await channel.DisposeAsync(); }
      catch { /* Ignore already-closed channel during shutdown. */ }
      finally
      {
        channel = null;
        try { if (connection != null) await connection.DisposeAsync(); }
        catch { /* Ignore already-closed connection during shutdown. */ }
        finally { connection = null; }
      }
    }
    finally
    {
      mutex.Release();
      lock (reconnectGate) { reconnectCts?.Dispose(); reconnectCts = null; }
    }
  }
}

public sealed class RabbitChannel(RabbitQueue provider, string name, ILogSink? logger = null) : IManagedQueue
{
  public string Name => name;
  internal Dictionary<string, object?>? Arguments;
  private sealed record Receipt(IChannel Channel, ulong Tag);
  private sealed record Subscription(string Id, Func<JsonObject, Task> Handler, JsonObject? Options);
  private readonly ConditionalWeakTable<JsonObject, Receipt> deliveries = new();
  private readonly Dictionary<string, Subscription> subscriptions = [];
  private readonly Dictionary<string, (IChannel Channel, string Tag)> consumerTags = [];
  private readonly Lock subGate = new();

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
    var item = new JsonObject { ["body"] = body, ["id"] = props.MessageId ?? tag.ToString(CultureInfo.InvariantCulture), ["receiptHandle"] = tag.ToString(CultureInfo.InvariantCulture), ["attributes"] = headers, ["receiveCount"] = count ?? 1 };
    if (props.Timestamp.UnixTime != 0) item["sentTimestamp"] = DateTimeOffset.FromUnixTimeSeconds(props.Timestamp.UnixTime).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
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
    if (deliveries.TryGetValue(delivery, out var receipt) && deliveries.Remove(delivery) && ReferenceEquals(receipt.Channel, ch) && ch.IsOpen)
    {
      if (ack) await ch.BasicAckAsync(receipt.Tag, false);
      else await ch.BasicNackAsync(receipt.Tag, false, requeue);
    }
    return true;
  });

  private bool IsSubscribed(string id) { lock (subGate) return subscriptions.ContainsKey(id); }

  private Task AttachConsumerAsync(Subscription sub) => provider.Run(async ch =>
  {
    if (!IsSubscribed(sub.Id)) return true;
    await Declare(ch);
    if (sub.Options?["maxMessages"]?.GetValue<int>() is > 0 and var max)
      await ch.BasicQosAsync(0, checked((ushort)max), false);
    if (!IsSubscribed(sub.Id)) return true;
    var consumer = new AsyncEventingBasicConsumer(ch);
    consumer.ReceivedAsync += async (_, msg) =>
    {
      var item = Wrap(ch, msg.DeliveryTag, msg.BasicProperties, msg.Body);
      try { await sub.Handler(item); }
      catch (Exception)
      {
        logger?.Write(Severity.Error, "RabbitMQ message handler error");
        try { await Settle(item, false, !msg.Redelivered); } catch { /* Channel may have closed mid-delivery. */ }
        return;
      }
      try { await AckAsync(item); } catch { /* Channel may have closed mid-delivery. */ }
    };
    var consumerTag = await ch.BasicConsumeAsync(name, false, consumer);
    bool keep;
    lock (subGate)
    {
      keep = subscriptions.ContainsKey(sub.Id);
      if (keep) consumerTags[sub.Id] = (ch, consumerTag);
    }
    if (!keep) await ch.BasicCancelAsync(consumerTag);
    return true;
  });

  private async Task CancelSubscriptionAsync(string id)
  {
    (IChannel Channel, string Tag)? active = null;
    lock (subGate)
    {
      subscriptions.Remove(id);
      if (consumerTags.Remove(id, out var entry)) active = entry;
    }
    if (active is { } target)
    {
      try
      {
        await provider.Run(async ch =>
        {
          if (ReferenceEquals(ch, target.Channel) && ch.IsOpen) await ch.BasicCancelAsync(target.Tag);
          return true;
        });
      }
      catch (Exception error)
      {
        logger?.Write(Severity.Error, "RabbitMQ unsubscribe error:", error);
      }
    }
  }

  internal async Task ReattachSubscribersAsync()
  {
    Subscription[] snapshot;
    lock (subGate)
    {
      consumerTags.Clear();
      snapshot = subscriptions.Values.ToArray();
    }
    foreach (var sub in snapshot)
    {
      try { await AttachConsumerAsync(sub); }
      catch (Exception error)
      {
        logger?.Write(Severity.Error, $"RabbitMQ re-subscribe error for queue \"{name}\":", error);
      }
    }
  }

  internal void ClearSubscriptions()
  {
    lock (subGate)
    {
      subscriptions.Clear();
      consumerTags.Clear();
    }
  }

  public async Task<Func<Task>> SubscribeAsync(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var sub = new Subscription(Guid.NewGuid().ToString("N"), handler, options);
    lock (subGate) subscriptions[sub.Id] = sub;
    try { await AttachConsumerAsync(sub); }
    catch
    {
      lock (subGate) subscriptions.Remove(sub.Id);
      throw;
    }
    return () => CancelSubscriptionAsync(sub.Id);
  }

  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var sub = new Subscription(Guid.NewGuid().ToString("N"), handler, options);
    lock (subGate) subscriptions[sub.Id] = sub;
    var attaching = AttachConsumerAsync(sub).ContinueWith(
      t => { if (t.IsFaulted) logger?.Write(Severity.Error, "RabbitMQ subscribe error:", t.Exception?.GetBaseException()); },
      TaskScheduler.Default);
    return () =>
    {
      lock (subGate) subscriptions.Remove(sub.Id);
      _ = attaching.ContinueWith(_ => CancelSubscriptionAsync(sub.Id), TaskScheduler.Default).Unwrap();
    };
  }
}
