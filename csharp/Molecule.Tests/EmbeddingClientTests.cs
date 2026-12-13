using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class EmbeddingClientTests
{
  sealed class Handler(JsonArray responses) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var step = responses[Requests.Count]!;
      var headers = new JsonObject { ["Content-Type"] = req.Content!.Headers.ContentType!.ToString() };
      foreach (var pair in req.Headers) headers[pair.Key] = pair.Value.Single();
      Requests.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.AbsoluteUri, method = req.Method.Method, headers, body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel)) }));
      int status = step["status"]!.GetValue<int>();
      if (status == 0) throw new HttpRequestException("offline");
      var result = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(step["text"]!.ToString()) };
      result.Headers.TryAddWithoutValidation("Retry-After", "0");
      return result;
    }
  }
  [Fact]
  public async Task PublishedEmbeddingRequests()
  {
    var rows = JsonNode.Parse(await Published.Run("embeddings.mjs"))!.AsArray();
    Assert.Equal(49, rows.Count(row => row!["vendor"]!.ToString() == "openai"));
    Assert.Equal(61, rows.Count(row => row!["vendor"]!.ToString() == "gemini"));
    foreach (var item in rows)
    {
      var row = item!;
      bool google = row["vendor"]!.ToString() == "gemini";
      var options = row["options"]!.Deserialize<EmbeddingOptions>(JsonSerializerOptions.Web)!;
      var args = row["params"]!;
      var inputs = args["input"] is JsonArray list ? list.Deserialize<string[]>()! : [args["input"]!.ToString()];
      var handler = new Handler(row["steps"]!.AsArray());
      using var client = new HttpClient(handler);
      var outcome = new JsonObject();
      try
      {
        EmbeddingClient provider = google ? new GeminiEmbeddings(client, options) : new OpenAiEmbeddings(client, options);
        object result = row["mode"]!.ToString() switch
        {
          "embedQuery" => await provider.EmbedQuery(inputs[0]),
          "embedDocuments" => await provider.EmbedDocuments(inputs),
          "content" => await ((GeminiEmbeddings)provider).EmbedContent([new(" <|image|> label <|audio|> <|video|>", new("image/png", Data: [0, 2, 255]), new("audio/mp3", "gs://bucket/track"), new("video/mp4", "gs://bucket/movie"))]),
          "emptyContent" => await ((GeminiEmbeddings)provider).EmbedContent([new("<|image|>")]),
          _ => await provider.EmbedBatch(inputs, args["model"]?.ToString(), args["dimensions"]?.GetValue<int>(), args["task"]?.ToString(), args["inputType"]?.ToString() ?? "document")
        };
        outcome["value"] = JsonSerializer.SerializeToNode(result, JsonSerializerOptions.Web);
      }
      catch (Exception e) when (e is EmbeddingError or ArgumentException or ConfigNotConfiguredException)
      {
        outcome["error"] = e.Message;
        if (e is EmbeddingError failure)
        {
          if (failure.Status != null) outcome["status"] = failure.Status;
          if (failure.Code != null) outcome["code"] = failure.Code;
        }
      }
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} received {outcome}");
      var requests = row["reqs"]!.AsArray();
      foreach (var expected in requests)
      {
        Assert.Equal("manual", expected!["redirect"]!.ToString());
        expected.AsObject().Remove("redirect");
      }
      Assert.True(JsonNode.DeepEquals(requests, handler.Requests), $"{rows.IndexOf(row)} expected {requests} got {handler.Requests}");
    }
    foreach (var vendor in new[] { "openai", "gemini" })
    {
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-ai-embeddings-" + vendor }).Build();
      var services = new ServiceCollection();
      services.AddSingleton<IConfiguration>(config);
      services.AddMolecule().AddProviders(config);
      await using var container = services.BuildServiceProvider();
      var registered = container.GetRequiredService<Bonds>().Require<IEmbeddingProvider>("ai-embeddings");
      Assert.IsType(vendor == "openai" ? typeof(OpenAiEmbeddings) : typeof(GeminiEmbeddings), registered);
      Assert.Empty(await registered.EmbedDocuments([]));
      var handler = container.GetRequiredService<IHttpMessageHandlerFactory>().CreateHandler("molecule-http-manual");
      while (handler is DelegatingHandler d) handler = d.InnerHandler!;
      Assert.False(Assert.IsType<HttpClientHandler>(handler).AllowAutoRedirect);
    }
  }
}
