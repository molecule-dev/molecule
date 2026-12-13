using Molecule.Core;

namespace Molecule.Api;

public sealed class MemoryCache : IAtomicCache, IDisposable
{
  private sealed record Entry(object? Value, DateTimeOffset? Expiration, string[] Tags, LinkedListNode<string> Node);
  private readonly Dictionary<string, Entry> entries = new();
  private readonly Dictionary<string, HashSet<string>> tagged = new();
  private readonly LinkedList<string> order = new();
  private readonly Lock gate = new();
  private readonly ITimer? timer;
  private readonly TimeProvider clock;
  private readonly int maxSize;
  private readonly int defaultTtl;

  public MemoryCache(TimeProvider clock, int maxSize = 1000, int defaultTtl = 0, int cleanupInterval = 60000)
  {
    this.clock = clock;
    this.maxSize = maxSize;
    this.defaultTtl = defaultTtl;
    if (cleanupInterval > 0)
    {
      var interval = TimeSpan.FromMilliseconds(cleanupInterval);
      timer = clock.CreateTimer(_ => Cleanup(), null, interval, interval);
    }
  }

  private void Cleanup()
  {
    lock (gate)
    {
      var now = clock.GetUtcNow();
      foreach (var key in entries.Where(p => p.Value.Expiration <= now).Select(p => p.Key).ToArray()) Remove(key);
    }
  }
  private bool Remove(string key)
  {
    if (!entries.Remove(key, out var entry)) return false;
    order.Remove(entry.Node);
    foreach (var tag in entry.Tags)
    {
      var keys = tagged[tag];
      keys.Remove(key);
      if (keys.Count == 0) tagged.Remove(tag);
    }
    return true;
  }
  private Entry? Read(string key, bool touch)
  {
    lock (gate)
    {
      if (!entries.TryGetValue(key, out var entry)) return null;
      if (entry.Expiration <= clock.GetUtcNow()) { Remove(key); return null; }
      if (touch) { order.Remove(entry.Node); order.AddLast(entry.Node); }
      return entry;
    }
  }
  public Task<T?> GetAsync<T>(string key) => Task.FromResult(Read(key, true) is Entry entry ? (T?)entry.Value : default);
  public Task<bool> HasAsync(string key) => Task.FromResult(Read(key, false) != null);
  public Task<bool> DeleteAsync(string key) { lock (gate) return Task.FromResult(Remove(key)); }
  public Task SetAsync<T>(string key, T value, int ttlSeconds) => SetAsync(key, value, new CacheOptions(ttlSeconds));
  public Task SetAsync<T>(string key, T value, CacheOptions? options = null)
  {
    lock (gate)
    {
      Remove(key);
      if (entries.Count >= maxSize && order.First != null) Remove(order.First.Value);
      var ttl = options?.Ttl ?? defaultTtl;
      var tags = options?.Tags?.Distinct().ToArray() ?? [];
      entries[key] = new(value, ttl == 0 ? null : clock.GetUtcNow().AddSeconds(ttl), tags, order.AddLast(key));
      foreach (var tag in tags)
      {
        if (!tagged.TryGetValue(tag, out var keys)) tagged[tag] = keys = [];
        keys.Add(key);
      }
    }
    return Task.CompletedTask;
  }
  public Task<Dictionary<string, T>> GetManyAsync<T>(IEnumerable<string> keys)
  {
    Dictionary<string, T> result = [];
    foreach (var key in keys) if (Read(key, true) is Entry entry) result[key] = (T)entry.Value!;
    return Task.FromResult(result);
  }
  public async Task SetManyAsync<T>(IEnumerable<(string Key, T Value)> batch, CacheOptions? options = null)
  {
    foreach (var (key, value) in batch) await SetAsync(key, value, options);
  }
  public Task<int> DeleteManyAsync(IEnumerable<string> keys) { lock (gate) return Task.FromResult(keys.Count(Remove)); }
  public Task InvalidateTagAsync(string tag)
  {
    lock (gate) if (tagged.TryGetValue(tag, out var keys)) foreach (var key in keys.ToArray()) Remove(key);
    return Task.CompletedTask;
  }
  public Task ClearAsync()
  {
    lock (gate) { entries.Clear(); tagged.Clear(); order.Clear(); }
    return Task.CompletedTask;
  }
  public async Task<T> GetOrSetAsync<T>(string key, Func<Task<T>> factory, CacheOptions? options = null)
  {
    if (Read(key, true) is Entry entry) return (T)entry.Value!;
    var value = await factory();
    await SetAsync(key, value, options);
    return value;
  }
  public Task CloseAsync() { timer?.Dispose(); return ClearAsync(); }
  public void Dispose() => CloseAsync().GetAwaiter().GetResult();
}
