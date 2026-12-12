using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public sealed class DecisionTests
{
  private sealed class Fixture(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      var status = row["codes"]![Requests.Count]!.GetValue<int>();
      var headers = new Dictionary<string, string> { { "content-type", request.Content!.Headers.ContentType!.ToString() } };
      foreach (var pair in request.Headers) headers[pair.Key.ToLowerInvariant()] = pair.Value.Single();
      Requests.Add(JsonSerializer.SerializeToNode(new { url = request.RequestUri!.ToString(), method = request.Method.Method, headers, body = JsonNode.Parse(await request.Content.ReadAsStringAsync(cancel)) }));
      var response = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(row["response"]!.ToJsonString()) };
      response.Headers.TryAddWithoutValidation("retry-after", "0.001");
      return response;
    }
  }
  [Fact]
  public async Task PublishedSystemOneContracts()
  {
    var groups = JsonNode.Parse(await Published.Run("decisions.mjs"))!.AsArray();
    Assert.Equal(Decisions.Defaults.Keys.Order(), groups.Select(g => g!["name"]!.ToString()).Order());
    foreach (var group in groups)
    {
      var name = group!["name"]!.ToString();
      var rows = group["rows"]!.AsArray();
      Assert.Equal(24, rows.Count);
      for (int index = 0; index < rows.Count; index++)
      {
        var row = rows[index]!;
        var fixture = new Fixture(row);
        using var http = new HttpClient(fixture);
        var provider = new Decisions(http, name, new ConfigurationBuilder().Build(), "https://decision.example///", "contract", headers: () => Task.FromResult<IReadOnlyDictionary<string, string>>(new Dictionary<string, string> { { "x-test", "yes" } }));
        var outcome = new JsonObject();
        try { outcome["result"] = await provider.Decide(row["input"]!.AsObject()); }
        catch (Exception e) when (e is HttpRequestException or ArgumentException or InvalidDataException)
        {
          outcome["error"] = e.Message;
          if (e is HttpRequestException { StatusCode: { } status }) outcome["status"] = (int)status;
        }
        Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{name} {index}: expected {row["outcome"]}, got {outcome}");
        Assert.True(JsonNode.DeepEquals(row["requests"], fixture.Requests), $"{name} {index}: expected {row["requests"]}, got {fixture.Requests}");
      }
    }
  }
}
