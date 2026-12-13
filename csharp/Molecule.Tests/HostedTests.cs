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
      var response = new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = new StringContent(row["text"]!.ToString()) };
      if ((int)response.StatusCode == 429) response.Headers.TryAddWithoutValidation("Retry-After", "3.2");
      return response;
    }
  }
  [Fact]
  public async Task PublishedHostedOperations()
  {
    var rows = JsonNode.Parse(await Published.Run("hosted.mjs"))!.AsArray();
    Assert.Equal(199, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var fixture = new Handler(row);
      using var client = new HttpClient(fixture);
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["MOLECULE_SERVICES_URL"] = "https://m.example/services///", ["MOLECULE_API_KEY"] = row["apiKey"]!.ToString() }).Build();
      var api = new Hosted(client, config);
      var args = row["args"]!.AsObject();
      var outcome = new JsonObject();
      var image = new ImageApi(new Bonds([]));
      image.SetProvider(api);
      byte[] bytes = [1, 2];
      var opts = args["options"]?.AsObject();
      async Task<object> Synthesize()
      {
        var (bytes, contentType) = await api.Synthesize(args);
        return new { audio = Convert.ToBase64String(bytes), contentType };
      }
      try
      {
        object result = row["operation"]!.ToString() switch
        {
          "embed" => await api.EmbedBatch(args["input"] is JsonArray values ? values.Deserialize<string[]>()! : [args["input"]!.ToString()], args["model"]?.ToString() ?? "text-embedding-3-small", args["dimensions"]?.GetValue<int>()),
          "recognize" => await api.Recognize(Convert.FromBase64String(args["data"]!.ToString()), args["mimeType"]!.ToString(), opts?["language"]?.ToString()),
          "extract" when row["service"]!.ToString() == "document-text" => await ((Molecule.Core.Delegates.IDocumentTextProvider)api).Extract(args.Deserialize<JsonElement>(), opts?.Deserialize<JsonElement>()),
          "summarize" => await api.Summarize(args),
          "fetch" => await api.Fetch(args["source"]!.Deserialize<JsonElement>(), opts?.Deserialize<JsonElement>()),
          "extract" => await api.Extract(args["source"]!.Deserialize<JsonElement>(), opts?.Deserialize<JsonElement>()),
          "capture" => await api.Capture(args["source"]!.Deserialize<JsonElement>(), opts?.Deserialize<JsonElement>()),
          "captureWithMeta" => await api.CaptureWithMeta(args["source"]!.Deserialize<JsonElement>(), opts?.Deserialize<JsonElement>()),
          "transform" => await api.Transform(bytes, args["ops"]!.AsArray()),
          "resize" => await image.Resize(bytes, opts!),
          "crop" => await image.Crop(bytes, opts!),
          "convert" => await image.ConvertFormat(bytes, "jpeg", 65),
          "thumbnail" => await image.Thumbnail(bytes, 64),
          "optimize" => await image.Optimize(bytes, opts),
          "rotate" => await image.Rotate(bytes, opts!),
          "flip" => await image.Flip(bytes),
          "flop" => await image.Flop(bytes),
          "getMetadata" => await image.GetMetadata(bytes),
          "decide" => await api.Decide(args),
          "synthesize" => await Synthesize(),
          "transcribe" => await api.Transcribe(Convert.FromBase64String(args["audio"]!.ToString()), args),
          "generate" => await api.Generate(args),
          "probe" => await api.Probe(args),
          "scheduleMonitor" => await api.ScheduleMonitor(args),
          "listMonitors" => await api.ListMonitors(),
          "monitorHistory" => await api.MonitorHistory(args["id"]!.ToString(), args["limit"]?.GetValue<int>() ?? 100),
          "removeMonitor" => await api.RemoveMonitor(args["id"]!.ToString()),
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
        if (e.RetryAfterSeconds != null) outcome["retryAfterSeconds"] = e.RetryAfterSeconds;
        if (e.ErrorKey != null) outcome["errorKey"] = e.ErrorKey;
      }
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{row["operation"]}: expected {row["outcome"]}, got {outcome}");
      Assert.True(JsonNode.DeepEquals(row["requests"], fixture.Requests), $"{row["operation"]}: expected {row["requests"]}, got {fixture.Requests}");
    }
  }
}
