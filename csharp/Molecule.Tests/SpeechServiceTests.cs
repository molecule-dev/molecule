using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SpeechServiceTests
{
  sealed class Handler(JsonArray calls) : HttpMessageHandler
  {
    public int Position;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var call = calls[Position++]!;
      var headers = new JsonObject();
      foreach (var h in req.Headers) headers[h.Key] = h.Value.Single();
      JsonNode? body = null;
      if (req.Content is MultipartFormDataContent parts)
      {
        JsonArray form = [];
        foreach (var part in parts)
        {
          var info = part.Headers.ContentDisposition!;
          string name = info.Name!.Trim('"');
          JsonNode value = info.FileName == null ? await part.ReadAsStringAsync(cancel) : new JsonObject { ["name"] = info.FileName.Trim('"'), ["type"] = part.Headers.ContentType!.MediaType, ["data"] = Convert.ToBase64String(await part.ReadAsByteArrayAsync(cancel)) };
          form.Add(new JsonArray(name, value));
        }
        body = form;
      }
      else if (req.Content != null)
      {
        headers["Content-Type"] = req.Content.Headers.ContentType!.ToString();
        body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel));
      }
      var actual = JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, method = req.Method.Method, headers, body });
      Assert.True(JsonNode.DeepEquals(call["request"], actual), $"expected {call["request"]} got {actual}");
      var response = new HttpResponseMessage((HttpStatusCode)call["status"]!.GetValue<int>()) { Content = new StringContent(call["reply"]!.ToString()) };
      foreach (var field in call["headers"]!.AsObject())
      {
        if (field.Key == "content-type") response.Content.Headers.ContentType = new(field.Value!.ToString());
        else response.Headers.Add(field.Key, field.Value!.ToString());
      }
      return response;
    }
  }
  [Fact]
  public async Task PublishedSpeechAndStreams()
  {
    var cases = JsonNode.Parse(await Published.Run("speech-services.mjs"))!.AsArray();
    Assert.Equal(126, cases.Count);
    foreach (var item in cases)
    {
      var row = item!;
      var calls = row["calls"]!.AsArray();
      var handler = new Handler(calls);
      using var client = new HttpClient(handler);
      List<int> delays = [];
      Task Delay(int ms, CancellationToken cancel) { delays.Add(ms); return Task.CompletedTask; }
      var options = row["config"]!.Deserialize<SpeechServiceOptions>(JsonSerializerOptions.Web)!;
      ISpeech provider = row["eleven"]!.GetValue<bool>() ? new ElevenLabsSpeech(client, options, Delay) : new OpenAiSpeech(client, options, Delay);
      var input = row["input"]!.AsObject();
      try
      {
        JsonNode output;
        switch (row["op"]!.ToString())
        {
          case "synthesize":
          case "synthesizeSpeech":
            var (audio, contentType) = await provider.Synthesize(input);
            output = JsonSerializer.SerializeToNode(new { audio, contentType })!;
            break;
          case "transcribe": output = await provider.Transcribe([1, 2, 3], input); break;
          case "translate": output = await ((OpenAiSpeech)provider).Translate([1, 2, 3], input); break;
          case "synthesizeStream":
            using (var stream = new MemoryStream())
            {
              await foreach (var chunk in ((ElevenLabsSpeech)provider).SynthesizeStream(input)) stream.Write(chunk);
              output = Convert.ToBase64String(stream.ToArray());
            }
            break;
          case "listVoices": output = await ((ElevenLabsSpeech)provider).ListVoices(); break;
          default: throw new InvalidOperationException();
        }
        Assert.Null(row["error"]);
        Assert.True(JsonNode.DeepEquals(row["result"], output), $"expected {row["result"]} got {output}");
      }
      catch (InvalidOperationException e) { Assert.Equal(row["error"]?.ToString(), e.Message); }
      Assert.Equal(calls.Count, handler.Position);
      Assert.Equal(row["delays"]!.Deserialize<int[]>(), delays);
    }
  }
}
