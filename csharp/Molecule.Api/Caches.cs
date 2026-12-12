using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Molecule.Core;
using StackExchange.Redis;

namespace Molecule.Api;

public abstract class TaggedCache : ICache
{
  protected abstract Task<string?> ReadAsync(string key);
  protected abstract Task WriteAsync(string key, string json, CacheOptions? options);
  public abstract Task<bool> DeleteAsync(string key);
  public abstract Task<bool> HasAsync(string key);
  public abstract Task InvalidateTagAsync(string tag);
  public abstract Task PingAsync();
  public async Task<T?> GetAsync<T>(string key)
  {
    string? value;
    try { value = await ReadAsync(key); }
    catch (Exception e) when (e is IOException or SocketException or OperationCanceledException or RedisException) { return default; }
    if (value is null) return default;
    try { return JsonSerializer.Deserialize<T>(value); }
    catch (JsonException) when (typeof(T) == typeof(string) || typeof(T) == typeof(object)) { return (T)(object)value; }
  }
  public Task SetAsync<T>(string key, T value, int ttlSeconds = 0) => SetAsync(key, value, new CacheOptions(ttlSeconds));
  public Task SetAsync<T>(string key, T value, CacheOptions? options) => WriteAsync(key, JsonSerializer.Serialize(value), options);
  public async Task SetManyAsync<T>(IEnumerable<(string Key, T Value)> batch, CacheOptions? options = null)
  {
    foreach (var (key, value) in batch) await SetAsync(key, value, options);
  }
  public async Task<Dictionary<string, T?>> GetManyAsync<T>(IEnumerable<string> keys)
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

public sealed class RedisCache(IConnectionMultiplexer connection, string prefix = "molecule:") : TaggedCache
{
  private IDatabase Db => connection.GetDatabase();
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
    Expiration ttl = options?.Ttl is int seconds && seconds != 0 ? TimeSpan.FromSeconds(seconds) : Expiration.Persist;
    await Db.StringSetAsync(prefix + key, json, ttl);
    if (options?.Tags is not { Count: > 0 } tags) return;
    foreach (var tag in tags) await Db.SetAddAsync(prefix + "_tag:" + tag, key);
    await Db.StringSetAsync(prefix + "_tags:" + key, JsonSerializer.Serialize(tags), ttl);
  }
  public override async Task InvalidateTagAsync(string tag)
  {
    var index = prefix + "_tag:" + tag;
    foreach (var member in await Db.SetMembersAsync(index)) await DeleteAsync(member.ToString());
    await Db.KeyDeleteAsync(index);
  }
  public override async Task<bool> DeleteAsync(string key)
  {
    await Detach(key);
    return await Db.KeyDeleteAsync(prefix + key);
  }
  public override async Task<bool> HasAsync(string key)
  {
    try { return await Db.KeyExistsAsync(prefix + key); }
    catch (RedisException) { return false; }
  }
}

public sealed class MemcachedCache(string host, int port, string prefix = "molecule:") : TaggedCache
{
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
  private async Task<string?> Execute(string command)
  {
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
    var cancel = timeout.Token;
    using var client = new TcpClient();
    await client.ConnectAsync(host, port, cancel);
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
  private Task<string?> Get(string key) => Execute("get " + Validate(key));
  private Task<string?> Remove(string key) => Execute("delete " + Validate(key));
  private async Task<bool> Store(string key, string value, long ttl = 0, string verb = "set")
  {
    // The npm memcached client escapes literal CR and LF in tag membership records.
    value = value.Replace("\r", "\\\r").Replace("\n", "\\\n");
    var response = await Execute($"{verb} {Validate(key)} 0 {ttl} {Encoding.UTF8.GetByteCount(value)}\r\n{value}");
    if (response != "STORED" && verb == "set") throw new IOException("Cache write failed.");
    return response == "STORED";
  }
  private async Task<string> Namespace()
  {
    var versionKey = prefix + "__version__";
    var raw = await Get(versionKey);
    if (raw == null && !await Store(versionKey, "1", 0, "add")) raw = await Get(versionKey);
    var version = long.TryParse(raw, out var number) ? number : 1;
    return $"{prefix}v{version}:";
  }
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
    long ttl = seconds > 2592000 ? DateTimeOffset.UtcNow.ToUnixTimeSeconds() + seconds : seconds;
    var tags = options?.Tags ?? [];
    foreach (var tag in tags) Validate(ns + "_tag:" + tag);
    await Detach(ns, key);
    await Store(full, json, ttl);
    if (tags.Count == 0) return;
    foreach (var tag in tags)
    {
      var tagKey = ns + "_tag:" + tag;
      if (!await Store(tagKey, full + "\n", 0, "append") && !await Store(tagKey, full + "\n", 0, "add")) await Store(tagKey, full + "\n", 0, "append");
    }
    await Store(ns + "_tags:" + key, string.Join('\n', tags) + "\n", ttl);
  }
  public override async Task InvalidateTagAsync(string tag)
  {
    var ns = await Namespace();
    var index = ns + "_tag:" + tag;
    foreach (var member in Members(await Get(index))) if (member.StartsWith(ns, StringComparison.Ordinal)) await Remove(member);
    await Remove(index);
  }
  public async Task ClearAsync()
  {
    await Namespace();
    var key = Validate(prefix + "__version__");
    if (await Execute("incr " + key + " 1") == "NOT_FOUND") await Store(key, "2", 0, "add");
  }
  public override async Task PingAsync() => await Execute("version");
  public override async Task<bool> DeleteAsync(string key)
  {
    var ns = await Namespace();
    await Detach(ns, Validate(key));
    return await Remove(ns + key) == "DELETED";
  }
  public override async Task<bool> HasAsync(string key)
  {
    try { return await ReadAsync(key) != null; }
    catch (Exception e) when (e is SocketException or IOException or OperationCanceledException) { return false; }
  }
}
