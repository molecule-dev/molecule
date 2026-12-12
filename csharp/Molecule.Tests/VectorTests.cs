using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class VectorTests
{
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private static void Compare(JsonNode? reference, object actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual, Options);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, got {observed}");
  }
  [Fact]
  public async Task PublishedChromaMetrics()
  {
    var prefix = "contract" + Guid.NewGuid().ToString("N") + "_";
    var expected = JsonNode.Parse(await Published.Run("chroma.mjs", JsonSerializer.Serialize(new { prefix })))!;
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["injected:0"] = "@molecule/api-ai-vector-store-chroma",
      ["CHROMA_COLLECTION_PREFIX"] = prefix,
      ["CHROMA_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_CHROMA")
    }).Build();
    using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var store = services.GetRequiredService<Bonds>().Require<IVectorStore>("ai-vector-store");
    var records = expected["records"]!.Deserialize<VectorRecord[]>(Options)!;
    var ids = records.Select(record => record.Id).ToArray();
    Assert.Equal(3, expected["results"]!.AsArray().Count);
    foreach (var result in expected["results"]!.AsArray())
    {
      var name = result!["collection"]!.ToString();
      await store.CreateCollectionAsync(name, 2, result["metric"]!.ToString());
      try
      {
        Compare(result["list"], await store.ListCollectionsAsync());
        await store.UpsertAsync(name, records);
        Compare(result["fetch"], await store.FetchAsync(name, ids));
        foreach (var query in result["queries"]!.AsArray())
          Compare(query![1], await store.QueryAsync(query[0]!.Deserialize<VectorQuery>(Options)!));
        await store.DeleteAsync(name, ["east"]);
        Compare(result["remaining"], await store.FetchAsync(name, ids));
      }
      finally { await store.DeleteCollectionAsync(name); }
    }
  }
}
