using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;
using Molecule.Core;
using StackExchange.Redis;

namespace Molecule.Tests;

public sealed class CacheInteropTests
{
  private static async Task WriteRawMemcachedAsync(string host, int port, string key, string value)
  {
    using var client = new TcpClient();
    await client.ConnectAsync(host, port);
    await using var stream = client.GetStream();
    var bytes = Encoding.UTF8.GetBytes($"set {key} 0 0 {Encoding.UTF8.GetByteCount(value)}\r\n{value}\r\n");
    await stream.WriteAsync(bytes);
    await stream.FlushAsync();
    var buf = new byte[64];
    var read = await stream.ReadAsync(buf);
    Assert.StartsWith("STORED", Encoding.UTF8.GetString(buf, 0, read));
  }

  private static async Task DeleteRawMemcachedAsync(string host, int port, string key)
  {
    using var client = new TcpClient();
    await client.ConnectAsync(host, port);
    await using var stream = client.GetStream();
    await stream.WriteAsync(Encoding.UTF8.GetBytes($"delete {key}\r\n"));
    await stream.FlushAsync();
    var buf = new byte[64];
    _ = await stream.ReadAsync(buf);
  }

  private static int ReserveClosedPort()
  {
    using var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    var port = ((IPEndPoint)listener.LocalEndpoint).Port;
    listener.Stop();
    return port;
  }

