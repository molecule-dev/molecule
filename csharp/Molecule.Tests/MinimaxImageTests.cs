using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class MinimaxImageTests
{
  private sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Calls { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var headers = new JsonObject
      {
        ["Content-Type"] = req.Content!.Headers.ContentType!.ToString(),
        ["Authorization"] = req.Headers.Authorization!.ToString()
      };
      Calls.Add(JsonSerializer.SerializeToNode(new
      {
        url = req.RequestUri!.OriginalString,
        method = req.Method.Method,
        headers,
        body = JsonNode.Parse(await req.Content.ReadAsStringAsync(cancel))
      }));
      return new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>())
      {
        Content = new StringContent(row["reply"]!.ToString())
      };
    }
  }

  private sealed class DelegateHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> fn) : HttpMessageHandler
  {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel) =>
      fn(request, cancel);
  }

  private sealed class FailingReadStream : Stream
  {
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new IOException("terminated");
    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
      ValueTask.FromException<int>(new IOException("terminated"));
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  private sealed class HangingReadStream : Stream
  {
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
      await Task.Delay(Timeout.Infinite, cancellationToken);
      return 0;
    }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  private sealed class CaptureLogger : ILogSink
  {
    public List<(Severity Level, object?[] Args)> Entries { get; } = [];
    public void Write(Severity level, params object?[] args) => Entries.Add((level, args));
  }

  [Fact]
  public async Task PublishedImageResponses()
  {
    var data = JsonNode.Parse(await Published.Run("minimax-images.mjs"))!;
    var constants = data["constants"]!;
    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-ai-image-generation-minimax"]));

    Assert.Equal(MinimaxImages.DefaultBaseUrl, constants["defaultBaseUrl"]!.ToString());
    Assert.Equal(MinimaxImages.DefaultModel, constants["defaultModel"]!.ToString());
    Assert.Equal(constants["models"]!.AsArray().Select(m => m!.ToString()).ToArray(), MinimaxImages.Models);
    Assert.Equal(MinimaxImages.MaxReferenceImages, constants["maxReferenceImages"]!.GetValue<int>());
    Assert.Equal(MinimaxImages.DefaultTimeoutMs, constants["defaultTimeoutMs"]!.GetValue<int>());

    var rows = data["matrix"]!.AsArray();
    Assert.Equal(924, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row);
      using var client = new HttpClient(handler);
      var api = new MinimaxImages(client, row["config"]!.Deserialize<MinimaxImageOptions>(JsonSerializerOptions.Web)!, secrets);
      Assert.Equal(constants["name"]!.ToString(), api.Name);
      var input = row["input"]!.AsObject();
      try
      {
        var output = row["op"]!.ToString() == "edit" ? await api.Edit(input) : await api.Generate(input);
        Assert.Null(row["error"]);
        Assert.True(JsonNode.DeepEquals(row["result"], output), $"expected {row["result"]} got {output}");
      }
      catch (MinimaxImageError e)
      {
        Assert.Equal(row["error"]?.ToString(), e.Message);
        Assert.Equal(row["errorStatus"]!.GetValue<int>(), e.Status);
        Assert.Equal(row["code"]?.ToString(), e.Code);
      }
      catch (ConfigNotConfiguredException e)
      {
        Assert.Equal(row["error"]?.ToString(), e.Message);
        Assert.Equal(row["errorStatus"]!.GetValue<int>(), e.StatusCode);
        Assert.Equal(row["key"]?.ToString(), e.ErrorKey);
      }
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"expected {row["calls"]} got {handler.Calls}");
    }

    var edgeCases = data["edgeCases"]!;

    // 1. 2xx non-JSON -> status 502
    {
      using var client = new HttpClient(new DelegateHandler((_, _) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("<html>interstitial</html>") })));
      var api = new MinimaxImages(client, new MinimaxImageOptions("fixture", "https://images.example.invalid"), secrets);
      var err = await Assert.ThrowsAsync<MinimaxImageError>(() => api.Generate(new JsonObject { ["prompt"] = "fox" }));
      Assert.Equal(edgeCases["nonJson200"]!["status"]!.GetValue<int>(), err.Status);
      Assert.Null(err.Code);
      Assert.StartsWith(edgeCases["nonJson200"]!["prefix"]!.ToString(), err.Message, StringComparison.Ordinal);
    }

    // 2. Network failure -> status 0
    {
      using var client = new HttpClient(new DelegateHandler((_, _) =>
        throw new HttpRequestException("connect ECONNREFUSED")));
      var api = new MinimaxImages(client, new MinimaxImageOptions("fixture", "https://images.example.invalid"), secrets);
      var err = await Assert.ThrowsAsync<MinimaxImageError>(() => api.Generate(new JsonObject { ["prompt"] = "fox" }));
      Assert.Equal(edgeCases["networkFail"]!["status"]!.GetValue<int>(), err.Status);
      Assert.Null(err.Code);
      Assert.StartsWith(edgeCases["networkFail"]!["prefix"]!.ToString(), err.Message, StringComparison.Ordinal);
    }

    // 3. 2xx body read timeout -> status 0
    {
      using var client = new HttpClient(new DelegateHandler((_, _) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(new HangingReadStream()) })));
      var api = new MinimaxImages(client, new MinimaxImageOptions("fixture", "https://images.example.invalid", TimeoutMs: 25), secrets);
      var err = await Assert.ThrowsAsync<MinimaxImageError>(() => api.Generate(new JsonObject { ["prompt"] = "fox" }));
      Assert.Equal(0, err.Status);
    }

    // 4. Mid-stream unreadable error body on non-2xx -> preserves HTTP status and "HTTP <status>" detail
    {
      using var client = new HttpClient(new DelegateHandler((_, _) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.BadGateway) { Content = new StreamContent(new FailingReadStream()) })));
      var api = new MinimaxImages(client, new MinimaxImageOptions("fixture", "https://images.example.invalid"), secrets);
      var err = await Assert.ThrowsAsync<MinimaxImageError>(() => api.Generate(new JsonObject { ["prompt"] = "fox" }));
      Assert.Equal(edgeCases["unreadableErrorBody"]!["status"]!.GetValue<int>(), err.Status);
      Assert.Equal(edgeCases["unreadableErrorBody"]!["message"]!.ToString(), err.Message);
    }

    // 5. Lazy per-call env resolution (including empty MINIMAX_IMAGE_MODEL -> default)
    {
      var env = new Dictionary<string, string?>();
      var seen = new List<JsonObject>();
      using var client = new HttpClient(new DelegateHandler(async (req, ct) =>
      {
        seen.Add(new JsonObject
        {
          ["url"] = req.RequestUri!.OriginalString,
          ["auth"] = req.Headers.Authorization!.ToString(),
          ["body"] = JsonNode.Parse(await req.Content!.ReadAsStringAsync(ct))
        });
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent("""{"data":[{"url":"https://example.invalid/a","b64_json":"YQ==","revised_prompt":"new"}]}""")
        };
      }));
      var lazy = new MinimaxImages(client, null, secrets, env: k => env.GetValueOrDefault(k));
      var expectedSteps = edgeCases["lazyEnv"]!.AsArray();

      var missing = await Assert.ThrowsAsync<ConfigNotConfiguredException>(() => lazy.Generate(new JsonObject { ["prompt"] = "step1" }));
      Assert.Equal(expectedSteps[0]!["error"]!.ToString(), missing.Message);
      Assert.Equal(expectedSteps[0]!["status"]!.GetValue<int>(), missing.StatusCode);
      Assert.Equal(expectedSteps[0]!["key"]!.ToString(), missing.ErrorKey);

      env["MINIMAX_API_KEY"] = "late-key";
      env["MINIMAX_BASE_URL"] = "https://late.example.invalid/v1/";
      env["MINIMAX_IMAGE_MODEL"] = "";
      var r1 = await lazy.Generate(new JsonObject { ["prompt"] = "step2" });
      Assert.Equal(expectedSteps[1]!["model"]!.ToString(), r1["model"]!.ToString());
      Assert.True(JsonNode.DeepEquals(expectedSteps[1]!["seen"], seen[^1]));

      env["MINIMAX_IMAGE_MODEL"] = "MiniMax-H3-Image-Highspeed";
      var r2 = await lazy.Generate(new JsonObject { ["prompt"] = "step3" });
      Assert.Equal(expectedSteps[2]!["model"]!.ToString(), r2["model"]!.ToString());
      Assert.True(JsonNode.DeepEquals(expectedSteps[2]!["seen"], seen[^1]));
    }

    // 6. Partial-200 failure logs Severity.Warn via ILogSink and still returns successful images
    {
      var log = new CaptureLogger();
      using var client = new HttpClient(new DelegateHandler((_, _) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent("""{"data":[{"error":{"code":1027,"message":"safety blocked"}},{"url":"https://example.invalid/ok","revised_prompt":"ok prompt"}]}""")
        })));
      var api = new MinimaxImages(client, new MinimaxImageOptions("fixture", "https://images.example.invalid"), secrets, log);
      var result = await api.Generate(new JsonObject { ["prompt"] = "flowers", ["n"] = 2 });
      Assert.Single(result["images"]!.AsArray());
      var warn = Assert.Single(log.Entries);
      Assert.Equal(Severity.Warn, warn.Level);
      Assert.Equal("MiniMax image generation item failed", warn.Args[0]);
      var meta = Assert.IsType<Dictionary<string, object?>>(warn.Args[1]);
      Assert.Equal("generations", meta["endpoint"]);
      Assert.Equal("MiniMax-H3-Image", meta["model"]);
      Assert.Equal("1027", meta["code"]);
      Assert.Equal("safety blocked", meta["itemMessage"]);
    }

    // 7. IImageGenerator.Generate(ImageRequest) adapter
    {
      JsonObject? sentBody = null;
      using var client = new HttpClient(new DelegateHandler(async (req, ct) =>
      {
        sentBody = JsonNode.Parse(await req.Content!.ReadAsStringAsync(ct))!.AsObject();
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent("""{"data":[{"url":"https://example.invalid/gen","b64_json":"YQ==","revised_prompt":"revised"}]}""")
        };
      }));
      IImageGenerator generator = new MinimaxImages(client, new MinimaxImageOptions("fixture", "https://images.example.invalid"), secrets);
      var images = await generator.Generate(new ImageRequest("watercolor fox", "4096x4096", "natural", "MiniMax-H3-Image-Highspeed"));
      var img = Assert.Single(images);
      Assert.Equal("https://example.invalid/gen", img.Url);
      Assert.Equal("YQ==", img.Base64);
      Assert.Equal("revised", img.RevisedPrompt);
      Assert.Equal("MiniMax-H3-Image-Highspeed", sentBody!["model"]!.ToString());
      Assert.Equal("4096x4096", sentBody["size"]!.ToString());
    }
  }
}
