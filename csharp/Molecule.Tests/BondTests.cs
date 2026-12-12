using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Tests;

public class BondTests
{
  [Fact]
  public async Task KeyedFactoriesResolveOnDemandAndShareServiceLifetime()
  {
    int calls = 0;
    using var services = new ServiceCollection().AddMolecule()
        .AddBond("source", "ok")
        .AddBondFactory<object>("unused", _ => throw new InvalidOperationException())
        .AddBondFactory("queue", sp =>
        {
          Interlocked.Increment(ref calls);
          Assert.Equal("ok", sp.GetRequiredService<Bonds>().Require<string>("source"));
          return new object();
        }, "west").BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    Assert.True(registry.IsBonded("unused"));
    Assert.True(registry.IsBonded("queue", "west"));
    Assert.Equal(0, calls);
    var values = await Task.WhenAll(Enumerable.Range(0, 32).Select(i => Task.Run(() =>
      i % 2 == 0 ? registry.Require<object>("queue", "west") : registry.GetAll<object>("queue")["west"])));
    var keyed = services.GetRequiredKeyedService<object>(new BondKey("queue", "west"));
    Assert.All(values, value => Assert.Same(keyed, value));
    Assert.Equal(1, calls);
    Assert.True(registry.Unbond("unused"));
  }

  [Fact]
  public async Task NamedAndSingletonLifecycleMatchesPublishedPackage()
  {
    using var services = new ServiceCollection().AddMolecule()
        .AddBond("cache", "old").AddBond("cache", "new")
        .AddBond("cache", "first", "west").BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    Assert.Same(services.GetRequiredKeyedService<string>(new BondKey("cache")), registry.Require<string>("cache"));
    registry.Bond("cache", "second", "east");
    string Missing(string? name = null) => Assert.Throws<InvalidOperationException>(
        () => registry.Require<string>("cache", name)).Message;
    List<object> actual = [registry.Require<string>("cache"), registry.GetAll<string>("cache"),
            registry.Unbond("cache", "west"), registry.Unbond("cache", "west"), Missing("west")];
    registry.UnbondAll("cache");
    actual.Add(Missing());
    actual.Add(registry.GetAll<string>("cache").Count);
    var expected = await Published.Run("bond.mjs");
    Assert.Equal(expected, JsonSerializer.Serialize(actual, new JsonSerializerOptions
    {
      Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    }));
  }
}
