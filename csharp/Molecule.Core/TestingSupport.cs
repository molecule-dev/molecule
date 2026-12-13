using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record UserFixture(
  string Id,
  string Username,
  string Email,
  string? Name,
  string CreatedAt,
  string UpdatedAt);

public sealed record DeviceFixture(
  string Id,
  string UserId,
  string Platform,
  string CreatedAt,
  string UpdatedAt);

public sealed record SessionFixture(
  string UserId,
  string DeviceId,
  string Token,
  string ExpiresAt);

public sealed record Deferred<T>(Task<T> Task, Action<T> Resolve, Action<Exception> Reject);

public sealed record SpyCall<TResult>(object?[] Args, TResult? Result);

public sealed class SpyFunction<TResult>(Func<object?[], TResult>? implementation = null)
{
  private readonly List<SpyCall<TResult>> calls = [];
  public IReadOnlyList<SpyCall<TResult>> Calls => calls;
  public int CallCount => calls.Count;

  public TResult? Invoke(params object?[] args)
  {
    var index = calls.Count;
    calls.Add(new SpyCall<TResult>(args, default));
    if (implementation is null) return default;
    var result = implementation(args);
    calls[index] = new SpyCall<TResult>(args, result);
    return result;
  }

  public void Reset() => calls.Clear();
}

public static class TestFixtures
{
  public static UserFixture CreateUserFixture(
    string? id = null,
    string? username = null,
    string? email = null,
    string? name = null,
    string? createdAt = null,
    string? updatedAt = null)
  {
    var now = DateTimeOffset.UtcNow.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    return new UserFixture(
      Id: id ?? Guid.NewGuid().ToString(),
      Username: username ?? $"user_{TestHelpers.RandomBase36(8)}",
      Email: email ?? $"{TestHelpers.RandomBase36(8)}@test.molecule.dev",
      Name: name,
      CreatedAt: createdAt ?? now,
      UpdatedAt: updatedAt ?? now);
  }

  public static DeviceFixture CreateDeviceFixture(
    string? id = null,
    string? userId = null,
    string? platform = null,
    string? createdAt = null,
    string? updatedAt = null)
  {
    var now = DateTimeOffset.UtcNow.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    return new DeviceFixture(
      Id: id ?? Guid.NewGuid().ToString(),
      UserId: userId ?? Guid.NewGuid().ToString(),
      Platform: platform ?? "web",
      CreatedAt: createdAt ?? now,
      UpdatedAt: updatedAt ?? now);
  }

  public static SessionFixture CreateSessionFixture(
    string? userId = null,
    string? deviceId = null,
    string? token = null,
    string? expiresAt = null)
  {
    var expires = DateTimeOffset.UtcNow.AddDays(7).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    return new SessionFixture(
      UserId: userId ?? Guid.NewGuid().ToString(),
      DeviceId: deviceId ?? Guid.NewGuid().ToString(),
      Token: token ?? $"test_token_{TestHelpers.RandomBase36(10)}",
      ExpiresAt: expiresAt ?? expires);
  }

  public static T[] CreateMany<T>(Func<int, T> factory, int count)
  {
    var result = new T[count];
    for (var i = 0; i < count; i++) result[i] = factory(i);
    return result;
  }
}

public static class TestHelpers
{
  private const string Alphanumeric = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  private const string Base36Chars = "0123456789abcdefghijklmnopqrstuvwxyz";

  internal static string RandomBase36(int length)
  {
    var chars = new char[length];
    for (var i = 0; i < length; i++) chars[i] = Base36Chars[RandomNumberGenerator.GetInt32(Base36Chars.Length)];
    return new string(chars);
  }

  public static Task WaitAsync(int ms) => Task.Delay(ms);

