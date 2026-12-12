using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class MemoryCacheTests
{
  private sealed class Clock : TimeProvider
  {
    public long Time = 100000;
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Time);
  }
  [Fact]
  public async Task PublishedMemoryCache()
  {
    var clock = new Clock();
    using var c = new MemoryCache(clock, maxSize: 3, defaultTtl: 2, cleanupInterval: 0);
    List<object?> result = [];
    async Task Snapshot() => result.Add((await c.GetManyAsync<int>(["a", "b", "c", "d", "zero", "e"])).Select(kv => new object[] { kv.Key, kv.Value }).ToArray());
    await c.SetManyAsync<int>([("a", 1), ("b", 2), ("c", 3)], new(Tags: ["first", "all"]));
    result.Add(await c.GetAsync<int>("a"));
    result.Add(await c.HasAsync("b"));
    await c.SetAsync("d", 4, new CacheOptions(Tags: ["second", "all"]));
    await Snapshot();
    await c.SetAsync("a", 5, new CacheOptions(0, ["second"]));
    await c.InvalidateTagAsync("first");
    await Snapshot();
    clock.Time += 2000;
    result.Add(await c.HasAsync("d"));
    result.Add(await c.HasAsync("a"));
    int count = 0;
    for (int i = 0; i < 2; i++) result.Add(await c.GetOrSetAsync("zero", () => { count++; return Task.FromResult(0); }));
    result.Add(count);
    await c.SetAsync("e", 6, -1);
    result.Add(await c.GetAsync<int?>("e"));
    result.Add(await c.DeleteAsync("e"));
    result.Add(await c.DeleteManyAsync(["zero", "zero", "a"]));
    await Snapshot();
    await c.SetAsync("a", 1);
    await c.ClearAsync();
    await Snapshot();
    await c.SetAsync("b", 2);
    await c.CloseAsync();
    await Snapshot();
    var expected = JsonNode.Parse(await Published.Run("memory.mjs"));
    Assert.True(JsonNode.DeepEquals(expected, JsonSerializer.SerializeToNode(result)), JsonSerializer.Serialize(result));
  }
}
