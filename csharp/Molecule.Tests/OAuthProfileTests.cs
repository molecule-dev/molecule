using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class OAuthProfileTests
{
  private sealed class Wire(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Equal(Requests.Count == 0 ? HttpMethod.Post : HttpMethod.Get, req.Method);
      var headers = new JsonObject();
      foreach (var pair in req.Headers) headers[pair.Key.ToLowerInvariant()] = string.Join(", ", pair.Value);
      var observed = new JsonObject { ["url"] = req.RequestUri!.OriginalString, ["options"] = new JsonObject { ["headers"] = headers } };
      if (req.Content != null)
      {
        headers["content-type"] = req.Content.Headers.ContentType!.ToString();
        observed["body"] = await req.Content.ReadAsStringAsync(cancel);
      }
      var payload = row[Requests.Count switch { 0 => "token", 1 => "user", _ => "emails" }]!;
      Requests.Add(observed);
      return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json") };
    }
  }
  [Fact]
  public async Task PublishedProfiles()
  {
    var rows = JsonNode.Parse(await Published.Run("oauth-verify.mjs"))!.AsArray();
    Assert.Equal(112, rows.Count);
    foreach (var entry in rows)
    {
      var row = entry!;
      var name = row["name"]!.ToString();
      var prefix = "OAUTH_" + name.ToUpperInvariant() + "_";
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { [prefix + "CLIENT_ID"] = "fixture id", [prefix + "CLIENT_SECRET"] = "test&value" }).Build();
      var wire = new Wire(row);
      using var client = new HttpClient(wire);
      var api = new OAuthProfile(name, config, client);
      var observed = new JsonObject();
      try { observed["result"] = await api.Verify("code+1", "verifier", "https://app.example/callback"); }
      catch (InvalidOperationException e) { observed["error"] = e.Message; }
      Assert.True(JsonNode.DeepEquals(row["outcome"], observed), $"{name} expected {row["outcome"]} got {observed}");
      var requests = row["requests"]!.AsArray();
      foreach (var request in requests)
      {
        var options = request!["options"]!.AsObject();
        Assert.Equal("error", options["redirect"]!.ToString());
        Assert.Equal(15000, options["timeout"]!.GetValue<int>());
        options.Remove("redirect"); options.Remove("timeout");
      }
      Assert.True(JsonNode.DeepEquals(requests, wire.Requests), $"{name} expected {requests} got {wire.Requests}");
    }
  }
}