  public static async Task WaitForAsync(Func<Task<bool>> condition, int timeoutMs = 5000, int intervalMs = 100)
  {
    var sw = System.Diagnostics.Stopwatch.StartNew();
    while (true)
    {
      if (await condition()) return;
      if (sw.ElapsedMilliseconds >= timeoutMs) break;
      await WaitAsync(intervalMs);
    }
    throw new TimeoutException($"waitFor timed out after {timeoutMs}ms");
  }

  public static Deferred<T> CreateDeferred<T>()
  {
    var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
    return new Deferred<T>(tcs.Task, v => tcs.TrySetResult(v), ex => tcs.TrySetException(ex));
  }

  public static async Task<TException> ExpectThrowsAsync<TException>(Func<Task> action) where TException : Exception
  {
    var sentinel = new InvalidOperationException("Expected function to throw");
    try
    {
      await action();
      throw sentinel;
    }
    catch (Exception ex) when (!ReferenceEquals(ex, sentinel))
    {
      if (ex is TException typed) return typed;
      throw new InvalidOperationException($"Expected error of type {typeof(TException).Name}, got {ex.GetType().Name}", ex);
    }
  }

  public static SpyFunction<TResult> CreateSpy<TResult>(Func<object?[], TResult>? implementation = null) =>
    new(implementation);

  public static string RandomString(int length = 10)
  {
    var chars = new char[length];
    for (var i = 0; i < length; i++) chars[i] = Alphanumeric[RandomNumberGenerator.GetInt32(Alphanumeric.Length)];
    return new string(chars);
  }

  public static string RandomEmail() => $"{RandomString(8)}@test.molecule.dev";

  public static string RandomUuid() => Guid.NewGuid().ToString();
}

public sealed record RecordedQuery(string Text, object?[] Values);

public sealed class MockDatabase : ISqlPool
{
  private readonly List<RecordedQuery> queries = [];
  private SqlResult nextResult = new([], 0);
  private readonly Queue<SqlResult> onceQueue = new();

  public IReadOnlyList<RecordedQuery> Queries => queries;

  public void SetQueryResult(SqlResult result) => nextResult = result;
  public void SetQueryResultOnce(SqlResult result) => onceQueue.Enqueue(result);

  public void Reset()
  {
    queries.Clear();
    nextResult = new([], 0);
    onceQueue.Clear();
  }

  private SqlResult NextResult() => onceQueue.Count > 0 ? onceQueue.Dequeue() : nextResult;

  private sealed class MockConnection(MockDatabase owner) : ISqlConnection, ISqlTransaction
  {
    public Task<SqlResult> Query(string text, params object?[] values) => owner.Query(text, values);
    public void Release() { }
    public Task Commit() => Task.CompletedTask;
    public Task Rollback() => Task.CompletedTask;
    public ValueTask DisposeAsync() => ValueTask.CompletedTask;
  }

  public Task<SqlResult> Query(string text, params object?[] values)
  {
    queries.Add(new RecordedQuery(text, values));
    return Task.FromResult(NextResult());
  }

  public Task<ISqlConnection> Connect() => Task.FromResult<ISqlConnection>(new MockConnection(this));
  public Task<ISqlTransaction> Transaction() => Task.FromResult<ISqlTransaction>(new MockConnection(this));
  public Task End() => Task.CompletedTask;
  public SqlPoolStats Stats() => new(1, 1, 0);
}

public sealed class MockCache : ICache
{
  private readonly Dictionary<string, (object? Value, string[]? Tags)> store = new(StringComparer.Ordinal);
  private readonly Dictionary<string, HashSet<string>> tagIndex = new(StringComparer.Ordinal);

  public IReadOnlyDictionary<string, (object? Value, string[]? Tags)> Store => store;

  public void Reset()
  {
    store.Clear();
    tagIndex.Clear();
  }

  public Task<T?> GetAsync<T>(string key)
  {
    if (!store.TryGetValue(key, out var entry) || entry.Value is null) return Task.FromResult(default(T));
    if (entry.Value is T typed) return Task.FromResult<T?>(typed);
    return Task.FromResult(JsonSerializer.Deserialize<T>(JsonSerializer.Serialize(entry.Value)));
  }

