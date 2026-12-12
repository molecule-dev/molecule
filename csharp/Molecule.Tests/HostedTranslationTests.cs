using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Molecule.Core;

namespace Molecule.Tests;

public class HostedTranslationTests
{
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var headers = new JsonObject { ["Content-Type"] = req.Content!.Headers.ContentType!.ToString(), ["Authorization"] = req.Headers.Authorization!.ToString() };
      Requests.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.ToString(), method = req.Method.Method, headers, body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel)) }));
      return new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["reply"]!.ToString()) };
    }
  }
  [Fact]
  public async Task PublishedTranslationRequests()
  {
    var expected = JsonNode.Parse(await Published.Run("hosted-translation.mjs"))!;
    var rows = expected["rows"]!.AsArray();
    Assert.Equal(50, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row);
      using var client = new HttpClient(handler);
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["MOLECULE_SERVICES_URL"] = row["servicesUrl"]!.ToString(), ["MOLECULE_API_KEY"] = row["apiKey"]!.ToString() }).Build();
      if (row["error"] != null)
      {
        Assert.Equal(row["error"]!.ToString(), Assert.Throws<ArgumentException>(() => new Hosted(client, config)).Message);
        Assert.Empty(handler.Requests);
        continue;
      }
      var provider = new Hosted(client, config);
      Assert.True(JsonNode.DeepEquals(expected["languages"], provider.GetSupportedLanguages()));
      Assert.Equal(2, row["results"]!.AsArray().Count);
      foreach (var result in row["results"]!.AsArray())
      {
        var input = result!["input"]!;
        var actual = new JsonObject { ["input"] = input.DeepClone() };
        try { actual["value"] = await provider.Translate(input.AsObject()); }
        catch (HostedError e)
        {
          actual["error"] = e.Message; actual["status"] = e.Status;
          if (e.ErrorKey != null) actual["errorKey"] = e.ErrorKey;
        }
        catch (GenerationException e) { actual["error"] = e.Message; actual["errorKey"] = e.ErrorKey; }
        actual["usage"] = provider.GetUsage().CharacterCount;
        Assert.True(JsonNode.DeepEquals(result, actual), $"expected {result} got {actual}");
      }
      Assert.True(JsonNode.DeepEquals(row["requests"], handler.Requests), $"expected {row["requests"]} got {handler.Requests}");
    }
  }
}
