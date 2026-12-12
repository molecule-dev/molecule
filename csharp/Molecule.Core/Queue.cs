using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public interface IQueue
{
  string Name { get; }
  Task<string> SendAsync(JsonObject message);
  Task<JsonArray> ReceiveAsync(JsonObject? options = null);
  Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null);
}
public interface IQueueProvider
{
  IQueue Queue(string name);
}
public sealed class QueueApi(Bonds registry) : ProviderFacade<IQueueProvider>(registry, "queue", "Queue provider not configured. Call setProvider() first.")
{
  public IQueue Queue(string name) => GetProvider().Queue(name);
  public Task<string> SendAsync(string name, JsonObject message) => Queue(name).SendAsync(message);
  public Task<JsonArray> ReceiveAsync(string name, JsonObject? options = null) => Queue(name).ReceiveAsync(options);
  public Action Subscribe(string name, Func<JsonObject, Task> handler, JsonObject? options = null) => Queue(name).Subscribe(handler, options);
}

internal sealed class NamedQueue(IMessageQueue transport, string name) : IQueue
{
  public string Name => name;
  public async Task<string> SendAsync(JsonObject message)
  {
    var copy = message.DeepClone().AsObject();
    var id = copy["id"]?.ToString() ?? Guid.NewGuid().ToString();
    copy["id"] = id;
    await transport.SendAsync(name, copy);
    return id;
  }
  public async Task<JsonArray> ReceiveAsync(JsonObject? options = null)
  {
    var batch = new JsonArray();
    var count = options?["maxMessages"]?.GetValue<int>() ?? 1;
    while (batch.Count < count)
    {
      var message = await transport.ReceiveAsync<JsonObject>(name);
      if (message == null) break;
      batch.Add(message);
    }
    return batch;
  }
  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var stop = new CancellationTokenSource();
    var cancel = stop.Token;
    async Task Listen()
    {
      try
      {
        while (!cancel.IsCancellationRequested)
        {
          var messages = await ReceiveAsync(options);
          if (messages.Count == 0) await Task.Delay(100, cancel);
          foreach (var message in messages) await handler(message!.AsObject());
        }
      }
      catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
    }
    _ = Listen();
    return () => stop.Cancel();
  }
}