  public Task SetAsync<T>(string key, T value, int ttlSeconds = 0) =>
    SetAsync(key, value, ttlSeconds > 0 ? new CacheOptions(Ttl: ttlSeconds) : null);

  public Task SetAsync<T>(string key, T value, CacheOptions? options)
  {
    store[key] = (value, options?.Tags?.ToArray());
    if (options?.Tags is not null)
    {
      foreach (var tag in options.Tags)
      {
        if (!tagIndex.TryGetValue(tag, out var keys))
        {
          keys = new HashSet<string>(StringComparer.Ordinal);
          tagIndex[tag] = keys;
        }
        keys.Add(key);
      }
    }
    return Task.CompletedTask;
  }

  public Task<bool> DeleteAsync(string key) => Task.FromResult(store.Remove(key));
  public Task<bool> HasAsync(string key) => Task.FromResult(store.ContainsKey(key));

  public async Task<Dictionary<string, T>> GetManyAsync<T>(IEnumerable<string> keys)
  {
    var results = new Dictionary<string, T>(StringComparer.Ordinal);
    foreach (var key in keys)
    {
      if (!store.ContainsKey(key)) continue;
      var val = await GetAsync<T>(key);
      if (val is not null) results[key] = val;
    }
    return results;
  }

  public async Task SetManyAsync<T>(IEnumerable<(string Key, T Value)> entries, CacheOptions? options = null)
  {
    foreach (var (key, value) in entries) await SetAsync(key, value, options);
  }

  public Task<int> DeleteManyAsync(IEnumerable<string> keys)
  {
    var count = 0;
    foreach (var key in keys)
      if (store.Remove(key)) count++;
    return Task.FromResult(count);
  }

  public Task InvalidateTagAsync(string tag)
  {
    if (tagIndex.Remove(tag, out var keys))
    {
      foreach (var key in keys) store.Remove(key);
    }
    return Task.CompletedTask;
  }

  public Task ClearAsync()
  {
    Reset();
    return Task.CompletedTask;
  }

  public Task CloseAsync() => Task.CompletedTask;

  public async Task<T> GetOrSetAsync<T>(string key, Func<Task<T>> factory, CacheOptions? options = null)
  {
    if (store.ContainsKey(key))
    {
      var cached = await GetAsync<T>(key);
      if (cached is not null) return cached;
    }
    var value = await factory();
    await SetAsync(key, value, options);
    return value;
  }
}

public sealed class MockEmail : IEmailTransport
{
  private readonly List<EmailMessage> sentMessages = [];
  private Exception? nextError;

  public IReadOnlyList<EmailMessage> SentMessages => sentMessages;

  public void Reset()
  {
    sentMessages.Clear();
    nextError = null;
  }

  public void FailNext(Exception error) => nextError = error;

  public Task SendAsync(Mail mail, CancellationToken cancel = default) =>
    SendMail(new EmailMessage(mail.From, [mail.To], mail.Subject, mail.Text));

  public Task<EmailSendResult> SendMail(EmailMessage message)
  {
    if (nextError is not null)
    {
      var error = nextError;
      nextError = null;
      throw error;
    }
    sentMessages.Add(message);
    var accepted = message.To.Select(a => a.Address).ToArray();
    return Task.FromResult(new EmailSendResult(accepted, [], $"mock-{Guid.NewGuid()}", "OK"));
  }
}

public sealed record MockLogEntry(Severity Level, string Message, object?[] Args, DateTimeOffset Timestamp);

public sealed class MockLogger : ILogSink
{
  private readonly List<MockLogEntry> logs = [];
  public IReadOnlyList<MockLogEntry> Logs => logs;

  public void Reset() => logs.Clear();
  public MockLogEntry[] GetLogsByLevel(Severity level) => logs.Where(l => l.Level == level).ToArray();
  public void SetLevel(string level) { _ = level; }
  public string GetLevel() => "trace";

