using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class LanguageTaskTests
{
  sealed class Embeddings(JsonArray calls) : IModelEmbeddings
  {
    static double[] Vector(string text) => text.StartsWith('a') ? [1, 0] : [0, 1];
    public Task<double[][]> EmbedDocuments(string[] docs) => Task.FromResult(docs.Select(Vector).ToArray());
    public Task<double[]> EmbedQuery(string query) => Task.FromResult(Vector(query));
    public Task<double[][]> Embed(string[] input, string model) { calls.Add(JsonSerializer.SerializeToNode(new { input, model })); return EmbedDocuments(input); }
    public Task<double[]> Embed(string input, string model) { calls.Add(JsonSerializer.SerializeToNode(new { input, model })); return EmbedQuery(input); }
  }
  sealed class Chat(string name, JsonArray calls) : IChatProvider
  {
    public string Name => name;
    public JsonArray Events = [];
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      calls.Add(JsonSerializer.SerializeToNode(new { name, options }));
      await Task.Yield();
      foreach (var item in Events)
      {
        cancel.ThrowIfCancellationRequested();
        yield return item!.AsObject();
      }
    }
  }
  [Fact]
  public async Task PublishedLanguageProviders()
  {
    var rows = JsonNode.Parse(await Published.Run("language-tasks.mjs"))!.AsArray();
    Assert.Equal(56, rows.Count);
    var bonds = new Bonds([]);
    var calls = new JsonArray();
    bonds.Bond("ai-embeddings", new Embeddings(calls));
    bonds.Bond("ai-vector-store", new MemoryVectors());
    var search = new SemanticSearch(bonds);
    var chat = new ChatProviders(bonds);
    var primary = new Chat("default", calls);
    var named = new Chat("named", calls);
    chat.SetProvider(primary); chat.SetProvider("named", named); chat.SetProvider(primary);
    foreach (var item in rows)
    {
      calls.Clear();
      var row = item!;
      primary.Events = named.Events = row["events"]!.AsArray();
      var cfg = row["config"]!;
      var tasks = new LanguageTasks(chat, search, cfg["aiProvider"]?.ToString(), cfg["model"]?.ToString(), cfg["temperature"]?.GetValue<double>());
      var input = row["input"]!.AsObject();
      var outcome = new JsonObject();
      try
      {
        switch (row["op"]!.ToString())
        {
          case "ingest":
            var indexed = await tasks.Ingest(input["collection"]!.ToString(), input["documents"]!.Deserialize<SemanticDocument[]>(JsonSerializerOptions.Web)!, input["model"]?.ToString());
            outcome["value"] = JsonSerializer.SerializeToNode(indexed, JsonSerializerOptions.Web); break;
          case "remove": await tasks.Remove(input["collection"]!.ToString(), input["ids"]!.Deserialize<string[]>()!); break;
          case "query": outcome["value"] = await tasks.Query(input); break;
          case "decide": outcome["value"] = await tasks.Decide(input); break;
          case "classify": outcome["value"] = await tasks.Classify(input); break;
          default: throw new InvalidOperationException();
        }
      }
      catch (GenerationException e)
      {
        outcome["error"] = e.Message;
        if (e.ErrorKey != null) outcome["errorKey"] = e.ErrorKey;
      }
      Assert.True(JsonNode.DeepEquals(row["calls"], calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} got {outcome}");
    }
  }
}
