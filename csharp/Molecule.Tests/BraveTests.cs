using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class BraveTests
{
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Equal(HttpMethod.Get, req.Method);
      var headers = req.Headers.ToDictionary(h => h.Key, h => h.Value.Single());
      Calls.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, headers }));
      return Task.FromResult(new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["body"]!.ToString()) });
    }
  }
  [Fact]
  public async Task PublishedSearchRequests()
  {
    var rows = JsonNode.Parse(await Published.Run("brave.mjs"))!.AsArray();
    Assert.Equal(90, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row);
      using var client = new HttpClient(handler);
      var provider = new BraveSearch(client, row["opts"]!.Deserialize<BraveOptions>(JsonSerializerOptions.Web)!);
      var outcome = new JsonObject();
      try { outcome["result"] = await provider.Search(row["query"]!.ToString(), row["options"]!.AsObject()); }
      catch (BraveWebSearchError error) { outcome["error"] = error.Message; outcome["status"] = error.Status; }
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"expected {row["calls"]} got {handler.Calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"expected {row["outcome"]} got {outcome}");
    }
  }
}
