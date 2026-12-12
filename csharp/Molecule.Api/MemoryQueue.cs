using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Api;

public sealed record MemoryQueueOptions(double VisibilityTimeoutSeconds = 30, int MaxReceiveCount = 3, double RedeliveryDelaySeconds = 0, double HandlerFailureRedeliveryDelaySeconds = 1);
public sealed class MemoryQueue(MemoryQueueOptions? options = null, TimeProvider? clock = null) : IMessageQueue, IDisposable
{
  internal readonly object Gate = new();
  internal readonly MemoryQueueOptions Settings = options ?? new();
  internal readonly TimeProvider Time = clock ?? TimeProvider.System;
  private readonly Dictionary<string, MemoryChannel> channels = [];
  public MemoryChannel CreateQueue(string name, QueueCreateOptions? config = null)
  {
    lock (Gate)
    {
      if (!channels.TryGetValue(name, out var channel)) channels.Add(name, channel = new(this, name, config ?? new()));
      return channel;
    }
  }
  public Task<IManagedQueue> CreateQueueAsync(string name, QueueCreateOptions? options = null) => Task.FromResult<IManagedQueue>(CreateQueue(name, options));
  public Task DeleteQueueAsync(string name) { DeleteQueue(name); return Task.CompletedTask; }
  public MemoryChannel Queue(string name) => CreateQueue(name);
  IQueue IQueueProvider.Queue(string name) => Queue(name);
  public string[] ListQueues() { lock (Gate) return channels.Keys.ToArray(); }
  public void DeleteQueue(string name) { lock (Gate) if (channels.Remove(name, out var channel)) channel.Close(); }
  public void Dispose() { lock (Gate) { foreach (var q in channels.Values) q.Close(); channels.Clear(); } }
  public async Task SendAsync<T>(string queue, T message, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    await Queue(queue).SendAsync(new() { ["body"] = JsonSerializer.SerializeToNode(message) });
  }
  public async Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    var next = (await Queue(queue).ReceiveAsync(new() { ["maxMessages"] = 1 })).FirstOrDefault();
    if (next == null) return default;
    var value = next["body"] is { } body ? body.Deserialize<T>() : default;
    Queue(queue).Ack(next.AsObject());
    return value;
  }
}

public sealed class MemoryChannel : IManagedQueue
{
  internal MemoryChannel(MemoryQueue provider, string name, QueueCreateOptions config)
  {
    owner = provider; Name = name; options = config;
  }
  public string Name { get; }
  private readonly MemoryQueue owner;
  private readonly QueueCreateOptions options;
  private sealed class Entry(JsonObject input, string id, long now)
  {
    public readonly string Id = id;
    public readonly JsonNode? Body = input["body"]?.DeepClone();
    public readonly JsonNode? Attributes = input["attributes"]?.DeepClone();
    public readonly string Group = input["groupId"]?.ToString() ?? "";
    public readonly long Sent = now;
    public double Visible = now + Seconds(input, "delaySeconds", 0) * 1000;
    public double Lease;
    public int Count;
    public string Receipt = "";
  }
  private sealed class Consumer(Func<JsonObject, Task> handler, int limit, double visibility)
  {
    public readonly Func<JsonObject, Task> Handler = handler;
    public readonly double Visibility = visibility;
    public readonly int Limit = limit;
    public int Active;
  }
  private sealed record Waiter(int Count, double Visibility, double Until, TaskCompletionSource<JsonArray> Result);
  private readonly List<Entry> items = [];
  private readonly List<Consumer> consumers = [];
  private readonly List<Waiter> waiting = [];
  private readonly Dictionary<string, (string Id, long Until)> dedup = [];
  private ITimer? timer;
  private bool closed;
  private long Now => owner.Time.GetUtcNow().ToUnixTimeMilliseconds();
  private static double Seconds(JsonObject? input, string name, double fallback) => input?[name] is { } n ? n.Deserialize<double>() : fallback;
  private double Visibility(JsonObject? input) => 1000 * Seconds(input, "visibilityTimeout", options.VisibilityTimeout ?? owner.Settings.VisibilityTimeoutSeconds);
  private void Check() { if (closed) throw new InvalidOperationException($"Memory queue \"{Name}\" is closed"); }
  public int Size { get { lock (owner.Gate) return items.Count; } }
  public void Purge() { lock (owner.Gate) { items.Clear(); Schedule(); } }
  internal void Close()
  {
    closed = true;
    timer?.Dispose(); timer = null;
    foreach (var waiter in waiting) waiter.Result.TrySetResult([]);
    waiting.Clear(); consumers.Clear(); items.Clear(); dedup.Clear();
  }

