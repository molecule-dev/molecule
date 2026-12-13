using System.Globalization;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Molecule.Core;
using StackExchange.Redis;

namespace Molecule.Api;

public abstract class TaggedCache : IAtomicCache
{
  protected virtual ILogSink? Logger => null;
  protected abstract Task<string?> ReadAsync(string key);
  protected abstract Task WriteAsync(string key, string json, CacheOptions? options);
  public abstract Task<bool> DeleteAsync(string key);
  public abstract Task<bool> HasAsync(string key);
  public abstract Task InvalidateTagAsync(string tag);
  public abstract Task ClearAsync();
  public abstract Task CloseAsync();
  public abstract Task PingAsync();
  protected static T? Decode<T>(string value)
  {
    try { return JsonSerializer.Deserialize<T>(value); }
    catch (JsonException) when (typeof(T) == typeof(string) || typeof(T) == typeof(object)) { return (T)(object)value; }
    catch (JsonException) when (typeof(T) == typeof(JsonElement)) { return (T)(object)JsonSerializer.SerializeToElement(value); }
  }
  public async Task<T?> GetAsync<T>(string key)
  {
    string? value;
    try { value = await ReadAsync(key); }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException or RedisException or ObjectDisposedException)
    {
      Logger?.Write(Severity.Error, "Cache get error — treating as a cache miss:", e);
      return default;
    }
    if (value is null) return default;
    return Decode<T>(value);
  }
  public async Task<T> GetOrSetAsync<T>(string key, Func<Task<T>> factory, CacheOptions? options = null)
  {
    string? raw = null;
    try { raw = await ReadAsync(key); }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException or RedisException or ObjectDisposedException)
    {
      Logger?.Write(Severity.Error, "Cache get error — treating as a cache miss:", e);
    }
    if (raw is not null) return Decode<T>(raw)!;
    var value = await factory();
    await SetAsync(key, value, options);
    return value;
  }
  public Task SetAsync<T>(string key, T value, int ttlSeconds = 0) => SetAsync(key, value, new CacheOptions(ttlSeconds));
  public Task SetAsync<T>(string key, T value, CacheOptions? options) => WriteAsync(key, JsonSerializer.Serialize(value), options);
  public async Task SetManyAsync<T>(IEnumerable<(string Key, T Value)> batch, CacheOptions? options = null)
  {
    foreach (var (key, value) in batch) await SetAsync(key, value, options);
  }
  public virtual async Task<Dictionary<string, T?>> GetManyAsync<T>(IEnumerable<string> keys)
  {
    Dictionary<string, T?> result = [];
    foreach (var key in keys) if (await HasAsync(key)) result[key] = await GetAsync<T>(key);
    return result;
  }
  public async Task<int> DeleteManyAsync(IEnumerable<string> keys)
  {
    var count = 0;
    foreach (var key in keys) if (await DeleteAsync(key)) count++;
    return count;
  }
}

public sealed record RedisCacheOptions(
  string? Url = null,
  string? Host = null,
  int? Port = null,
  string? Password = null,
  int? Db = null,
  string? KeyPrefix = null,
  int? MaxRetriesPerRequest = null,
  bool? EnableOfflineQueue = null,
  int? CommandTimeout = null);

