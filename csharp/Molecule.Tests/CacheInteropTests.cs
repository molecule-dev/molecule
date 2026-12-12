using System.Text.Json;
using Molecule.Api;
using Molecule.Core;
using StackExchange.Redis;

namespace Molecule.Tests;

public sealed class CacheInteropTests
{
  [Fact]
  public async Task PublishedLiveCacheRoundTrips()
  {
    var address = Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379";
    var port = int.Parse(Environment.GetEnvironmentVariable("MOLECULE_TEST_MEMCACHED_PORT") ?? "11211");
    using var redis = await ConnectionMultiplexer.ConnectAsync(address);
    foreach (var name in new[] { "redis", "memcached" })
    {
      var keyPrefix = "contract-" + Guid.NewGuid().ToString("N") + ":";
      TaggedCache cache = name == "redis" ? new RedisCache(redis, keyPrefix) : new MemcachedCache("127.0.0.1", port, keyPrefix);
      async Task Check(int phase)
      {
        var request = JsonSerializer.Serialize(new { name, keyPrefix, phase });
        Assert.Equal(JsonSerializer.Serialize(new { name, phase }), await Published.Run("live-cache.mjs", request));
      }
      await cache.PingAsync();
      await cache.SetAsync("native", new[] { "a\nb", "東京" }, new CacheOptions(3600, ["blue", "also-blue"]));
      await Check(1);
      Assert.False(await cache.HasAsync("native"));
      var value = await cache.GetAsync<JsonElement>("from-node");
      Assert.True(value.GetProperty("enabled").GetBoolean());
      Assert.Equal(0, value.GetProperty("number").GetInt32());
      await cache.InvalidateTagAsync("green");
      await cache.SetAsync("rewrite", 2, new CacheOptions(3600, ["new"]));
      await cache.SetManyAsync<int>([("a", 1), ("b", 2)], new CacheOptions(60));
      await Check(2);
      Assert.False(await cache.HasAsync("rewrite"));
      var batch = await cache.GetManyAsync<int>(["a", "b", "missing"]);
      Assert.Equal(2, batch.Count);
      Assert.Equal(3, batch["a"]);
      Assert.Equal(4, batch["b"]);
      Assert.Equal(2, await cache.DeleteManyAsync(["a", "b", "missing"]));
      if (cache is MemcachedCache memcached)
      {
        await memcached.SetAsync("old", true, 30);
        await memcached.ClearAsync();
        Assert.False(await memcached.HasAsync("old"));
        await Assert.ThrowsAsync<ArgumentException>(() => memcached.GetAsync<string>("a\r\nb"));
      }
    }
  }
}
