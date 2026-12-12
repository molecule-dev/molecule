using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Molecule.Core;
using StackExchange.Redis;

namespace Molecule.Api;

public sealed class RedisCache(IConnectionMultiplexer connection) : ICache
{
  private IDatabase Db => connection.GetDatabase();
  public async Task<T?> GetAsync<T>(string key)
  {
    var value = await Db.StringGetAsync("molecule:" + key);
    return value.IsNull ? default : JsonSerializer.Deserialize<T>(value.ToString());
  }
  public async Task SetAsync<T>(string key, T value, int ttlSeconds = 0)
  {
    Expiration ttl = ttlSeconds > 0 ? TimeSpan.FromSeconds(ttlSeconds) : Expiration.Persist;
    await Db.StringSetAsync("molecule:" + key, JsonSerializer.Serialize(value), ttl);
  }
  public Task<bool> DeleteAsync(string key) => Db.KeyDeleteAsync("molecule:" + key);
  public Task<bool> HasAsync(string key) => Db.KeyExistsAsync("molecule:" + key);
}

public sealed class MemcachedCache(string host, int port) : ICache
{
  private async Task<string?> Execute(string command)
  {
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
    var cancel = timeout.Token;
    using var client = new TcpClient();
    await client.ConnectAsync(host, port, cancel);
    await using var stream = client.GetStream();
    await stream.WriteAsync(Encoding.UTF8.GetBytes(command + "\r\n"), cancel);
    using var reader = new StreamReader(stream, Encoding.UTF8);
    var header = await reader.ReadLineAsync(cancel) ?? throw new EndOfStreamException();
    if (header == "END") return null;
    if (header.StartsWith("VALUE "))
    {
      var line = await reader.ReadLineAsync(cancel);
      if (await reader.ReadLineAsync(cancel) != "END") throw new InvalidDataException("Incomplete cache response.");
      return line;
    }
    if (header is "STORED" or "DELETED" or "NOT_FOUND") return header;
    throw new InvalidDataException("Unexpected Memcached response.");
  }
  private async Task<string> Key(string key)
  {
    if (string.IsNullOrEmpty(key) || key.Any(c => c <= ' ' || c == 127)) throw new ArgumentException("Invalid cache key.", nameof(key));
    var version = await Execute("get molecule:__version__");
    var number = long.TryParse(version, out var n) ? n : 1;
    var full = $"molecule:v{number}:{key}";
    if (Encoding.UTF8.GetByteCount(full) > 250) throw new ArgumentException("Cache key is too long.", nameof(key));
    return full;
  }
  public async Task<T?> GetAsync<T>(string key)
  {
    var json = await Execute("get " + await Key(key));
    return json is null ? default : JsonSerializer.Deserialize<T>(json);
  }
  public async Task SetAsync<T>(string key, T value, int ttlSeconds = 0)
  {
    var json = JsonSerializer.Serialize(value);
    long ttl = ttlSeconds > 2592000 ? DateTimeOffset.UtcNow.ToUnixTimeSeconds() + ttlSeconds : ttlSeconds;
    if (await Execute($"set {await Key(key)} 0 {ttl} {Encoding.UTF8.GetByteCount(json)}\r\n{json}") != "STORED") throw new IOException("Cache write failed.");
  }
  public async Task<bool> DeleteAsync(string key) => await Execute("delete " + await Key(key)) == "DELETED";
  public async Task<bool> HasAsync(string key) => await Execute("get " + await Key(key)) != null;
}