  public void Write(Severity level, params object?[] args)
  {
    var message = args.Length > 0 ? args[0]?.ToString() ?? "" : "";
    var rest = args.Length > 1 ? args[1..] : [];
    logs.Add(new MockLogEntry(level, message, rest, DateTimeOffset.UtcNow));
  }
}

public sealed class MockQueueInstance(string name) : IManagedQueue
{
  private readonly List<(string Id, JsonNode? Body)> messages = [];
  private readonly Dictionary<string, Func<JsonObject, Task>> subscribers = new(StringComparer.Ordinal);
  private readonly object gate = new();

  public string Name { get; } = name;
  public IReadOnlyList<(string Id, JsonNode? Body)> Messages { get { lock (gate) return [.. messages]; } }

  public Task<string> SendAsync(JsonObject message)
  {
    var id = message["id"]?.GetValue<string>() ?? Guid.NewGuid().ToString();
    var body = message["body"]?.DeepClone();
    Func<JsonObject, Task>[] handlers;
    lock (gate)
    {
      messages.Add((id, body));
      handlers = [.. subscribers.Values];
    }
    foreach (var handler in handlers)
    {
      var delivery = new JsonObject
      {
        ["id"] = id,
        ["body"] = body?.DeepClone(),
        ["receiptHandle"] = id,
      };
      _ = Task.Run(() => handler(delivery));
    }
    return Task.FromResult(id);
  }

  public async Task<string[]> SendBatchAsync(IEnumerable<JsonObject> batch)
  {
    var ids = new List<string>();
    foreach (var msg in batch) ids.Add(await SendAsync(msg));
    return [.. ids];
  }

  public Task<JsonArray> ReceiveAsync(JsonObject? options = null)
  {
    var max = options?["maxMessages"]?.GetValue<int>() ?? 10;
    lock (gate)
    {
      var arr = new JsonArray();
      foreach (var (id, body) in messages.Take(max))
      {
        arr.Add(new JsonObject
        {
          ["id"] = id,
          ["body"] = body?.DeepClone(),
          ["receiptHandle"] = id,
        });
      }
      return Task.FromResult(arr);
    }
  }

  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    _ = options;
    var subId = Guid.NewGuid().ToString();
    lock (gate) subscribers[subId] = handler;
    return () => { lock (gate) subscribers.Remove(subId); };
  }

  public Task AckAsync(JsonObject delivery)
  {
    var id = delivery["id"]?.GetValue<string>() ?? delivery["receiptHandle"]?.GetValue<string>();
    if (id is not null)
    {
      lock (gate)
      {
        var idx = messages.FindIndex(m => m.Id == id);
        if (idx >= 0) messages.RemoveAt(idx);
      }
    }
    return Task.CompletedTask;
  }

  public Task NackAsync(JsonObject delivery) { _ = delivery; return Task.CompletedTask; }

  public Task<int> SizeAsync()
  {
    lock (gate) return Task.FromResult(messages.Count);
  }

  public Task PurgeAsync()
  {
    lock (gate) messages.Clear();
    return Task.CompletedTask;
  }
}

public sealed class MockQueueProvider : IQueueProvider
{
  private readonly Dictionary<string, MockQueueInstance> queues = new(StringComparer.Ordinal);
  public IReadOnlyDictionary<string, MockQueueInstance> Queues => queues;

  public void Reset() => queues.Clear();

  public IQueue Queue(string name)
  {
    if (!queues.TryGetValue(name, out var q))
    {
      q = new MockQueueInstance(name);
      queues[name] = q;
    }
    return q;
  }

  public Task<string[]> ListQueuesAsync() => Task.FromResult(queues.Keys.ToArray());
  public Task<IQueue> CreateQueueAsync(string name) => Task.FromResult(Queue(name));
  public Task DeleteQueueAsync(string name) { queues.Remove(name); return Task.CompletedTask; }
  public Task CloseAsync() => Task.CompletedTask;
}