public sealed class RedisCache(
  IConnectionMultiplexer connection,
  string prefix = "molecule:",
  int database = -1,
  ILogSink? logger = null,
  bool ownsConnection = false) : TaggedCache
{
  private const int ClearUnlinkBatchSize = 500;
  protected override ILogSink? Logger => logger;
  private IDatabase Db => database >= 0 ? connection.GetDatabase(database) : connection.GetDatabase();
  public string KeyPrefix => prefix;

  public static ConfigurationOptions BuildConfiguration(RedisCacheOptions? options = null, Func<string, string?>? env = null)
  {
    var lookup = env ?? Environment.GetEnvironmentVariable;
    var hasExplicitTarget = options?.Host != null || options?.Port != null || options?.Password != null || options?.Db != null;
    var url = options?.Url ?? (hasExplicitTarget ? null : lookup("REDIS_URL"));
    ConfigurationOptions result;
    if (!string.IsNullOrEmpty(url))
    {
      if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("redis" or "rediss"))
        throw new ArgumentException("Expected a redis or rediss URL.", nameof(options));
      result = new ConfigurationOptions { Ssl = uri.Scheme == "rediss" };
      result.EndPoints.Add(uri.Host, uri.Port > 0 ? uri.Port : 6379);
      if (uri.UserInfo.Length > 0)
      {
        var credentials = uri.UserInfo.Split(':', 2);
        if (credentials.Length == 2 && credentials[0].Length > 0) result.User = Uri.UnescapeDataString(credentials[0]);
        result.Password = Uri.UnescapeDataString(credentials[^1]);
      }
      if (uri.AbsolutePath.Length > 1 && int.TryParse(uri.AbsolutePath.Trim('/'), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedDb))
        result.DefaultDatabase = parsedDb;
    }
    else
    {
      var host = options?.Host ?? lookup("REDIS_HOST") ?? "localhost";
      var port = options?.Port ?? (int.TryParse(lookup("REDIS_PORT"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var envPort) ? envPort : 6379);
      var password = options?.Password ?? lookup("REDIS_PASSWORD");
      result = new ConfigurationOptions { Password = password, DefaultDatabase = options?.Db ?? 0 };
      result.EndPoints.Add(host, port);
    }
    if (options?.MaxRetriesPerRequest is int retries) result.ConnectRetry = Math.Max(0, retries);
    if (options?.EnableOfflineQueue == false)
    {
      result.AbortOnConnectFail = false;
      result.ConnectTimeout = Math.Min(result.ConnectTimeout, 2000);
    }
    if (options?.CommandTimeout is int timeoutMs && timeoutMs > 0)
    {
      result.AsyncTimeout = timeoutMs;
      result.SyncTimeout = timeoutMs;
      result.ConnectTimeout = Math.Min(result.ConnectTimeout, timeoutMs);
    }
    return result;
  }

  public static async Task<RedisCache> CreateAsync(RedisCacheOptions? options = null, Func<string, string?>? env = null, ILogSink? logger = null)
  {
    var config = BuildConfiguration(options, env);
    var mux = await ConnectionMultiplexer.ConnectAsync(config);
    return new RedisCache(mux, options?.KeyPrefix ?? "molecule:", options?.Db ?? -1, logger, ownsConnection: true);
  }

  public static (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(
    ProcessLifecycle lifecycle,
    Func<RedisCache> resolve,
    Func<bool>? created = null)
  {
    RedisCache? initialized = null;
    var readiness = lifecycle.RegisterReadinessCheck(new("cache", async () =>
    {
      initialized = resolve();
      await initialized.PingAsync();
      return new CheckResult();
    }, 1000, false, "Redis answers a cache read"));
    var shutdown = lifecycle.RegisterShutdownHook(new("cache", async _ =>
    {
      var isCreated = created?.Invoke() ?? (initialized != null);
      if (!isCreated) return;
      var target = initialized ?? resolve();
      await target.CloseAsync();
    }, 20, 5000));
    return (readiness, shutdown);
  }

  public (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(ProcessLifecycle lifecycle) =>
    RegisterLifecycle(lifecycle, () => this, () => true);

  private async Task Detach(string key)
  {
    var index = prefix + "_tags:" + key;
    var tags = await Db.StringGetAsync(index);
    if (tags.IsNull) return;
    try
    {
      foreach (var tag in JsonSerializer.Deserialize<string[]>(tags.ToString()) ?? [])
        await Db.SetRemoveAsync(prefix + "_tag:" + tag, key);
    }
    catch (JsonException) { /* Discard an invalid tag index without deleting unrelated keys. */ }
    await Db.KeyDeleteAsync(index);
  }
  public override async Task PingAsync() => await Db.PingAsync();
  protected override async Task<string?> ReadAsync(string key) => (string?)await Db.StringGetAsync(prefix + key);
  protected override async Task WriteAsync(string key, string json, CacheOptions? options)
  {
    await Detach(key);
    Expiration ttl = options?.Ttl is int seconds && seconds > 0 ? TimeSpan.FromSeconds(seconds) : Expiration.Default;
    await Db.StringSetAsync(prefix + key, json, ttl);
    if (options?.Tags is not { Count: > 0 } tags) return;
    foreach (var tag in tags) await Db.SetAddAsync(prefix + "_tag:" + tag, key);
    await Db.StringSetAsync(prefix + "_tags:" + key, JsonSerializer.Serialize(tags), ttl);
  }
  public override async Task<Dictionary<string, T?>> GetManyAsync<T>(IEnumerable<string> keys) where T : default
  {
    var list = keys as string[] ?? keys.ToArray();
    Dictionary<string, T?> result = [];
    if (list.Length == 0) return result;
    try
    {
      var values = await Db.StringGetAsync(list.Select(k => (RedisKey)(prefix + k)).ToArray());
      for (var i = 0; i < list.Length; i++)
      {
        if (!values[i].IsNull) result[list[i]] = Decode<T>(values[i].ToString());
      }
    }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException or RedisException or ObjectDisposedException)
    {
      logger?.Write(Severity.Error, "Redis getMany error — treating as a cache miss:", e);
    }
    return result;
  }
  public override async Task InvalidateTagAsync(string tag)
  {
    var index = prefix + "_tag:" + tag;
    foreach (var member in await Db.SetMembersAsync(index)) await DeleteAsync(member.ToString());
    await Db.KeyDeleteAsync(index);
  }
  public override async Task ClearAsync()
  {
    var matchPattern = prefix + "*";
    var cursor = "0";
    do
    {
      var reply = (RedisResult[]?)await Db.ExecuteAsync("SCAN", cursor, "MATCH", matchPattern, "COUNT", 200);
      if (reply is not { Length: >= 2 }) break;
      cursor = reply[0].ToString() ?? "0";
      var matched = (RedisResult[]?)reply[1] ?? [];
      if (matched.Length == 0) continue;
      for (var i = 0; i < matched.Length; i += ClearUnlinkBatchSize)
      {
        var count = Math.Min(ClearUnlinkBatchSize, matched.Length - i);
        var batch = new object[count];
        for (var j = 0; j < count; j++) batch[j] = (RedisKey)(matched[i + j].ToString() ?? "");
        await Db.ExecuteAsync("UNLINK", batch);
      }
    } while (cursor != "0");
  }
  public override async Task CloseAsync()
  {
    await connection.CloseAsync();
    if (ownsConnection) await connection.DisposeAsync();
  }
  public override async Task<bool> DeleteAsync(string key)
  {
    await Detach(key);
    return await Db.KeyDeleteAsync(prefix + key);
  }
  public override async Task<bool> HasAsync(string key)
  {
    try { return await Db.KeyExistsAsync(prefix + key); }
    catch (Exception e) when (e is RedisException or ObjectDisposedException or IOException or SocketException or OperationCanceledException)
    {
      logger?.Write(Severity.Error, "Redis has error — treating as a cache miss:", e);
      return false;
    }
  }
}

public sealed record MemcachedCacheOptions(
  string[]? Servers = null,
  string? Host = null,
  int? Port = null,
  string? KeyPrefix = null,
  int TimeoutMs = 5000);

public sealed class MemcachedCache : TaggedCache
{
  private const long MaxRelativeTtl = 2592000;
  private const long VersionCacheTtlMs = 30000;
  private readonly (string Host, int Port)[] servers;
  private readonly string prefix;
  private readonly ILogSink? logger;
  private readonly TimeProvider clock;
  private readonly int timeoutMs;
  private readonly Lock versionGate = new();
  private (long Value, long FetchedAt)? versionCache;
  private volatile bool closed;

  public MemcachedCache(string host, int port, string prefix = "molecule:")
    : this([(host, port)], prefix) { }

  public MemcachedCache(MemcachedCacheOptions? options = null, Func<string, string?>? env = null, ILogSink? logger = null, TimeProvider? clock = null)
    : this(ResolveServers(options, env), options?.KeyPrefix ?? "molecule:", logger, clock, options?.TimeoutMs ?? 5000) { }

  public MemcachedCache(IEnumerable<(string Host, int Port)> servers, string prefix = "molecule:", ILogSink? logger = null, TimeProvider? clock = null, int timeoutMs = 5000)
  {
    this.servers = servers.ToArray();
    if (this.servers.Length == 0) throw new ArgumentException("At least one Memcached server is required.", nameof(servers));
    this.prefix = prefix;
    this.logger = logger;
    this.clock = clock ?? TimeProvider.System;
    this.timeoutMs = Math.Max(100, timeoutMs);
  }

  protected override ILogSink? Logger => logger;
  public IReadOnlyList<(string Host, int Port)> Servers => servers;
  public string KeyPrefix => prefix;

  public static (string Host, int Port)[] ResolveServers(MemcachedCacheOptions? options = null, Func<string, string?>? env = null)
  {
    var lookup = env ?? Environment.GetEnvironmentVariable;
    if (options?.Servers is { Length: > 0 } explicitServers)
    {
      var parsed = explicitServers.Select(ParseServer).ToArray();
      if (parsed.Length > 0) return parsed;
    }
    var hasExplicitTarget = options?.Host != null || options?.Port != null;
    if (hasExplicitTarget)
    {
      var host = options!.Host ?? lookup("MEMCACHED_HOST") ?? "localhost";
      var port = options.Port ?? ParsePort(lookup("MEMCACHED_PORT"), 11211);
      return [(host, port)];
    }
    var envServers = lookup("MEMCACHED_SERVERS");
    if (!string.IsNullOrWhiteSpace(envServers))
    {
      var parsed = envServers.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .Select(ParseServer)
        .ToArray();
      if (parsed.Length > 0) return parsed;
    }
    return [(lookup("MEMCACHED_HOST") ?? "localhost", ParsePort(lookup("MEMCACHED_PORT"), 11211))];
  }

  private static int ParsePort(string? raw, int fallback) =>
    int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var port) ? port : fallback;

  private static (string Host, int Port) ParseServer(string spec)
  {
    var trimmed = spec.Trim();
    if (trimmed.StartsWith('['))
    {
      var end = trimmed.IndexOf(']');
      if (end > 0)
      {
        var host = trimmed[1..end];
        var port = end + 2 <= trimmed.Length && trimmed[end + 1] == ':' ? ParsePort(trimmed[(end + 2)..], 11211) : 11211;
        return (host, port);
      }
    }
    var colon = trimmed.LastIndexOf(':');
    if (colon > 0 && int.TryParse(trimmed[(colon + 1)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedPort))
      return (trimmed[..colon], parsedPort);
    return (trimmed, 11211);
  }

  public static (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(
    ProcessLifecycle lifecycle,
    Func<MemcachedCache> resolve,
    Func<bool>? created = null)
  {
    MemcachedCache? initialized = null;
    var readiness = lifecycle.RegisterReadinessCheck(new("cache", async () =>
    {
      initialized = resolve();
      await initialized.PingAsync();
      return new CheckResult();
    }, 1000, false, "Memcached answers a cache read"));
    var shutdown = lifecycle.RegisterShutdownHook(new("cache", async _ =>
    {
      var isCreated = created?.Invoke() ?? (initialized != null);
      if (!isCreated) return;
      var target = initialized ?? resolve();
      await target.CloseAsync();
    }, 20, 5000));
    return (readiness, shutdown);
  }

  public (Action UnregisterReadiness, Action UnregisterShutdown) RegisterLifecycle(ProcessLifecycle lifecycle) =>
    RegisterLifecycle(lifecycle, () => this, () => true);

  private (string Host, int Port) ServerFor(string key)
  {
    if (servers.Length == 1) return servers[0];
    uint hash = 2166136261;
    foreach (var b in Encoding.UTF8.GetBytes(key)) { hash ^= b; hash *= 16777619; }
    return servers[(int)(hash % (uint)servers.Length)];
  }

  private static string Validate(string key)
  {
    if (string.IsNullOrEmpty(key) || key.Any(c => c <= ' ' || c == 127) || Encoding.UTF8.GetByteCount(key) > 250)
      throw new ArgumentException("Invalid cache key.", nameof(key));
    return key;
  }

  private static async Task<string> Line(Stream stream, CancellationToken cancel)
  {
    var buffer = new byte[1024];
    for (int i = 0; i < buffer.Length; i++)
    {
      await stream.ReadExactlyAsync(buffer.AsMemory(i, 1), cancel);
      if (i > 0 && buffer[i - 1] == '\r' && buffer[i] == '\n') return Encoding.UTF8.GetString(buffer, 0, i - 1);
    }
    throw new InvalidDataException("Invalid Memcached response line.");
  }

  private async Task<string?> Execute((string Host, int Port) target, string command)
  {
    if (closed) throw new IOException("Memcached client is closed.");
    using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(timeoutMs));
    var cancel = timeout.Token;
    using var client = new TcpClient();
    await client.ConnectAsync(target.Host, target.Port, cancel);
    await using var stream = new BufferedStream(client.GetStream());
    await stream.WriteAsync(Encoding.UTF8.GetBytes(command + "\r\n"), cancel);
    await stream.FlushAsync(cancel);
    var header = await Line(stream, cancel);
    if (header == "END") return null;
    if (header.StartsWith("VALUE ", StringComparison.Ordinal))
    {
      var parts = header.Split(' ');
      if (parts.Length != 4 || !int.TryParse(parts[3], out int length) || length is < 0 or > 67108864)
        throw new InvalidDataException("Invalid Memcached length.");
      var value = new byte[length];
      await stream.ReadExactlyAsync(value, cancel);
      if (await Line(stream, cancel) != "" || await Line(stream, cancel) != "END") throw new InvalidDataException("Incomplete cache response.");
      return Encoding.UTF8.GetString(value).Replace("\\\r", "\r").Replace("\\\n", "\n");
    }
    if (header is "STORED" or "NOT_STORED" or "DELETED" or "NOT_FOUND" || header.StartsWith("VERSION ", StringComparison.Ordinal) || ulong.TryParse(header, out _)) return header;
    throw new InvalidDataException("Unexpected Memcached response.");
  }

  private async Task<Dictionary<string, string>> ExecuteMultiGet((string Host, int Port) target, IReadOnlyList<string> fullKeys)
  {
    if (closed) throw new IOException("Memcached client is closed.");
    using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(timeoutMs));
    var cancel = timeout.Token;
    using var client = new TcpClient();
    await client.ConnectAsync(target.Host, target.Port, cancel);
    await using var stream = new BufferedStream(client.GetStream());
    var command = "get " + string.Join(' ', fullKeys) + "\r\n";
    await stream.WriteAsync(Encoding.UTF8.GetBytes(command), cancel);
    await stream.FlushAsync(cancel);
    Dictionary<string, string> results = [];
    while (true)
    {
      var header = await Line(stream, cancel);
      if (header == "END") break;
      if (!header.StartsWith("VALUE ", StringComparison.Ordinal)) throw new InvalidDataException("Unexpected Memcached response.");
      var parts = header.Split(' ');
      if (parts.Length != 4 || !int.TryParse(parts[3], out int length) || length is < 0 or > 67108864)
        throw new InvalidDataException("Invalid Memcached length.");
      var value = new byte[length];
      await stream.ReadExactlyAsync(value, cancel);
      if (await Line(stream, cancel) != "") throw new InvalidDataException("Incomplete cache response.");
      results[parts[1]] = Encoding.UTF8.GetString(value).Replace("\\\r", "\r").Replace("\\\n", "\n");
    }
    return results;
  }

  private Task<string?> Get(string key)
  {
    var validated = Validate(key);
    return Execute(ServerFor(validated), "get " + validated);
  }
  private Task<string?> Remove(string key)
  {
    var validated = Validate(key);
    return Execute(ServerFor(validated), "delete " + validated);
  }
  private async Task<bool> Store(string key, string value, long ttl = 0, string verb = "set")
  {
    var validated = Validate(key);
    // The npm memcached client escapes literal CR and LF in tag membership records.
    value = value.Replace("\r", "\\\r").Replace("\n", "\\\n");
    var response = await Execute(ServerFor(validated), $"{verb} {validated} 0 {ttl} {Encoding.UTF8.GetByteCount(value)}\r\n{value}");
    if (response != "STORED" && verb == "set") throw new IOException("Cache write failed.");
    return response == "STORED";
  }

  private long NowMs => clock.GetUtcNow().ToUnixTimeMilliseconds();

  private async Task<long> FetchVersionAsync()
  {
    var versionKey = prefix + "__version__";
    try
    {
      var raw = await Get(versionKey);
      if (raw != null)
      {
        return long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) && parsed > 0 ? parsed : 1;
      }
      if (!await Store(versionKey, "1", 0, "add"))
      {
        var raced = await Get(versionKey);
        if (raced != null && long.TryParse(raced, NumberStyles.Integer, CultureInfo.InvariantCulture, out var racedParsed) && racedParsed > 0)
          return racedParsed;
      }
      return 1;
    }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException)
    {
      logger?.Write(Severity.Error, "Memcached version-key read error — falling back to version 1:", e);
      return 1;
    }
  }

  private async Task<long> GetVersionAsync()
  {
    var now = NowMs;
    lock (versionGate)
    {
      if (versionCache is { } cached && now - cached.FetchedAt < VersionCacheTtlMs)
        return cached.Value;
    }
    var value = await FetchVersionAsync();
    lock (versionGate) versionCache = (value, now);
    return value;
  }

  private async Task<string> Namespace() => $"{prefix}v{await GetVersionAsync()}:";
  private static string[] Members(string? raw) => raw?.Split('\n', StringSplitOptions.RemoveEmptyEntries) ?? [];

  private async Task Detach(string ns, string key)
  {
    var index = ns + "_tags:" + key;
    var tags = Members(await Get(index));
    foreach (var tag in tags)
    {
      var tagKey = ns + "_tag:" + tag;
      var remaining = Members(await Get(tagKey)).Where(member => member != ns + key).ToArray();
      if (remaining.Length == 0) await Remove(tagKey);
      else await Store(tagKey, string.Join('\n', remaining) + "\n");
    }
    if (tags.Length > 0) await Remove(index);
  }

  protected override async Task<string?> ReadAsync(string key) => await Get(await Namespace() + Validate(key));

  protected override async Task WriteAsync(string key, string json, CacheOptions? options)
  {
    var ns = await Namespace();
    var full = Validate(ns + Validate(key));
    var seconds = options?.Ttl ?? 0;
    long ttl = seconds > MaxRelativeTtl ? clock.GetUtcNow().ToUnixTimeSeconds() + seconds : seconds;
    var tags = options?.Tags ?? [];
    foreach (var tag in tags) Validate(ns + "_tag:" + tag);
    try
    {
      await Detach(ns, key);
      await Store(full, json, ttl);
      if (tags.Count == 0) return;
      foreach (var tag in tags)
      {
        var tagKey = ns + "_tag:" + tag;
        if (!await Store(tagKey, full + "\n", 0, "append") && !await Store(tagKey, full + "\n", 0, "add"))
          await Store(tagKey, full + "\n", 0, "append");
      }
      await Store(ns + "_tags:" + key, string.Join('\n', tags) + "\n", ttl);
    }
    catch (Exception e)
    {
      logger?.Write(Severity.Error, "Memcached set error:", e);
      throw;
    }
  }

  public override async Task<Dictionary<string, T?>> GetManyAsync<T>(IEnumerable<string> keys) where T : default
  {
    var list = keys as string[] ?? keys.ToArray();
    Dictionary<string, T?> results = [];
    if (list.Length == 0) return results;
    var ns = await Namespace();
    var fullKeys = list.Select(k => Validate(ns + Validate(k))).ToArray();
    try
    {
      foreach (var group in fullKeys.GroupBy(ServerFor))
      {
        var values = await ExecuteMultiGet(group.Key, group.ToArray());
        foreach (var (fullKey, raw) in values)
        {
          if (fullKey.StartsWith(ns, StringComparison.Ordinal))
            results[fullKey[ns.Length..]] = Decode<T>(raw);
        }
      }
    }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException)
    {
      logger?.Write(Severity.Error, "Memcached getMany error:", e);
    }
    return results;
  }

  public override async Task InvalidateTagAsync(string tag)
  {
    var ns = await Namespace();
    var index = Validate(ns + "_tag:" + tag);
    try
    {
      foreach (var member in Members(await Get(index)))
        if (member.StartsWith(ns, StringComparison.Ordinal)) await Remove(member);
      await Remove(index);
    }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException)
    {
      logger?.Write(Severity.Error, "Memcached invalidateTag error:", e);
    }
  }

  public override async Task ClearAsync()
  {
    try
    {
      await GetVersionAsync();
      var key = Validate(prefix + "__version__");
      var response = await Execute(ServerFor(key), "incr " + key + " 1");
      if (long.TryParse(response, NumberStyles.Integer, CultureInfo.InvariantCulture, out var incremented))
      {
        lock (versionGate) versionCache = (incremented, NowMs);
      }
      else
      {
        long fallback;
        lock (versionGate) fallback = (versionCache?.Value ?? 1) + 1;
        await Store(key, fallback.ToString(CultureInfo.InvariantCulture), 0, "add");
        lock (versionGate) versionCache = (fallback, NowMs);
      }
    }
    catch (Exception e)
    {
      logger?.Write(Severity.Error, "Memcached clear error:", e);
      throw;
    }
  }

  public override Task CloseAsync()
  {
    closed = true;
    return Task.CompletedTask;
  }

  public override async Task PingAsync() => await Execute(servers[0], "get __molecule_readiness_probe__");

  public override async Task<bool> DeleteAsync(string key)
  {
    var validated = Validate(key);
    var ns = await Namespace();
    try
    {
      await Detach(ns, validated);
      return await Remove(ns + validated) == "DELETED";
    }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException)
    {
      logger?.Write(Severity.Error, "Memcached delete error:", e);
      return false;
    }
  }

  public override async Task<bool> HasAsync(string key)
  {
    try { return await ReadAsync(key) != null; }
    catch (Exception e) when (e is SocketException or IOException or OperationCanceledException) { return false; }
  }
}
