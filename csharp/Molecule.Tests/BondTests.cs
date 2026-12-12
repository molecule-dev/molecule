using System.Diagnostics;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Tests;

public class BondTests
{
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
    using var node = Process.Start(new ProcessStartInfo("node")
    {
      ArgumentList = { Path.Combine(AppContext.BaseDirectory, "../../../../reference/bond.mjs") },
      RedirectStandardOutput = true
    })!;
    var expected = await node.StandardOutput.ReadToEndAsync();
    await node.WaitForExitAsync();
    Assert.Equal(0, node.ExitCode);
    Assert.Equal(expected.Trim(), JsonSerializer.Serialize(actual, new JsonSerializerOptions
    {
      Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    }));
  }
}
