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
    var empty = new Bonds([]);
    var absentSingleton = empty.Get<string>("cache");
    var absentNamed = empty.Get<string>("cache", "west");
    var unbondEmptySingleton = empty.Unbond("cache");
    using var services = new ServiceCollection().AddMolecule()
        .AddBond("cache", "old").AddBond("cache", "new")
        .AddBond("cache", "first", "west").BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    Assert.Same(services.GetRequiredKeyedService<string>(new BondKey("cache")), registry.Require<string>("cache"));
    registry.Bond("cache", "second", "east");
    string Missing(string? name = null) => Assert.Throws<InvalidOperationException>(
        () => registry.Require<string>("cache", name)).Message;
    List<object?> actual = [absentSingleton, absentNamed, unbondEmptySingleton,
      registry.Get<string>("cache"), registry.Get<string>("cache", "missing"),
      registry.GetAll<string>("cache"),
      registry.Unbond("cache", "west"), registry.Unbond("cache", "west"), Missing("west"),
      registry.Unbond("cache"), registry.Unbond("cache"), registry.Get<string>("cache")];
    registry.Bond("cache", "restored");
    registry.UnbondAll("cache");
    actual.Add(Missing());
    actual.Add(registry.GetAll<string>("cache").Count);
    var expected = await Published.Run("bond.mjs");
    Assert.Equal(expected, JsonSerializer.Serialize(actual, new JsonSerializerOptions
    {
      Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    }));
  }

  [Fact]
  public async Task PublishedStrictValidationAndReset()
  {
    var registry = new Bonds([]);
    List<object?> output = [];
    void Capture(Func<object?> call)
    {
      try { output.Add(call()); } catch (InvalidOperationException failure) { output.Add(failure.Message); }
    }
    void Validate() => Capture(() => { registry.ValidateBonds(); return null; });
    registry.Configure(strict: true, verbose: true);
    registry.ExpectBond("a"); registry.ExpectBond("b"); registry.ExpectBond("a");
    registry.Bond("b", "v", "named");
    Validate();
    Capture(() => { registry.Bond("b", "v2", "named"); return null; });
    registry.Bond("a", "first");
    Capture(() => { registry.Bond("a", "second"); return null; });
    Validate();
    registry.Bond("b", "ready");
    Validate();
    registry.Bond("a", null);
    output.AddRange([registry.IsBonded("a"), registry.Get<string>("a"), registry.IsBonded("b", "named")]);
    registry.Bond("a", "rebound");
    output.Add(registry.Get<string>("a"));
    registry.Bond("a", null);
    output.Add(registry.IsBonded("a"));
    registry.Bond("b", null, "empty");
    output.AddRange([registry.IsBonded("b", "empty"), registry.GetAll<object>("b").Select(p => new object[] { p.Key, p.Value }).ToArray()]);
    Capture(() => registry.Require<object>("b", "empty"));
    registry.Reset();
    output.AddRange([registry.Strict, registry.Verbose, registry.GetAll<object>("b").Count]);
    Validate();
    registry.UnexpectBond("b"); registry.UnexpectBond("a");
    Validate();
    registry.Configure(strict: false);
    registry.Bond("a", "");
    Capture(() => registry.Require<object>("a"));
    registry.Bond("a", "final");
    Capture(() => registry.Require<object>("a"));
    var expected = System.Text.Json.Nodes.JsonNode.Parse(await Published.Run("registry.mjs"));
    var observed = JsonSerializer.SerializeToNode(output);
    Assert.True(System.Text.Json.Nodes.JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }
}
