using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class MinimaxImageTests
{
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var headers = new JsonObject { ["Content-Type"] = req.Content!.Headers.ContentType!.ToString(), ["Authorization"] = req.Headers.Authorization!.ToString() };
      Calls.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, method = req.Method.Method, headers, body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel)) }));
      return new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["reply"]!.ToString()) };
    }
  }
  [Fact]
  public async Task PublishedImageResponses()
  {
    var rows = JsonNode.Parse(await Published.Run("minimax-images.mjs"))!.AsArray();
    Assert.Equal(924, rows.Count);
    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-ai-image-generation-minimax"]));
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row);
      using var client = new HttpClient(handler);
      var api = new MinimaxImages(client, row["config"]!.Deserialize<MinimaxImageOptions>(JsonSerializerOptions.Web)!, secrets);
      var input = row["input"]!.AsObject();
      try
      {
        var output = row["op"]!.ToString() == "edit" ? await api.Edit(input) : await api.Generate(input);
        Assert.Null(row["error"]);
        Assert.True(JsonNode.DeepEquals(row["result"], output), $"expected {row["result"]} got {output}");
      }
      catch (MinimaxImageError e)
      {
        Assert.Equal(row["error"]?.ToString(), e.Message);
        Assert.Equal(row["errorStatus"]!.GetValue<int>(), e.Status);
        Assert.Equal(row["code"]?.ToString(), e.Code);
      }
      catch (ConfigNotConfiguredException e)
      {
        Assert.Equal(row["error"]?.ToString(), e.Message);
        Assert.Equal(row["errorStatus"]!.GetValue<int>(), e.StatusCode);
        Assert.Equal(row["key"]?.ToString(), e.ErrorKey);
      }
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"expected {row["calls"]} got {handler.Calls}");
    }
  }
}