  [Fact]
  public async Task PublishedLiveCacheRoundTrips()
  {
    var address = Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379";
    var port = int.Parse(Environment.GetEnvironmentVariable("MOLECULE_TEST_MEMCACHED_PORT") ?? "11211");
    using var redis = await ConnectionMultiplexer.ConnectAsync(address);

    // Explicit-beats-env precedence for Redis and Memcached config resolution.
    var redisFromExplicit = RedisCache.BuildConfiguration(
      new RedisCacheOptions(Host: "10.0.0.2", Port: 6380, Password: "pw", Db: 2),
      k => k == "REDIS_URL" ? "redis://env-host:6399/9" : null);
    Assert.Single(redisFromExplicit.EndPoints);
    Assert.Equal("10.0.0.2:6380", redisFromExplicit.EndPoints[0].ToString());
    Assert.Equal("pw", redisFromExplicit.Password);
    Assert.Equal(2, redisFromExplicit.DefaultDatabase);
    var redisFromUrl = RedisCache.BuildConfiguration(
      null,
      k => k == "REDIS_URL" ? "rediss://:secret@cache.internal:6381/4" : null);
    Assert.True(redisFromUrl.Ssl);
    Assert.Equal("secret", redisFromUrl.Password);
    Assert.Equal(4, redisFromUrl.DefaultDatabase);

    var mcExplicit = MemcachedCache.ResolveServers(
      new MemcachedCacheOptions(Host: "10.0.0.3", Port: 11212),
      k => k == "MEMCACHED_SERVERS" ? "s1:11211,s2:11211" : null);
    Assert.Equal(new[] { ("10.0.0.3", 11212) }, mcExplicit);
    var mcMultiEnv = MemcachedCache.ResolveServers(
      null,
      k => k == "MEMCACHED_SERVERS" ? "node1:11211, node2:11212" : null);
    Assert.Equal(new[] { ("node1", 11211), ("node2", 11212) }, mcMultiEnv);
    var mcExplicitList = MemcachedCache.ResolveServers(
      new MemcachedCacheOptions(Servers: ["a:11211", "b:11213"]),
      k => k == "MEMCACHED_HOST" ? "ignored" : null);
    Assert.Equal(new[] { ("a", 11211), ("b", 11213) }, mcExplicitList);

    var closedPort = ReserveClosedPort();

    foreach (var name in new[] { "redis", "memcached" })
    {
      var keyPrefix = "contract-" + Guid.NewGuid().ToString("N") + ":";
      var siblingPrefix = "contract-" + Guid.NewGuid().ToString("N") + ":";
      TaggedCache cache = name == "redis" ? new RedisCache(redis, keyPrefix) : new MemcachedCache("127.0.0.1", port, keyPrefix);
      TaggedCache sibling = name == "redis" ? new RedisCache(redis, siblingPrefix) : new MemcachedCache("127.0.0.1", port, siblingPrefix);
      async Task<JsonNode> Check(int phase)
      {
        var request = JsonSerializer.Serialize(new { name, keyPrefix, siblingPrefix, phase, closedPort });
        return JsonNode.Parse(await Published.Run("live-cache.mjs", request))!;
      }

      // Lifecycle integration: non-critical readiness check & order-20 shutdown hook.
      var lifecycle = new ProcessLifecycle(new Bonds([]));
      var lifecycleProvider = new LifecycleProvider(TimeProvider.System);
      var dedicated = name == "redis"
        ? (TaggedCache)new RedisCache(await ConnectionMultiplexer.ConnectAsync(address), keyPrefix, ownsConnection: true)
        : new MemcachedCache("127.0.0.1", port, keyPrefix);
      var created = false;
      if (dedicated is RedisCache rc) RedisCache.RegisterLifecycle(lifecycle, () => { created = true; return rc; }, () => created);
      else MemcachedCache.RegisterLifecycle(lifecycle, () => { created = true; return (MemcachedCache)dedicated; }, () => created);
      lifecycle.SetProvider(lifecycleProvider);
      var ready = await lifecycle.IsReady();
      var readyCheck = Assert.Single(ready.Checks);
      Assert.Equal("cache", readyCheck.Name);
      Assert.True(readyCheck.Ok);
      Assert.False(readyCheck.Critical);
      var shutdown = await lifecycle.RunShutdownHooks();
      var shutdownHook = Assert.Single(shutdown.Hooks);
      Assert.Equal("cache", shutdownHook.Name);
      Assert.True(shutdownHook.Ok);
      await Assert.ThrowsAnyAsync<Exception>(() => dedicated.PingAsync());

      await cache.PingAsync();
      await cache.SetAsync("native", new[] { "a\nb", "東京" }, new CacheOptions(3600, ["blue", "also-blue"]));
      Assert.Equal(1, (await Check(1))["phase"]!.GetValue<int>());
      Assert.False(await cache.HasAsync("native"));
      var value = await cache.GetAsync<JsonElement>("from-node");
      Assert.True(value.GetProperty("enabled").GetBoolean());
      Assert.Equal(0, value.GetProperty("number").GetInt32());
      await cache.InvalidateTagAsync("green");
      await cache.SetAsync("rewrite", 2, new CacheOptions(3600, ["new"]));
      await cache.SetManyAsync<int>([("a", 1), ("b", 2)], new CacheOptions(60));
      Assert.Equal(2, (await Check(2))["phase"]!.GetValue<int>());
      Assert.False(await cache.HasAsync("rewrite"));
      var batch = await cache.GetManyAsync<int>(["a", "b", "missing"]);
      Assert.Equal(2, batch.Count);
      Assert.Equal(3, batch["a"]);
      Assert.Equal(4, batch["b"]);
      Assert.Equal(2, await cache.DeleteManyAsync(["a", "b", "missing"]));

      // Phase 3: >30-day TTL, plain-string non-JSON decode, GetOrSet, tag detachment on Delete, prefix-scoped Clear.
      await cache.SetAsync("long-ttl", "still-alive", new CacheOptions(31536000));
      if (name == "redis")
        await redis.GetDatabase().StringSetAsync(keyPrefix + "plain-raw", "hello plain world");
      else
        await WriteRawMemcachedAsync("127.0.0.1", port, keyPrefix + "v1:plain-raw", "hello plain world");
      Assert.Equal("hello plain world", await cache.GetAsync<string>("plain-raw"));

      await cache.SetAsync("detached", "first", new CacheOptions(3600, ["ephemeral"]));
      Assert.True(await cache.DeleteAsync("detached"));
      await cache.SetAsync("detached", "survivor", new CacheOptions(3600));
      await cache.SetAsync("keep-me", "intact", new CacheOptions(3600));

      Assert.Equal(3, (await Check(3))["phase"]!.GetValue<int>());
      Assert.Equal(0, await cache.GetAsync<int>("zero-val"));
      var factoryCalls = 0;
      Assert.Equal(0, await cache.GetOrSetAsync("zero-val", () => { factoryCalls++; return Task.FromResult(42); }));
      Assert.Equal(0, factoryCalls);
      Assert.Equal("computed", await cache.GetOrSetAsync("fresh-key", () => { factoryCalls++; return Task.FromResult("computed"); }, new CacheOptions(60)));
      Assert.Equal(1, factoryCalls);
      Assert.Equal("computed", await cache.GetOrSetAsync("fresh-key", () => { factoryCalls++; return Task.FromResult("other"); }));
      Assert.Equal(1, factoryCalls);

      // C# prefix-scoped ClearAsync must not touch sibling prefix keys.
      await sibling.SetAsync("still-here", true, new CacheOptions(300));
      await cache.SetAsync("will-clear", true, new CacheOptions(300, ["clear-tag"]));
      await cache.ClearAsync();
      Assert.False(await cache.HasAsync("will-clear"));
      Assert.False(await cache.HasAsync("keep-me"));
      Assert.True(await sibling.HasAsync("still-here"));
      await sibling.ClearAsync();
      Assert.False(await sibling.HasAsync("still-here"));

      if (cache is MemcachedCache memcached)
      {
        // Evicted-version fallback: version was 2 after first ClearAsync; delete __version__ and ClearAsync -> v3, not v2!
        await memcached.SetAsync("v2-entry", "gen2", 300);
        Assert.Equal("gen2", await memcached.GetAsync<string>("v2-entry"));
        await DeleteRawMemcachedAsync("127.0.0.1", port, keyPrefix + "__version__");
        await memcached.ClearAsync();
        Assert.False(await memcached.HasAsync("v2-entry"));
        await memcached.SetAsync("v3-entry", "gen3", 300);
        Assert.Equal("gen3", await memcached.GetAsync<string>("v3-entry"));
        await Assert.ThrowsAsync<ArgumentException>(() => memcached.GetAsync<string>("a\r\nb"));
        await Assert.ThrowsAsync<ArgumentException>(() => memcached.DeleteAsync("a\r\nb"));
      }
      else
      {
        // Zero / negative TTL in Redis persists without throwing.
        await cache.SetAsync("neg-ttl", "ok", new CacheOptions(-1));
        Assert.Equal("ok", await cache.GetAsync<string>("neg-ttl"));
        await cache.ClearAsync();
      }

      // Phase 4: Unreachable-server degradation vs write/probe throw compared against published npm.
      var publishedDown = (await Check(4))["outcome"]!.AsObject();
      TaggedCache downCache;
      IConnectionMultiplexer? downRedis = null;
      if (name == "redis")
      {
        var downCfg = RedisCache.BuildConfiguration(new RedisCacheOptions(Host: "127.0.0.1", Port: closedPort, EnableOfflineQueue: false, CommandTimeout: 300));
        downRedis = await ConnectionMultiplexer.ConnectAsync(downCfg);
        downCache = new RedisCache(downRedis, keyPrefix);
      }
      else
      {
        downCache = new MemcachedCache(new MemcachedCacheOptions(Host: "127.0.0.1", Port: closedPort, KeyPrefix: keyPrefix, TimeoutMs: 300));
      }
      try
      {
        var actualDown = new JsonObject
        {
          ["get"] = await downCache.GetAsync<string>("k"),
          ["has"] = await downCache.HasAsync("k"),
          ["getManySize"] = (await downCache.GetManyAsync<string>(["a", "b"])).Count,
        };
        try { actualDown["delete"] = await downCache.DeleteAsync("k"); } catch { actualDown["delete"] = "threw"; }
        try { await downCache.InvalidateTagAsync("t"); actualDown["invalidateTag"] = "ok"; } catch { actualDown["invalidateTag"] = "threw"; }
        try { await downCache.SetAsync("k", 1); actualDown["set"] = "ok"; } catch { actualDown["set"] = "threw"; }
        try { await downCache.ClearAsync(); actualDown["clear"] = "ok"; } catch { actualDown["clear"] = "threw"; }
        try { await downCache.PingAsync(); actualDown["ping"] = "ok"; } catch { actualDown["ping"] = "threw"; }
        Assert.True(JsonNode.DeepEquals(publishedDown, actualDown), $"expected {publishedDown}, got {actualDown}");
      }
      finally
      {
        await downCache.CloseAsync();
        if (downRedis != null) await downRedis.DisposeAsync();
      }
    }
  }
}
