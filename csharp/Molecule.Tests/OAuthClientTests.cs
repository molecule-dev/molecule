using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public class OAuthClientTests
{
  private sealed class Wire(JsonNode row) : HttpMessageHandler
  {
    public JsonObject? Request;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Null(Request);
      var headers = new JsonObject();
      foreach (var pair in req.Headers) headers[pair.Key.ToLowerInvariant()] = string.Join(", ", pair.Value);
      Request = new JsonObject { ["method"] = req.Method.Method, ["url"] = req.RequestUri!.OriginalString, ["headers"] = headers };
      if (req.Content != null)
      {
        headers["content-type"] = req.Content.Headers.ContentType!.ToString();
        Request["body"] = await req.Content.ReadAsStringAsync(cancel);
      }
      return new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["text"]!.ToString(), Encoding.UTF8, row["type"]!.ToString()) };
    }
  }
  [Fact]
  public async Task PublishedClientRequests()
  {
    var rows = JsonNode.Parse(await Published.Run("oauth-client.mjs"))!.AsArray();
    Assert.Equal(92, rows.Count);
    foreach (var entry in rows)
    {
      var row = entry!;
      var wire = new Wire(row);
      using var client = new HttpClient(wire);
      var api = new OauthClientApi(new Bonds([]));
      api.SetProvider(new OAuthClient(client, new TotpTests.Clock(), clientAuthMethod: row["auth"]!.ToString()));
      var args = row["args"]!.Deserialize<JsonElement[]>()!;
      var output = new JsonObject();
      var op = row["method"]!.ToString();
      try
      {
        var config = args[0];
        var value = args.Length > 1 ? args[1].ToString() : "";
        JsonElement? opts = args.Length > 2 ? args[2] : null;
        switch (op)
        {
          case "getAuthorizationUrl": output["result"] = api.GetAuthorizationUrl(config, args.Length > 1 ? args[1] : null); break;
          case "getToken": output["result"] = JsonSerializer.SerializeToNode(await api.GetToken(config, value, opts)); break;
          case "refreshToken": output["result"] = JsonSerializer.SerializeToNode(await api.RefreshToken(config, value)); break;
          case "request": output["result"] = JsonSerializer.SerializeToNode(await api.Request(config, value, opts)); break;
          case "revokeToken": await api.RevokeToken(config, value); break;
          default: throw new NotSupportedException();
        }
      }
      catch (Exception e) when (e is ArgumentException or InvalidOperationException) { output["error"] = e.Message; }
      Assert.True(JsonNode.DeepEquals(row["outcome"], output), $"{op} expected {row["outcome"]} got {output}");
      Assert.True(JsonNode.DeepEquals(row["request"], wire.Request), $"{op} expected {row["request"]} got {wire.Request}");
    }
  }
}
