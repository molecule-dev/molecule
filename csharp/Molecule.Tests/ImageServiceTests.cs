using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ImageServiceTests
{
  sealed class Handler(JsonArray calls) : HttpMessageHandler
  {
    public int Position;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var call = calls[Position++]!;
      var headers = new JsonObject();
      foreach (var h in req.Headers) headers[h.Key] = h.Value.Single();
      JsonNode body;
      if (req.Content is MultipartFormDataContent parts)
      {
        body = new JsonObject();
        foreach (var part in parts)
        {
          var info = part.Headers.ContentDisposition!;
          string name = info.Name!.Trim('"');
          if (info.FileName == null) body[name] = await part.ReadAsStringAsync(cancel);
          else body[name] = new JsonObject { ["name"] = info.FileName.Trim('"'), ["type"] = part.Headers.ContentType!.MediaType, ["data"] = Convert.ToBase64String(await part.ReadAsByteArrayAsync(cancel)) };
        }
      }
      else
      {
        headers["Content-Type"] = req.Content!.Headers.ContentType!.ToString();
        body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel))!;
      }
      var actual = JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, method = req.Method.Method, headers, body });
      Assert.True(JsonNode.DeepEquals(call["request"], actual), $"expected {call["request"]} got {actual}");
      var response = new HttpResponseMessage((HttpStatusCode)call["status"]!.GetValue<int>()) { Content = new StringContent(call["reply"]!.ToString()), ReasonPhrase = "fixture" };
      foreach (var field in call["headers"]!.AsObject())
      {
        if (field.Key == "content-type") response.Content.Headers.ContentType = new(field.Value!.ToString());
        else response.Headers.Add(field.Key, field.Value!.ToString());
      }
      return response;
    }
  }
  [Fact]
  public async Task PublishedImagesAndMultipart()
  {
    var cases = JsonNode.Parse(await Published.Run("image-services.mjs"))!.AsArray();
    Assert.Equal(220, cases.Count);
    foreach (var item in cases)
    {
      var row = item!;
      var calls = row["calls"]!.AsArray();
      var handler = new Handler(calls);
      using var client = new HttpClient(handler);
      List<int> delays = [];
      Task Delay(int ms, CancellationToken cancel) { delays.Add(ms); return Task.CompletedTask; }
      var options = row["config"]!.Deserialize<ImageServiceOptions>(JsonSerializerOptions.Web)!;
      ImageService provider = row["stable"]!.GetValue<bool>() ? new StabilityImages(client, options, Delay) : new OpenAiImages(client, options, Delay);
      var input = row["input"]!.AsObject();
      try
      {
        var output = row["op"]!.ToString() switch
        {
          "generate" => await provider.Generate(input),
          "edit" => await ((OpenAiImages)provider).Edit(input),
          "imageToImage" => await ((StabilityImages)provider).ImageToImage(input),
          "upscale" => await ((StabilityImages)provider).Upscale(input),
          _ => throw new InvalidOperationException()
        };
        Assert.Null(row["error"]);
        Assert.True(JsonNode.DeepEquals(row["result"], output), $"expected {row["result"]} got {output}");
      }
      catch (InvalidOperationException e) { Assert.Equal(row["error"]?.ToString(), e.Message); }
      Assert.Equal(calls.Count, handler.Position);
      Assert.Equal(row["delays"]!.Deserialize<int[]>(), delays);
    }
  }
}
