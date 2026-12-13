using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class BackingServices
{
  public static IEnumerable<object[]> LiveCases()
  {
    if (Environment.GetEnvironmentVariable("MOLECULE_LIVE_SERVICES") == "1")
    {
      yield return ["cache-memcached"];
      yield return ["cache-redis"];
      yield return ["queue-rabbitmq"];
    }
    yield return ["queue-memory"];
  }

  [Theory]
  [MemberData(nameof(LiveCases))]
  public async Task RoundTrip(string package)
  {
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-" + package,
      ["MEMCACHED_PORT"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_MEMCACHED_PORT") ?? "11211",
      ["REDIS_CONNECTION"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379",
      ["RABBITMQ_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_RABBITMQ") ?? "amqp://localhost:5672"
    }).Build();
    await using var container = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var registry = container.GetRequiredService<Bonds>();
    var id = $"test-{Guid.NewGuid():N}";
    var value = new[] { "a\nb", "翻訳", id };
    if (package.StartsWith("cache-"))
    {
      var cache = registry.Require<ICache>("cache");
      Assert.False(await cache.HasAsync(id));
      await cache.SetAsync(id, value, 31536000);
      Assert.True(await cache.HasAsync(id));
      Assert.Equal(value, await cache.GetAsync<string[]>(id));
      Assert.True(await cache.DeleteAsync(id));
      Assert.False(await cache.DeleteAsync(id));
      Assert.Null(await cache.GetAsync<string[]>(id));
      await cache.SetAsync(id, value, 1);
      await Task.Delay(2100);
      Assert.False(await cache.HasAsync(id));
    }
    else
    {
      var queue = registry.Require<IMessageQueue>("queue");
      await queue.SendAsync(id, value);
      await queue.SendAsync(id, new[] { "second" });
      Assert.Equal(value, await queue.ReceiveAsync<string[]>(id));
      Assert.Equal(new[] { "second" }, await queue.ReceiveAsync<string[]>(id));
      Assert.Null(await queue.ReceiveAsync<string[]>(id));
      await queue.DeleteQueueAsync(id);
    }
  }
}