  public Task<string> SendAsync(JsonObject message)
  {
    lock (owner.Gate)
    {
      Check();
      long now = Now;
      var key = options.Fifo ? message["deduplicationId"]?.ToString() : null;
      if (!string.IsNullOrEmpty(key))
      {
        foreach (var expired in dedup.Where(p => p.Value.Until <= now).Select(p => p.Key).ToArray()) dedup.Remove(expired);
        if (dedup.TryGetValue(key, out var existing)) return Task.FromResult(existing.Id);
      }
      var id = message["id"]?.ToString() ?? Guid.NewGuid().ToString();
      items.Add(new(message, id, now));
      if (!string.IsNullOrEmpty(key)) dedup[key] = (id, now + 300000);
      Pump();
      return Task.FromResult(id);
    }
  }
  public async Task<string[]> SendBatchAsync(IEnumerable<JsonObject> batch)
  {
    List<string> ids = [];
    foreach (var message in batch) ids.Add(await SendAsync(message));
    return ids.ToArray();
  }
  private JsonArray Lease(int count, double visibility, long now)
  {
    var batch = new JsonArray();
    HashSet<string> blocked = [];
    if (options.Fifo) foreach (var entry in items) if (entry.Lease > now) blocked.Add(entry.Group);
    foreach (var entry in items.ToArray())
    {
      if (batch.Count >= count) break;
      if (entry.Lease > now) continue;
      if (options.MessageRetentionSeconds is double ttl && entry.Sent + 1000 * ttl <= now) { items.Remove(entry); continue; }
      if (options.Fifo && !blocked.Add(entry.Group)) continue;
      if (entry.Visible > now) continue;
      var dead = options.DeadLetterQueue;
      if (entry.Count >= (dead?.MaxReceiveCount ?? owner.Settings.MaxReceiveCount))
      {
        items.Remove(entry);
        if (dead != null && dead.Name != Name)
          _ = owner.Queue(dead.Name).SendAsync(new() { ["id"] = entry.Id, ["body"] = entry.Body?.DeepClone(), ["attributes"] = entry.Attributes?.DeepClone(), ["groupId"] = entry.Group });
        continue;
      }
      entry.Lease = now + visibility;
      entry.Receipt = Guid.NewGuid().ToString();
      var delivery = new JsonObject
      {
        ["id"] = entry.Id,
        ["body"] = entry.Body?.DeepClone(),
        ["receiptHandle"] = entry.Receipt,
        ["receiveCount"] = ++entry.Count,
        ["sentTimestamp"] = DateTimeOffset.FromUnixTimeMilliseconds(entry.Sent).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'")
      };
      if (entry.Attributes != null) delivery["attributes"] = entry.Attributes.DeepClone();
      batch.Add(delivery);
    }
    return batch;
  }
  public Task<JsonArray> ReceiveAsync(JsonObject? options = null)
  {
    lock (owner.Gate)
    {
      if (closed) return Task.FromResult(new JsonArray());
      var now = Now;
      int count = options?["maxMessages"]?.GetValue<int>() ?? 10;
      var visibility = Visibility(options);
      var batch = Lease(count, visibility, now);
      var wait = Seconds(options, "waitTimeSeconds", 0);
      if (batch.Count > 0 || wait <= 0) { Schedule(); return Task.FromResult(batch); }
      var result = new TaskCompletionSource<JsonArray>(TaskCreationOptions.RunContinuationsAsynchronously);
      waiting.Add(new(count, visibility, now + wait * 1000, result));
      Schedule();
      return result.Task;
    }
  }
  public Task AckAsync(JsonObject delivery) { Ack(delivery); return Task.CompletedTask; }
  public Task NackAsync(JsonObject delivery) { Nack(delivery); return Task.CompletedTask; }
  public Task<int> SizeAsync() => Task.FromResult(Size);
  public Task PurgeAsync() { Purge(); return Task.CompletedTask; }
  public void Ack(JsonObject delivery) => Settle(delivery["receiptHandle"]?.ToString(), null);
  public void Nack(JsonObject delivery) => Settle(delivery["receiptHandle"]?.ToString(), owner.Settings.RedeliveryDelaySeconds);
  private void Settle(string? receipt, double? delay)
  {
    lock (owner.Gate)
    {
      if (string.IsNullOrEmpty(receipt) || items.Find(item => item.Receipt == receipt) is not { } entry) return;
      if (delay == null) items.Remove(entry);
      else { entry.Lease = 0; entry.Visible = Now + delay.Value * 1000; }
      Pump();
    }
  }
  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    lock (owner.Gate)
    {
      Check();
      var consumer = new Consumer(handler, options?["maxMessages"]?.GetValue<int>() ?? 1, Visibility(options));
      consumers.Add(consumer); Pump();
      return () => { lock (owner.Gate) { consumers.Remove(consumer); Schedule(); } };
    }
  }
  private async Task Dispatch(Consumer consumer, JsonObject delivery)
  {
    string receipt = delivery["receiptHandle"]!.ToString();
    double? delay = null;
    try { await consumer.Handler(delivery); }
    catch (Exception) { delay = owner.Settings.HandlerFailureRedeliveryDelaySeconds; }
    lock (owner.Gate) { consumer.Active--; Settle(receipt, delay); Pump(); }
  }
  private void Pump()
  {
    if (closed) return;
    var now = Now;
    foreach (var consumer in consumers)
    {
      while (consumer.Active < consumer.Limit)
      {
        var batch = Lease(1, consumer.Visibility, now);
        if (batch.Count == 0) break;
        consumer.Active++;
        var delivery = batch[0]!.AsObject();
        _ = Task.Run(() => Dispatch(consumer, delivery));
      }
    }
    foreach (var waiter in waiting.ToArray())
    {
      var batch = waiter.Until <= now ? new JsonArray() : Lease(waiter.Count, waiter.Visibility, now);
      if (batch.Count == 0 && waiter.Until > now) continue;
      waiting.Remove(waiter);
      waiter.Result.TrySetResult(batch);
    }
    Schedule();
  }
  private void Schedule()
  {
    var now = Now;
    var next = waiting.Select(w => w.Until).DefaultIfEmpty(double.PositiveInfinity).Min();
    if (waiting.Count > 0 || consumers.Count > 0)
      foreach (var entry in items)
      {
        if (entry.Lease > now) next = Math.Min(next, entry.Lease);
        else if (entry.Visible > now) next = Math.Min(next, entry.Visible);
      }
    if (!double.IsFinite(next)) { timer?.Dispose(); timer = null; return; }
    var due = TimeSpan.FromMilliseconds(Math.Clamp(Math.Ceiling(next - now), 1, int.MaxValue));
    if (timer == null) timer = owner.Time.CreateTimer(_ => { lock (owner.Gate) Pump(); }, null, due, Timeout.InfiniteTimeSpan);
    else timer.Change(due, Timeout.InfiniteTimeSpan);
  }
}
