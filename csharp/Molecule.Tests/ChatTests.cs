using System.Net;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Molecule.Api;

namespace Molecule.Tests;

public sealed class ChatTests
{
  private sealed class Fixture(JsonNode sample) : HttpMessageHandler
  {
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      var expected = sample["request"]!;
      Assert.Equal(HttpMethod.Post, request.Method);
      Assert.Equal(expected["url"]!.ToString(), request.RequestUri!.ToString());
      Assert.Equal(expected["id"]!.ToString(), Assert.Single(request.Headers.GetValues("X-Mol-Request-Id")));
      Assert.Equal("Bearer fixture", request.Headers.Authorization?.ToString());
      var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancel));
      Assert.True(JsonNode.DeepEquals(expected["body"], body));
      var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(sample["payload"]!.ToString()) };
      response.Headers.Add("x-request-id", "trace");
      return response;
    }
  }

  [Fact]
  public async Task PublishedChatCompletions()
  {
    var samples = JsonNode.Parse(await Published.Run("chat.mjs"))!.AsArray();
    Assert.Equal(14, samples.Count);
    foreach (var sample in samples)
    {
      using var client = new HttpClient(new Fixture(sample!));
      var name = sample!["name"]!.ToString();
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { [name + "_API_KEY"] = "fixture", [name + "_BASE_URL"] = "http://127.0.0.1:39999" }).Build();
      var provider = new ChatCompletions(client, config, name);
      var events = new JsonArray();
      await foreach (var item in provider.ChatAsync(sample!["options"]!.AsObject())) events.Add(item);
      Assert.True(JsonNode.DeepEquals(sample["events"], events));
    }
  }
}
