using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class HttpTests
{
  private sealed class Fixture(JsonNode trace) : HttpMessageHandler, IHttpClientFactory
  {
    private bool manual;
    public HttpClient CreateClient(string name)
    {
      manual = name == "molecule-http-manual";
      return new HttpClient(this, false);
    }
    public JsonNode? Sent;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Sent = JsonSerializer.SerializeToNode(new { target = req.RequestUri!.OriginalString, method = req.Method.Method, body = req.Content == null ? null : await req.Content.ReadAsStringAsync(cancel), type = req.Content?.Headers.ContentType?.ToString(), manual });
      int code = trace["status"]!.GetValue<int>();
      if (code == 0) await Task.Delay(Timeout.Infinite, cancel);
      var content = new ByteArrayContent(Encoding.UTF8.GetBytes(trace["content"]?.ToString() ?? ""));
      content.Headers.ContentType = new("application/json");
      content.Headers.ContentLength = trace["content"]?.ToString().Length ?? 0;
      var response = new HttpResponseMessage((HttpStatusCode)code) { ReasonPhrase = trace["statusText"]!.ToString(), Content = content };
      response.Headers.Add("x-test", "yes");
      return response;
    }
  }
  private sealed class Replacement : IHttpProvider
  {
    public Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default) => Task.FromResult(new HttpResult(200, "OK", new Dictionary<string, string>(), url, new(url)));
  }
  [Fact]
  public async Task PublishedClientRequestsAndFailures()
  {
    var expected = JsonNode.Parse(await Published.Run("http.mjs"))!;
    var traces = expected["traces"]!.AsArray();
    Assert.Equal(8, traces.Count);
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var api = services.GetRequiredService<HttpApi>();
    Assert.Equal(expected["before"]!.GetValue<bool>(), api.HasClient());
    foreach (var item in traces)
    {
      var trace = item!;
      using var fixture = new Fixture(trace);
      var client = new HttpApi(services.GetRequiredService<Bonds>(), fixture);
      var url = trace["url"]!.ToString();
      var body = trace["body"];
      var opts = trace["options"]!.AsObject();
      object result;
      try
      {
        result = await (trace["method"]!.ToString() switch
        {
          "get" => client.Get(url, opts),
          "post" => client.Post(url, body, opts),
          "put" => client.Put(url, body, opts),
          "patch" => client.Patch(url, body, opts),
          "del" => client.Del(url, opts),
          _ => client.Request(url, opts)
        });
      }
      catch (HttpFailure ex) { result = new { ex.Message, timeout = ex.IsTimeout, ex.Request, ex.Response }; }
      Assert.True(JsonNode.DeepEquals(trace["sent"], fixture.Sent), $"{trace["sent"]} != {fixture.Sent}");
      var actual = JsonSerializer.SerializeToNode(result, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(trace["result"], actual), $"{trace["result"]} != {actual}");
    }
    api.SetClient(new Replacement());
    Assert.Equal(expected["after"]!.GetValue<bool>(), api.HasClient());
    Assert.Equal(expected["replaced"]!.ToString(), (await api.Request("/new")).Data!.ToString());
  }
}
