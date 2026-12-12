using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CloudTranslationTests
{
  sealed class Handler(JsonArray calls) : HttpMessageHandler
  {
    public int Position;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var call = calls[Position++]!;
      var headers = new JsonObject();
      foreach (var h in req.Headers) headers[h.Key] = h.Value.Single();
      if (req.Content != null) headers["Content-Type"] = req.Content.Headers.ContentType!.ToString();
      var request = JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, method = req.Method.Method, headers, body = req.Content == null ? null : JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel)) });
      Assert.True(JsonNode.DeepEquals(call["request"], request), $"expected {call["request"]} got {request}");
      var response = new HttpResponseMessage((HttpStatusCode)call["status"]!.GetValue<int>()) { Content = new StringContent(call["reply"]!.ToString()) };
      if (call["retry"] is { } value) response.Headers.Add("Retry-After", value.ToString());
      return response;
    }
  }
  [Fact]
  public async Task PublishedTranslationAndUsage()
  {
    var cases = JsonNode.Parse(await Published.Run("cloud-translation.mjs"))!.AsArray();
    Assert.Equal(153, cases.Count);
    foreach (var item in cases)
    {
      var row = item!;
      bool google = row["google"]!.GetValue<bool>();
      var calls = row["calls"]!.AsArray();
      var handler = new Handler(calls);
      using var client = new HttpClient(handler);
      List<int> delays = [];
      ILanguageTranslation api = new CloudTranslation(client, google, row["config"]!.Deserialize<TranslationServiceOptions>(JsonSerializerOptions.Web)!, (ms, _) => { delays.Add(ms); return Task.CompletedTask; });
      try
      {
        JsonNode result;
        switch (row["op"]!.ToString())
        {
          case "languages": result = await api.GetSupportedLanguagesAsync(row["type"]?.ToString()); break;
          case "usage": var (characterCount, characterLimit) = await api.GetUsageAsync(); result = JsonSerializer.SerializeToNode(new { characterCount, characterLimit })!; break;
          default: result = await api.Translate(row["input"]!.AsObject()); break;
        }
        Assert.Null(row["error"]);
        Assert.True(JsonNode.DeepEquals(row["result"], result), $"expected {row["result"]} got {result}");
      }
      catch (TranslationServiceError e)
      {
        Assert.Equal(row["error"]!.ToString(), e.Message);
        Assert.Equal(row["status"]!.GetValue<int>(), e.Status);
      }
      Assert.Equal(calls.Count, handler.Position);
      Assert.Equal(row["delays"]!.Deserialize<int[]>(), delays);
      if (google) Assert.Equal((row["characters"]!.GetValue<long>(), double.PositiveInfinity), await api.GetUsageAsync());
    }
  }
}
