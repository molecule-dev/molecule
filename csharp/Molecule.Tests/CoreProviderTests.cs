using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class CoreProviderTests
{
  private static string?[] Failure(Action operation)
  {
    var error = Assert.Throws<InvalidOperationException>(operation);
    return [error.Message, error.InnerException?.Message];
  }

  [Fact]
  public async Task PublishedProviderExportsShareRegistryAndValidation()
  {
    var expected = JsonNode.Parse(await Published.Run("providers.mjs"))!;
    var registry = new Bonds([]);
    var results = new Dictionary<string, List<object?[]>>();
    foreach (var package in expected["results"]!.AsObject())
    {
      var api = registry.For<string>(package.Key);
      var rows = results[package.Key] = [];
      foreach (var slot in new string?[] { null, "worker" }.Take(api.Category == "code-sandbox" ? 2 : 1))
      {
        List<object?> row = [api.HasProvider(slot), api.GetProvider(slot), Failure(() => api.RequireProvider(slot))];
        var value = Guid.NewGuid().ToString();
        api.SetProvider(value, slot);
        row.Add(api.HasProvider(slot));
        row.Add(ReferenceEquals(api.RequireProvider(slot), value));
        row.Add(ReferenceEquals(registry.Get<string>(api.Category, slot), value));
        registry.Bond(api.Category, "second", slot);
        row.Add(api.GetProvider(slot));
        registry.Strict = true;
        row.Add(Failure(() => api.SetProvider(value, slot)));
        registry.Strict = false;
        row.Add(registry.Unbond(api.Category, slot));
        row.Add(api.HasProvider(slot));
        rows.Add(row.ToArray());
      }
    }
    registry.Bond("code-sandbox", "named", "worker");
    var validation = Failure(registry.ValidateBonds);
    Assert.Equal(10, results.Count);
    foreach (var row in results)
      Assert.True(JsonNode.DeepEquals(expected["results"]![row.Key], JsonSerializer.SerializeToNode(row.Value)), row.Key);
    Assert.Equal(expected["validation"]!.Deserialize<string?[]>(), validation);
  }
}
