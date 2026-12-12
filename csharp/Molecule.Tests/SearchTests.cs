using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public sealed class SearchTests
{
  private static void Compare(JsonNode? reference, object? actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, got {observed}");
  }
  [Fact]
  public async Task PublishedLiveSearch()
  {
    foreach (var name in new[] { "typesense", "meilisearch" })
    {
      var index = "contract" + Guid.NewGuid().ToString("N");
      var fixture = JsonNode.Parse(await Published.Run("search.mjs", JsonSerializer.Serialize(new { name, index })))!;
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        ["injected:0"] = "@molecule/api-search-" + name,
        ["TYPESENSE_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_TYPESENSE"),
        ["TYPESENSE_API_KEY"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_TYPESENSE_KEY"),
        ["MEILISEARCH_URL"] = Environment.GetEnvironmentVariable("MOLECULE_TEST_MEILISEARCH")
      }).Build();
      using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
      var search = services.GetRequiredService<SearchApi>();
      var expected = fixture["result"]!;
      var schema = fixture["schema"]!.Deserialize<JsonElement>();
      var docs = fixture["docs"]!.Deserialize<JsonElement[]>()!;
      await search.CreateIndex(index, schema);
      try
      {
        await search.CreateIndex(index, schema);
        Compare(expected["empty"], await search.BulkIndex(index, []));
        Compare(expected["bulk"], await search.BulkIndex(index, docs));
        var cases = expected["queries"]!.AsArray();
        Assert.Equal(6, cases.Count);
        foreach (var row in cases)
        {
          var result = JsonSerializer.SerializeToNode(await search.Search(index, row![0]!.Deserialize<JsonElement>()))!.AsObject();
          Assert.True(result["processingTimeMs"]!.GetValue<long>() >= 0);
          Assert.True(result.Remove("processingTimeMs"));
          Compare(row[1], result);
        }
        Compare(expected["suggest"], await search.Suggest(index, "lun", JsonSerializer.SerializeToElement(new { fields = new[] { "title" }, limit = 1, fuzzy = true })));
        Compare(expected["doc"], await search.GetDocument(index, "one"));
        await search.DeleteDocument(index, "one");
        Compare(expected["after"], await search.GetDocument(index, "one"));
        await search.Index(index, "one", docs[0].GetProperty("document"));
        Compare(expected["doc"], await search.GetDocument(index, "one"));
        foreach (var row in expected["errors"]!.AsArray())
        {
          var error = await Assert.ThrowsAsync<ArgumentException>(() => search.Search(index, row![0]!.Deserialize<JsonElement>()));
          Assert.Equal(row![1]!.ToString(), error.Message);
        }
      }
      finally { await search.DeleteIndex(index); }
    }
  }
}
