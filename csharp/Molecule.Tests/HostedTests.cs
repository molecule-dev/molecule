using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class HostedTests
{
  private sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Requests.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.ToString(), method = req.Method.Method, authorization = req.Headers.Authorization!.ToString(), contentType = req.Content!.Headers.ContentType!.ToString(), body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel)) }));
      return new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["text"]!.ToString()) };
    }
  }
  [Fact]
  public async Task PublishedHostedOperations()
  {
    var rows = JsonNode.Parse(await Published.Run("hosted.mjs"))!.AsArray();
    Assert.Equal(61, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var fixture = new Handler(row);
      using var client = new HttpClient(fixture);
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["MOLECULE_SERVICES_URL"] = "https://m.example/services///", ["MOLECULE_API_KEY"] = row["apiKey"]!.ToString() }).Build();
      var api = new Hosted(client, config);
      var args = row["args"]!.AsObject();
      var outcome = new JsonObject();
      async Task<object> Synthesize()
      {
        var (bytes, contentType) = await api.Synthesize(args);
        return new { audio = Convert.ToBase64String(bytes), contentType };
      }
      try
      {
        object result = row["operation"]!.ToString() switch
        {
          "decide" => await api.Decide(args),
          "synthesize" => await Synthesize(),
          "transcribe" => await api.Transcribe(Convert.FromBase64String(args["audio"]!.ToString()), args),
          "generate" => await api.Generate(args),
          "search" => await api.Search(args["query"]!.ToString(), args),
          "geocode" => await api.Geocode(args["address"]!.ToString()),
          "reverseGeocode" => await api.ReverseGeocode(args["lat"]!.GetValue<double>(), args["lng"]!.GetValue<double>()),
          _ => throw new NotSupportedException()
        };
        outcome["result"] = JsonSerializer.SerializeToNode(result, JsonSerializerOptions.Web);
      }
      catch (HostedError e)
      {
        outcome["error"] = e.Message;
        outcome["status"] = e.Status;
        if (e.ErrorKey != null) outcome["errorKey"] = e.ErrorKey;
      }
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{row["operation"]}: expected {row["outcome"]}, got {outcome}");
      Assert.True(JsonNode.DeepEquals(row["requests"], fixture.Requests), $"{row["operation"]}: expected {row["requests"]}, got {fixture.Requests}");
    }
  }
}
