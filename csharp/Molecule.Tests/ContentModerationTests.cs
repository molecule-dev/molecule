using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ContentModerationTests
{
  private sealed class Wire(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Requests.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, method = req.Method.Method, headers = new Dictionary<string, string> { { "authorization", req.Headers.Authorization!.ToString() }, { "content-type", req.Content!.Headers.ContentType!.ToString() } }, body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel)) }));
      var response = new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["text"]!.ToString()) };
      response.Headers.TryAddWithoutValidation("Retry-After", "2.2");
      return response;
    }
  }
  private sealed class Demo : IContentModeration
  {
    public string Name => "demo";
    public Task<JsonObject> Check(string content, JsonObject? options = null) => throw new NotSupportedException();
    public Task<JsonObject> CheckImage(byte[] image, JsonObject? options = null) => throw new NotSupportedException();
    public Task<JsonObject> Report(JsonObject input) => throw new NotSupportedException();
    public Task<JsonObject> GetReports(JsonObject? options = null) => throw new NotSupportedException();
    public Task ResolveReport(string id, JsonObject resolution) => throw new NotSupportedException();
  }
  [Fact]
  public async Task PublishedClassifiers()
  {
    var reference = JsonNode.Parse(await Published.Run("content-moderation.mjs"))!;
    var api = new ContentModeration(new Bonds([]));
    var trace = new JsonArray();
    static string? Read(Func<IContentClassifier?> call) { try { return call()?.Name; } catch (InvalidOperationException e) { return e.Message; } }
    void Snapshot() => trace.Add(JsonSerializer.SerializeToNode(new object?[] { api.HasProvider(), Read(api.GetProvider), Read(api.RequireProvider), api.HasClassifier(), Read(api.GetClassifier), Read(api.RequireClassifier) }));
    Snapshot(); api.SetProvider(new Demo()); Snapshot();
    var rows = reference["rows"]!.AsArray();
    Assert.Equal(148, rows.Count);
    foreach (var group in rows.GroupBy(r => r!["name"]!.ToString()))
    {
      foreach (var entry in group)
      {
        var row = entry!;
        var wire = new Wire(row);
        using var client = new HttpClient(wire);
        var key = row["apiKey"]!.ToString();
        const string root = "https://service.example/v1/";
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["OPENAI_API_KEY"] = key, ["MOLECULE_API_KEY"] = key, ["OPENAI_BASE_URL"] = root, ["MOLECULE_SERVICES_URL"] = root }).Build();
        api.SetClassifier(group.Key == "openai" ? new OpenAiClassifier(client, config) : new Hosted(client, config));
        var opts = row["options"]!.AsObject();
        var outcome = new JsonObject();
        try { outcome["result"] = row["image"]!.GetValue<bool>() ? await api.RequireClassifier().CheckImage([1, 2], opts) : await api.RequireClassifier().Check("sample", opts); }
        catch (HostedError e)
        {
          outcome["error"] = e.Message; outcome["status"] = e.Status;
          if (e.ErrorKey != null) outcome["errorKey"] = e.ErrorKey;
          if (e.RetryAfterSeconds != null) outcome["retryAfterSeconds"] = e.RetryAfterSeconds;
        }
        Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{group.Key} expected {row["outcome"]} got {outcome}");
        Assert.True(JsonNode.DeepEquals(row["requests"], wire.Requests), $"{group.Key} expected {row["requests"]} got {wire.Requests}");
      }
      Snapshot();
    }
    Assert.True(JsonNode.DeepEquals(reference["trace"], trace));
  }
}
