using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Tests;

public class PineconeTests
{
  static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  sealed class Handler(string metric) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken cancel)
    {
      Assert.Equal("test-key", message.Headers.GetValues("Api-Key").Single());
      var url = message.RequestUri!;
      var body = message.Content == null ? null : JsonNode.Parse(await message.Content.ReadAsStringAsync(cancel));
      Calls.Add(new JsonObject { ["url"] = url.OriginalString, ["method"] = message.Method.Method, ["body"] = body, ["version"] = message.Headers.GetValues("X-Pinecone-Api-Version").Single() });
      JsonArray values = JsonNode.Parse("""[{"id":"a","values":[1,0],"score":0.2,"metadata":{"_content":"text","tag":1}},{"id":"b","values":[0,1],"score":0.9,"metadata":{"_content":"only"}},{"id":"c","values":[0.3,0.4],"score":0,"metadata":{}}]""")!.AsArray();
      object result = url.AbsolutePath switch
      {
        "/indexes" when message.Method == HttpMethod.Get => new { indexes = new[] { new { name = "mol-z" }, new { name = "other" }, new { name = "mol-a" } } },
        "/query" => new { matches = values },
        "/vectors/fetch" => new { vectors = values.ToDictionary(n => n!["id"]!.ToString()) },
        _ => new { host = "sample.svc.example.pinecone.io", metric = metric == "inner_product" ? "dotproduct" : metric, status = new { ready = true } }
      };
      return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(result) };
    }
  }
  [Fact]
  public async Task PublishedRequests()
  {
    var rows = JsonNode.Parse(await Published.Run("pinecone.mjs"))!.AsArray();
    Assert.Equal(3, rows.Count);
    foreach (var row in rows)
    {
      var name = row!["collection"]!.ToString(); var metric = row["metric"]!.ToString();
      var handler = new Handler(metric);
      using var http = new HttpClient(handler);
      var provider = new Pinecone(http, "test-key", waitUntilReady: false);
      await provider.CreateCollectionAsync(name, 2, metric);
      Assert.Equal(row["list"]!.Deserialize<string[]>(), await provider.ListCollectionsAsync());
      await provider.UpsertAsync(name, row["records"]!.Deserialize<VectorRecord[]>(Web)!);
      foreach (var query in row["queries"]!.AsArray())
      {
        var actual = await provider.QueryAsync(query!["options"]!.Deserialize<VectorQuery>(Web)!);
        Assert.True(JsonNode.DeepEquals(query["result"], JsonSerializer.SerializeToNode(actual, Web)));
      }
      Assert.True(JsonNode.DeepEquals(row["fetched"], JsonSerializer.SerializeToNode(await provider.FetchAsync(name, ["a", "b", "c"]), Web)));
      await provider.DeleteAsync(name, ["a", "b"]);
      await provider.UpsertAsync(name, []); await provider.DeleteAsync(name, []); Assert.Empty(await provider.FetchAsync(name, []));
      await provider.DeleteCollectionAsync(name);
      var calls = row["calls"]!.AsArray(); Assert.Equal(18, calls.Count);
      Assert.Equal(calls.Count, handler.Calls.Count);
      for (int i = 0; i < calls.Count; i++) Assert.True(JsonNode.DeepEquals(calls[i], handler.Calls[i]), $"Pinecone request {i} differs");
    }
  }
}
