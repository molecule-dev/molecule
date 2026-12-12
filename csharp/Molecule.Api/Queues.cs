using System.Collections.Concurrent;
using System.Text.Json;
using Molecule.Core;
using RabbitMQ.Client;

namespace Molecule.Api;

public sealed class MemoryQueue : IMessageQueue
{
  private readonly ConcurrentDictionary<string, ConcurrentQueue<byte[]>> queues = new();
  public Task SendAsync<T>(string queue, T message, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    queues.GetOrAdd(queue, _ => new()).Enqueue(JsonSerializer.SerializeToUtf8Bytes(message));
    return Task.CompletedTask;
  }
  public Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    return Task.FromResult(queues.TryGetValue(queue, out var items) && items.TryDequeue(out var value) ? JsonSerializer.Deserialize<T>(value) : default);
  }
}

public sealed class RabbitQueue(ConnectionFactory factory) : IMessageQueue
{
  public async Task SendAsync<T>(string queue, T message, CancellationToken cancel = default)
  {
    await using var connection = await factory.CreateConnectionAsync(cancel);
    await using var channel = await connection.CreateChannelAsync(cancellationToken: cancel);
    await channel.QueueDeclareAsync(queue, true, false, false, cancellationToken: cancel);
    await channel.BasicPublishAsync("", queue, true, new BasicProperties { Persistent = true, ContentType = "application/json" }, JsonSerializer.SerializeToUtf8Bytes(message), cancel);
  }
  public async Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default)
  {
    await using var connection = await factory.CreateConnectionAsync(cancel);
    await using var channel = await connection.CreateChannelAsync(cancellationToken: cancel);
    await channel.QueueDeclareAsync(queue, true, false, false, cancellationToken: cancel);
    var delivery = await channel.BasicGetAsync(queue, false, cancel);
    if (delivery is null) return default;
    var value = JsonSerializer.Deserialize<T>(delivery.Body.Span);
    await channel.BasicAckAsync(delivery.DeliveryTag, false, cancel);
    return value;
  }
}
