using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public interface IQueue
{
  string Name { get; }
  Task<string> SendAsync(JsonObject message);
  Task<JsonArray> ReceiveAsync(JsonObject? options = null);
  Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null);
  Task<Func<Task>> SubscribeAsync(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var stop = Subscribe(handler, options);
    return Task.FromResult<Func<Task>>(() => { stop(); return Task.CompletedTask; });
  }
}
public sealed record DeadLetterQueue(string Name, int MaxReceiveCount);
public sealed record QueueCreateOptions(bool Fifo = false, double? VisibilityTimeout = null, double? MessageRetentionSeconds = null, DeadLetterQueue? DeadLetterQueue = null, int? MaxMessageSize = null);

public interface IManagedQueue : IQueue
{
  Task AckAsync(JsonObject delivery);
  Task NackAsync(JsonObject delivery);
  Task<int> SizeAsync();
  Task PurgeAsync();
  Task<string[]> SendBatchAsync(IEnumerable<JsonObject> batch);
}
public interface IQueueProvider
{
  IQueue Queue(string name);
}
public sealed class QueueApi(Bonds registry) : ProviderFacade<IQueueProvider>(registry, "queue", "Queue provider not configured. Call setProvider() first.")
{
  public IQueue Queue(string name) => GetProvider().Queue(name);
  public IManagedQueue ManagedQueue(string name) => Queue(name) as IManagedQueue ?? throw new NotSupportedException("Queue does not support manual acknowledgement.");
  public Task<string> SendAsync(string name, JsonObject message) => Queue(name).SendAsync(message);
  public Task<JsonArray> ReceiveAsync(string name, JsonObject? options = null) => Queue(name).ReceiveAsync(options);
  public Action Subscribe(string name, Func<JsonObject, Task> handler, JsonObject? options = null) => Queue(name).Subscribe(handler, options);
}
