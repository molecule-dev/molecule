using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class RagTests
{
  private sealed class Embeddings : IEmbeddingProvider
  {
    public Task<double[][]> EmbedDocuments(string[] docs) => Task.FromResult(docs.Select((_, i) => i == 0 ? new double[] { 1, 0 } : new double[] { 0, 1 }).ToArray());
    public Task<double[]> EmbedQuery(string query) => Task.FromResult(new double[] { 1, 0 });
  }
  private sealed class Chat(List<JsonObject> calls) : IChatProvider
  {
    public string Name => "fixture";
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      calls.Add(options);
      await Task.Yield();
      yield return new JsonObject { ["type"] = "text", ["content"] = "answer" };
      yield return new JsonObject { ["type"] = "usage" };
    }
  }
  [Fact]
  public async Task PublishedChunkingAndLiveRetrieval()
  {
    var prefix = "rag" + Guid.NewGuid().ToString("N") + "_";
    var expected = JsonNode.Parse(await Published.Run("rag.mjs", prefix))!.AsObject();
    var chunks = expected["chunks"]!.AsArray();
    Assert.Equal(72, chunks.Count);
    foreach (var sample in chunks)
    {
      var options = sample![1]!.Deserialize<ChunkOptions>(JsonSerializerOptions.Web);
      Assert.Equal(sample[2]!.Deserialize<string[]>(), AiPipelines.ChunkText(sample[0]!.ToString(), options));
    }
    expected.Remove("chunks");
    using var client = new HttpClient { BaseAddress = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_CHROMA")!) };
    var vectors = new Chroma(client, prefix);
    var bonds = new Bonds([]);
    List<JsonObject> calls = [];
    bonds.Bond("ai", new Chat(calls));
    bonds.Bond("ai-vector-store", vectors);
    bonds.Bond("ai-embeddings", new Embeddings());
    var api = new AiPipelines(new ChatProviders(bonds), bonds);
    const string collection = "notes";
    await vectors.CreateCollectionAsync(collection, 2);
    try
    {
      var ids = await api.IndexDocument(collection, "doc", "alpha beta gamma", new JsonObject { ["tag"] = "sample" }, new(10, 0));
      var answer = await api.AnswerQuestion(collection, "what?", 2);
      Assert.Equal(2, answer.Sources.Length);
      var custom = await api.AnswerQuestion(collection, "what?", 2, promptTemplate: "{{QUESTION}} -> {{CONTEXT}}", model: "fixture", temperature: 0.1);
      await api.DeleteDocument(collection, "doc", 3);
      var empty = await api.AnswerQuestion(collection, "what?", 2);
      Assert.Empty(empty.Sources);
      var observed = JsonSerializer.SerializeToNode(new { ids, answer, custom, empty, calls }, new JsonSerializerOptions(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull });
      Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
    }
    finally { await vectors.DeleteCollectionAsync(collection); }
  }
}
