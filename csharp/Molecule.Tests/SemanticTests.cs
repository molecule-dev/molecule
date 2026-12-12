using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SemanticTests
{
  private sealed class Embeddings(List<object> calls) : IModelEmbeddings
  {
    private static double[] Vector(string text) => text.StartsWith('a') ? [1, 0] : [0, 1];
    public Task<double[][]> EmbedDocuments(string[] documents) => Task.FromResult(documents.Select(Vector).ToArray());
    public Task<double[]> EmbedQuery(string query) => Task.FromResult(Vector(query));
    public Task<double[][]> Embed(string[] input, string model) { calls.Add(new { input, model }); return EmbedDocuments(input); }
    public Task<double[]> Embed(string input, string model) { calls.Add(new { input, model }); return EmbedQuery(input); }
  }
  [Fact]
  public async Task PublishedChromaSearch()
  {
    var prefix = "sem" + Guid.NewGuid().ToString("N") + "_";
    var expected = JsonNode.Parse(await Published.Run("semantic.mjs", prefix));
    using var client = new HttpClient { BaseAddress = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_CHROMA")!) };
    var vectors = new Chroma(client, prefix);
    var bonds = new Bonds([]);
    var search = new SemanticSearch(bonds);
    const string collection = "docs";
    var empty = await search.IndexDocuments(collection, []);
    List<object> calls = [];
    bonds.Bond("ai-embeddings", new Embeddings(calls));
    bonds.Bond("ai-vector-store", vectors);
    try
    {
      SemanticDocument[] docs = [new("a", "alpha", new() { ["tag"] = "one" }), new("b", "beta", new() { ["tag"] = "two" })];
      var first = await search.IndexDocuments(collection, docs);
      var second = await search.IndexDocuments(collection, [docs[1] with { Text = "bravo" }], "custom");
      var all = await search.Search(collection, "a");
      Assert.Equal(2, all.Length);
      var filtered = await search.Search(collection, "b", filter: [new("tag", "eq", "one")]);
      var scored = await search.Search(collection, "b", minScore: 0.4, model: "custom");
      var top = await search.Search(collection, "a", topK: 1);
      await search.RemoveDocuments(collection, ["a"]);
      var remaining = await search.Search(collection, "b");
      Assert.Equal("b", Assert.Single(remaining).Id);
      var actual = JsonSerializer.SerializeToNode(new { empty, first, second, all, filtered, scored, top, remaining, calls }, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
    finally { await vectors.DeleteCollectionAsync(collection); }
  }
}
