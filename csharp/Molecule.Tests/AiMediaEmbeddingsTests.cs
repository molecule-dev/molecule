using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class AiMediaEmbeddingsTests
{
  private static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
  };

  private static readonly byte[] PngBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
  private static readonly byte[] JpegBytes = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46];
  private static readonly byte[] WebpBytes = [0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20];

  private static JsonArray BytesToArray(byte[] bytes) =>
    new(bytes.Select(b => (JsonNode)JsonValue.Create(b)).ToArray());

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString(CompactJson));
    Assert.True(
      JsonNode.DeepEquals(expected, normalized),
      $"{label}:\nexpected: {expected?.ToJsonString(CompactJson)}\nactual:   {normalized?.ToJsonString(CompactJson)}");
  }

  private static void AssertSecretsMatch(string packageName, JsonArray expectedDefs)
  {
    var secrets = new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    foreach (var node in expectedDefs)
    {
      var def = node!.AsObject();
      var actual = secrets.GetSecretDefinition(def["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
    }
  }

  private static JsonObject CaptureSync(Func<JsonNode?> fn)
  {
    try
    {
      return new JsonObject { ["value"] = fn() };
    }
    catch (Exception ex)
    {
      return FormatException(ex);
    }
  }

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonNode?>> fn)
  {
    try
    {
      return new JsonObject { ["value"] = await fn() };
    }
    catch (Exception ex)
    {
      return FormatException(ex);
    }
  }

  private static JsonObject FormatException(Exception ex)
  {
    var obj = new JsonObject { ["error"] = ex.Message };
    switch (ex)
    {
      case ConfigNotConfiguredException cfg:
        obj["statusCode"] = cfg.StatusCode;
        obj["errorKey"] = cfg.ErrorKey;
        break;
      case VllmOmniImageError v:
        obj["status"] = v.Status;
        if (v.Code is not null) obj["code"] = v.Code;
        break;
      case KandinskyVideoError k:
        obj["status"] = k.Status;
        if (k.Code is not null) obj["code"] = k.Code;
        break;
      case LtxVideoError l:
        obj["status"] = l.Status;
        if (l.Code is not null) obj["code"] = l.Code;
        break;
      case MinimaxVideoError m:
        obj["status"] = m.Status;
        if (m.Code is not null) obj["code"] = m.Code;
        break;
    }
    return obj;
  }

  private static async Task<(WebApplication Server, string BaseUrl)> StartServerAsync(RequestDelegate handler)
  {
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    var app = builder.Build();
    app.Run(handler);
    await app.StartAsync();
    return (app, app.Urls.Single().TrimEnd('/'));
  }

  private static async Task<JsonObject> RecordHttpRequestAsync(HttpRequest request)
  {
    var rec = new JsonObject
    {
      ["method"] = request.Method,
      ["path"] = request.Path.Value,
      ["auth"] = request.Headers.Authorization.FirstOrDefault(),
    };
    if (request.Headers.TryGetValue("x-upload-token", out var uploadToken))
      rec["uploadToken"] = uploadToken.FirstOrDefault();

    var ct = request.ContentType ?? "";
    if (ct.StartsWith("multipart/form-data", StringComparison.OrdinalIgnoreCase))
    {
      var mediaType = MediaTypeHeaderValue.Parse(ct);
      var boundary = HeaderUtilities.RemoveQuotes(mediaType.Boundary).Value!;
      var reader = new MultipartReader(boundary, request.Body);
      var parts = new JsonArray();
      while (await reader.ReadNextSectionAsync() is { } section)
      {
        var cd = ContentDispositionHeaderValue.Parse(section.ContentDisposition!);
        var name = HeaderUtilities.RemoveQuotes(cd.Name).Value!;
        var fileName = HeaderUtilities.RemoveQuotes(cd.FileName).Value;
        using var ms = new MemoryStream();
        await section.Body.CopyToAsync(ms);
        var bytes = ms.ToArray();
        if (fileName is not null)
        {
          parts.Add(new JsonObject
          {
            ["name"] = name,
            ["fileName"] = fileName,
            ["contentType"] = section.ContentType,
            ["sha256"] = Convert.ToHexStringLower(SHA256.HashData(bytes)),
            ["length"] = bytes.Length,
          });
        }
        else
        {
          parts.Add(new JsonObject
          {
            ["name"] = name,
            ["value"] = Encoding.UTF8.GetString(bytes),
          });
        }
      }
      rec["contentType"] = "multipart/form-data";
      rec["parts"] = parts;
    }
    else if (ct.StartsWith("application/json", StringComparison.OrdinalIgnoreCase))
    {
      using var sr = new StreamReader(request.Body, Encoding.UTF8);
      var text = await sr.ReadToEndAsync();
      rec["contentType"] = "application/json";
      rec["body"] = string.IsNullOrEmpty(text) ? null : JsonNode.Parse(text);
    }
    else
    {
      using var ms = new MemoryStream();
      await request.Body.CopyToAsync(ms);
      var bytes = ms.ToArray();
      if (!string.IsNullOrEmpty(ct)) rec["contentType"] = ct;
      if (bytes.Length > 0)
      {
        rec["rawLength"] = bytes.Length;
        rec["rawSha256"] = Convert.ToHexStringLower(SHA256.HashData(bytes));
      }
    }
    return rec;
  }

  private static byte[] BuildWav(int sampleRate, int channels, int bitsPerSample, int frames, ushort audioFormat = 1, bool extensiblePcm = false)
  {
    int bytesPerSample = bitsPerSample / 8;
    int dataBytes = frames * channels * bytesPerSample;
    int fmtSize = extensiblePcm ? 40 : 16;
    var output = new byte[12 + 8 + fmtSize + 8 + dataBytes];
    "RIFF"u8.CopyTo(output.AsSpan(0, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(4, 4), (uint)(4 + 8 + fmtSize + 8 + dataBytes));
    "WAVE"u8.CopyTo(output.AsSpan(8, 4));
    "fmt "u8.CopyTo(output.AsSpan(12, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(16, 4), (uint)fmtSize);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(20, 2), extensiblePcm ? (ushort)0xfffe : audioFormat);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(22, 2), (ushort)channels);
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(24, 4), (uint)sampleRate);
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(28, 4), (uint)(sampleRate * channels * bytesPerSample));
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(32, 2), (ushort)(channels * bytesPerSample));
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(34, 2), (ushort)bitsPerSample);
    if (extensiblePcm)
    {
      BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(36, 2), 22);
      BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(38, 2), (ushort)bitsPerSample);
      BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(40, 4), 0u);
      BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(44, 2), audioFormat);
    }
    int dataOffset = 12 + 8 + fmtSize;
    "data"u8.CopyTo(output.AsSpan(dataOffset, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(dataOffset + 4, 4), (uint)dataBytes);
    for (int f = 0; f < frames; f++)
    {
      for (int c = 0; c < channels; c++)
      {
        int pos = dataOffset + 8 + (f * channels + c) * bytesPerSample;
        double val = ((f * 13 + c * 7) % 100) / 100.0 - 0.5;
        if (audioFormat == 3)
        {
          if (bitsPerSample == 32) BinaryPrimitives.WriteSingleLittleEndian(output.AsSpan(pos, 4), (float)val);
          else BinaryPrimitives.WriteDoubleLittleEndian(output.AsSpan(pos, 8), val);
        }
        else if (bitsPerSample == 8)
        {
          output[pos] = (byte)Math.Clamp((int)Math.Floor(val * 128 + 128 + 0.5), 0, 255);
        }
        else if (bitsPerSample == 16)
        {
          BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(pos, 2), (short)(int)Math.Floor(val * 32767 + 0.5));
        }
        else if (bitsPerSample == 24)
        {
          int i24 = (int)Math.Floor(val * 8388607 + 0.5);
          output[pos] = (byte)(i24 & 0xff);
          output[pos + 1] = (byte)((i24 >> 8) & 0xff);
          output[pos + 2] = (byte)((i24 >> 16) & 0xff);
        }
        else if (bitsPerSample == 32)
        {
          BinaryPrimitives.WriteInt32LittleEndian(output.AsSpan(pos, 4), (int)Math.Floor(val * 2147483647 + 0.5));
        }
      }
    }
    return output;
  }

  private static JsonArray RoundNums(IEnumerable<double> arr, int digits = 5)
  {
    double factor = Math.Pow(10, digits);
    var result = new JsonArray();
    foreach (var v in arr)
    {
      double rounded = Math.Floor(v * factor + 0.5) / factor;
      result.Add(rounded == 0 ? 0.0 : rounded);
    }
    return result;
  }

  private static JsonArray RoundNums(IEnumerable<float> arr, int digits = 5) =>
    RoundNums(arr.Select(v => (double)v), digits);

  [Fact]
  public async Task VllmOmniImagesMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    var (server, baseUrl) = await StartServerAsync(async ctx =>
    {
      var rec = await RecordHttpRequestAsync(ctx.Request);
      recorded.Enqueue(rec);
      var path = ctx.Request.Path.Value ?? "";
      if (path.StartsWith("/vllm-err400/", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 400;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"error":{"message":"invalid steps","code":4001}}""");
        return;
      }
      if (path.StartsWith("/vllm-err422/", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 422;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"detail":"prompt is required"}""");
        return;
      }
      if (path.StartsWith("/vllm-err503/", StringComparison.Ordinal))
      {
        ctx.Response.StatusCode = 503;
        ctx.Response.ContentType = "text/plain";
        await ctx.Response.WriteAsync("engine warming up");
        return;
      }
      ctx.Response.ContentType = "application/json";
      int n = 1;
      if (rec["body"] is JsonObject body && body["n"] is { } nNode) n = nNode.GetValue<int>();
      var data = new JsonArray();
      for (int i = 0; i < n; i++)
      {
        data.Add(new JsonObject
        {
          ["b64_json"] = Convert.ToBase64String(Encoding.UTF8.GetBytes($"img-{i}")),
          ["revised_prompt"] = i == 0 ? "sharp prompt" : null,
        });
      }
      await ctx.Response.WriteAsync(new JsonObject { ["created"] = 1750000000, ["data"] = data }.ToJsonString(CompactJson));
    });
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-media-embeddings.mjs",
      JsonSerializer.Serialize(new { mode = "vllm-omni", baseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) nodeWire.Add(r);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(VllmOmniImages.DefaultTimeoutMs, constants["defaultTimeoutMs"]!.GetValue<int>());
    Assert.Equal(VllmOmniImages.QwenImage21Model, constants["qwenModel"]!.GetValue<string>());
    Assert.Equal(VllmOmniImages.QwenImage21MaxReferenceImages, constants["qwenMaxRefs"]!.GetValue<int>());
    Assert.Equal(VllmOmniImages.MinimaxH3ImageModel, constants["h3Model"]!.GetValue<string>());
    Assert.Equal(VllmOmniImages.MinimaxH3ImageMaxReferenceImages, constants["h3MaxRefs"]!.GetValue<int>());
    Assert.Equal(VllmOmniImages.MinimaxH3ImageSteps, constants["h3Steps"]!.GetValue<int>());
    Assert.Equal(VllmOmniImages.MinimaxH3ImageGuidance, constants["h3Guidance"]!.GetValue<int>());
    Assert.Equal(VllmOmniImages.MinimaxH3ImageDefaultSize, constants["h3DefaultSize"]!.GetValue<string>());
    AssertJsonEqual(constants["qwenSizes"], JsonSerializer.SerializeToNode(VllmOmniImages.QwenImage21Sizes), "vllm qwenSizes");
    AssertJsonEqual(constants["h3Sizes"], JsonSerializer.SerializeToNode(VllmOmniImages.MinimaxH3ImageSizes), "vllm h3Sizes");
    AssertSecretsMatch("@molecule/api-ai-image-generation-vllm-omni", expected["secrets"]!.AsArray());

    var helpers = expected["helpers"]!.AsObject();
    AssertJsonEqual(helpers["isQwen"], JsonSerializer.SerializeToNode(new[] { "Qwen/Qwen-Image-2.1", "qwen-image-2.1", "other" }.Select(VllmOmniImages.IsQwenImage21)), "vllm isQwen");
    AssertJsonEqual(helpers["nearestQwen"], JsonSerializer.SerializeToNode(new[] { "1024x1024", "1920x1080", "1080x1920", "auto", "0x100" }.Select(VllmOmniImages.NearestQwenImage21Size)), "vllm nearestQwen");
    Assert.Equal(helpers["transparent"]!.GetValue<string>(), VllmOmniImages.TransparentPrompt("  A red sneaker, side view...  "));
    AssertJsonEqual(helpers["isH3"], JsonSerializer.SerializeToNode(new[] { "MiniMaxAI/MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed", "Qwen/Qwen-Image-2.1" }.Select(VllmOmniImages.IsMinimaxH3Image)), "vllm isH3");
    AssertJsonEqual(helpers["nearestH3"], JsonSerializer.SerializeToNode(new[] { "1024x1024", "1920x1080", "2520x1080", "auto" }.Select(VllmOmniImages.NearestMinimaxH3ImageSize)), "vllm nearestH3");

    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-ai-image-generation-vllm-omni"]));
    using var http = new HttpClient();
    var pNoUrl = new VllmOmniImages(http, null, secrets, env: _ => null);
    var pOk = new VllmOmniImages(http, new VllmOmniImageOptions($"{baseUrl}/vllm-omni/v1/", "omni-key"), secrets, env: _ => null);
    var pErr400 = new VllmOmniImages(http, new VllmOmniImageOptions($"{baseUrl}/vllm-err400"), secrets, env: _ => null);
    var pErr422 = new VllmOmniImages(http, new VllmOmniImageOptions($"{baseUrl}/vllm-err422"), secrets, env: _ => null);
    var pErr503 = new VllmOmniImages(http, new VllmOmniImageOptions($"{baseUrl}/vllm-err503"), secrets, env: _ => null);

    Assert.Equal(constants["name"]!.GetValue<string>(), pOk.Name);

    var validations = expected["validations"]!.AsObject();
    AssertJsonEqual(validations["missingBaseUrl"], await CaptureAsync(async () => await pNoUrl.Generate(new JsonObject { ["prompt"] = "a" })), "vllm missingBaseUrl");
    AssertJsonEqual(validations["qwenTooManyRefs"], await CaptureAsync(async () => await pOk.Edit(new JsonObject
    {
      ["image"] = BytesToArray(PngBytes),
      ["images"] = new JsonArray(Enumerable.Range(0, 10).Select(_ => (JsonNode)BytesToArray(PngBytes)).ToArray()),
      ["prompt"] = "edit",
    })), "vllm qwenTooManyRefs");
    AssertJsonEqual(validations["h3TooManyRefs"], await CaptureAsync(async () => await pOk.Edit(new JsonObject
    {
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["image"] = BytesToArray(PngBytes),
      ["images"] = new JsonArray(Enumerable.Range(0, 16).Select(_ => (JsonNode)BytesToArray(PngBytes)).ToArray()),
      ["prompt"] = "edit",
    })), "vllm h3TooManyRefs");
    AssertJsonEqual(validations["h3Mask"], await CaptureAsync(async () => await pOk.Edit(new JsonObject
    {
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["image"] = BytesToArray(PngBytes),
      ["mask"] = BytesToArray(PngBytes),
      ["prompt"] = "edit",
    })), "vllm h3Mask");
    AssertJsonEqual(validations["h3BadSteps"], await CaptureAsync(async () => await pOk.GenerateImage(new JsonObject
    {
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["prompt"] = "p",
      ["steps"] = 8,
    })), "vllm h3BadSteps");
    AssertJsonEqual(validations["h3BadGuidance"], await CaptureAsync(async () => await pOk.GenerateImage(new JsonObject
    {
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["prompt"] = "p",
      ["guidanceScale"] = 3,
    })), "vllm h3BadGuidance");
    AssertJsonEqual(validations["h3NegPrompt"], await CaptureAsync(async () => await pOk.GenerateImage(new JsonObject
    {
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["prompt"] = "p",
      ["negativePrompt"] = "blur",
    })), "vllm h3NegPrompt");
    AssertJsonEqual(validations["h3BadOutputFmt"], await CaptureAsync(async () => await pOk.ImageToImage(new JsonObject
    {
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["image"] = BytesToArray(PngBytes),
      ["prompt"] = "p",
      ["outputFormat"] = "webp",
    })), "vllm h3BadOutputFmt");

    AssertJsonEqual(expected["generateQwen"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a fox", ["size"] = "1024x1024", ["n"] = 2 })), "vllm generateQwen");
    AssertJsonEqual(expected["generateH3Default"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a castle", ["model"] = "MiniMaxAI/MiniMax-H3-Image" })), "vllm generateH3Default");
    AssertJsonEqual(expected["generateCustom"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a tree", ["model"] = "stabilityai/sdxl", ["size"] = "768x512" })), "vllm generateCustom");
    AssertJsonEqual(expected["generateImageQwen"], await CaptureAsync(async () => await pOk.GenerateImage(new JsonObject
    {
      ["prompt"] = "sky",
      ["negativePrompt"] = "clouds",
      ["steps"] = 40,
      ["guidanceScale"] = 4,
      ["seed"] = 42,
      ["aspectRatio"] = "16:9",
      ["count"] = 1,
    })), "vllm generateImageQwen");
    AssertJsonEqual(expected["generateImageH3Accepted"], await CaptureAsync(async () => await pOk.GenerateImage(new JsonObject
    {
      ["prompt"] = "mountain",
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["steps"] = 6,
      ["guidanceScale"] = 1,
      ["width"] = 1920,
      ["height"] = 1080,
      ["seed"] = 9,
    })), "vllm generateImageH3Accepted");
    AssertJsonEqual(expected["editQwen"], await CaptureAsync(async () => await pOk.Edit(new JsonObject
    {
      ["image"] = BytesToArray(PngBytes),
      ["images"] = new JsonArray(BytesToArray(JpegBytes), BytesToArray(WebpBytes)),
      ["mask"] = BytesToArray(PngBytes),
      ["prompt"] = "make blue",
      ["size"] = "1024x1024",
      ["n"] = 1,
    })), "vllm editQwen");
    AssertJsonEqual(expected["imageToImageQwen"], await CaptureAsync(async () => await pOk.ImageToImage(new JsonObject
    {
      ["image"] = BytesToArray(JpegBytes),
      ["prompt"] = "oil painting",
      ["steps"] = 20,
      ["guidanceScale"] = 3.5,
      ["negativePrompt"] = "blur",
      ["outputFormat"] = "webp",
      ["aspectRatio"] = "3:2",
      ["seed"] = 7,
      ["count"] = 1,
    })), "vllm imageToImageQwen");
    AssertJsonEqual(expected["imageToImageH3Png"], await CaptureAsync(async () => await pOk.ImageToImage(new JsonObject
    {
      ["image"] = BytesToArray(PngBytes),
      ["model"] = "MiniMaxAI/MiniMax-H3-Image",
      ["prompt"] = "brighten",
      ["outputFormat"] = "png",
      ["steps"] = 6,
      ["guidanceScale"] = 1,
    })), "vllm imageToImageH3Png");

    AssertJsonEqual(expected["http400"], await CaptureAsync(async () => await pErr400.Generate(new JsonObject { ["prompt"] = "p" })), "vllm http400");
    AssertJsonEqual(expected["http422"], await CaptureAsync(async () => await pErr422.Generate(new JsonObject { ["prompt"] = "p" })), "vllm http422");
    AssertJsonEqual(expected["http503"], await CaptureAsync(async () => await pErr503.Generate(new JsonObject { ["prompt"] = "p" })), "vllm http503");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) csharpWire.Add(r);
    AssertJsonEqual(nodeWire, csharpWire, "vllm wire");
  }

  [Fact]
  public async Task KandinskyVideosMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    var mp4Bytes = Encoding.UTF8.GetBytes("FAKE_MP4_PAYLOAD_BYTES");
    var (server, baseUrl) = await StartServerAsync(async ctx =>
    {
      recorded.Enqueue(await RecordHttpRequestAsync(ctx.Request));
      var path = ctx.Request.Path.Value ?? "";
      ctx.Response.ContentType = "application/json";
      if (path == "/kandinsky/v1/videos")
      {
        await ctx.Response.WriteAsync("""{"id":"k-job-1","status":"queued","created_at":1750000000}""");
        return;
      }
      if (path == "/kandinsky-noid/v1/videos")
      {
        await ctx.Response.WriteAsync("""{"status":"queued"}""");
        return;
      }
      if (path == "/kandinsky-badid/v1/videos")
      {
        await ctx.Response.WriteAsync("""{"id":"../escape"}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-queued")
      {
        await ctx.Response.WriteAsync("""{"id":"job-queued","status":"queued","model":"kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers","created_at":1750000000}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-progress")
      {
        await ctx.Response.WriteAsync("""{"id":"job-progress","status":"in_progress"}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-done")
      {
        await ctx.Response.WriteAsync("""{"id":"job-done","status":"completed","model":"kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers","created_at":1750000000,"completed_at":1750000060,"media_type":"video/mp4","duration_s":5,"expires_at":1750003600}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-done/content")
      {
        ctx.Response.ContentType = "video/mp4";
        await ctx.Response.Body.WriteAsync(mp4Bytes);
        return;
      }
      if (path == "/kandinsky/v1/videos/job-fail-safe")
      {
        await ctx.Response.WriteAsync("""{"id":"job-fail-safe","status":"failed","error":{"code":"oom_error","message":"internal"}}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-fail-leak")
      {
        await ctx.Response.WriteAsync("""{"id":"job-fail-leak","status":"failed","error":{"code":"leak-k-secret-99","message":"secret"}}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-unknown")
      {
        await ctx.Response.WriteAsync("""{"id":"job-unknown","status":"mystery"}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-500")
      {
        ctx.Response.StatusCode = 500;
        await ctx.Response.WriteAsync("""{"error":{"code":"gpu_oom","message":"details"}}""");
        return;
      }
      if (path == "/kandinsky/v1/videos/job-nonjson")
      {
        ctx.Response.ContentType = "text/html";
        await ctx.Response.WriteAsync("<html>proxy</html>");
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-media-embeddings.mjs",
      JsonSerializer.Serialize(new { mode = "kandinsky", baseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) nodeWire.Add(r);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(KandinskyVideos.DefaultTimeoutMs, constants["defaultTimeoutMs"]!.GetValue<int>());
    Assert.Equal(KandinskyVideos.DefaultModel, constants["defaultModel"]!.GetValue<string>());
    Assert.Equal(KandinskyVideos.DefaultSize, constants["defaultSize"]!.GetValue<string>());
    Assert.Equal(KandinskyVideos.DefaultFps, constants["fps"]!.GetValue<int>());
    Assert.Equal(KandinskyVideos.DistillSteps, constants["distillSteps"]!.GetValue<int>());
    Assert.Equal(KandinskyVideos.DistillGuidanceScale, constants["distillGuidanceScale"]!.Deserialize<double>());
    Assert.Equal(KandinskyVideos.DimensionMultiple, constants["dimensionMultiple"]!.GetValue<int>());
    AssertSecretsMatch("@molecule/api-ai-video-generation-kandinsky", expected["secrets"]!.AsArray());

    var helpers = expected["helpers"]!.AsObject();
    AssertJsonEqual(helpers["isDistilled"], JsonSerializer.SerializeToNode(new[]
    {
      "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers",
      "kandinskylab/Kandinsky-6.0-Base",
    }.Select(KandinskyVideos.IsKandinskyDistilled)), "kandinsky isDistilled");
    AssertJsonEqual(helpers["dimensions"], JsonSerializer.SerializeToNode(new[] { 481.0, 100, 0, -5, 24, 864 }.Select(KandinskyVideos.KandinskyDimension)), "kandinsky dimensions");

    var frameCases = new (double Dur, double Fps)[] { (5, 24), (1, 24), (0, 24), (2, 0), (1e308, 24) };
    for (int i = 0; i < frameCases.Length; i++)
    {
      var (dur, fps) = frameCases[i];
      AssertJsonEqual(helpers["frames"]![i], CaptureSync(() => JsonValue.Create(KandinskyVideos.FramesForDuration(dur, fps))), $"kandinsky frames[{i}]");
    }

    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-ai-video-generation-kandinsky"]));
    using var handler = new HttpClientHandler { AllowAutoRedirect = false };
    using var http = new HttpClient(handler);
    var pNoUrl = new KandinskyVideos(http, null, secrets, env: _ => null);
    var pNoAuth = new KandinskyVideos(http, new KandinskyVideoOptions($"{baseUrl}/kandinsky/v1/"), secrets, env: _ => null);
    var pAuth = new KandinskyVideos(http, new KandinskyVideoOptions($"{baseUrl}/kandinsky", "k-secret-99"), secrets, env: _ => null);
    Assert.Equal(constants["name"]!.GetValue<string>(), pNoAuth.Name);

    var validations = expected["validations"]!.AsObject();
    AssertJsonEqual(validations["missingBaseUrl"], await CaptureAsync(async () => await pNoUrl.Generate(new JsonObject { ["prompt"] = "a" })), "kandinsky missingBaseUrl");
    AssertJsonEqual(validations["nanDuration"], await CaptureAsync(async () => await pNoAuth.Generate(new VideoGenerateRequest("a", DurationSeconds: double.NaN))), "kandinsky nanDuration");
    AssertJsonEqual(validations["infFps"], await CaptureAsync(async () => await pNoAuth.Generate(new VideoGenerateRequest("a", Fps: double.PositiveInfinity))), "kandinsky infFps");
    AssertJsonEqual(validations["distillGuidance"], await CaptureAsync(async () => await pNoAuth.Generate(new VideoGenerateRequest("a", GuidanceScale: 5))), "kandinsky distillGuidance");

    string[] badIds = ["", "..", "a/../b", "%2e%2e", "a?x=1", "a#f", "a//b"];
    var badIdActual = new JsonArray();
    foreach (var id in badIds) badIdActual.Add(await CaptureAsync(async () => await pNoAuth.GetStatus(id)));
    AssertJsonEqual(validations["badIdResults"], badIdActual, "kandinsky badIds");

    AssertJsonEqual(expected["generateDistilled"], await CaptureAsync(async () => await pNoAuth.Generate(new JsonObject { ["prompt"] = "waves on shore" })), "kandinsky generateDistilled");
    AssertJsonEqual(expected["generateBaseWithImage"], await CaptureAsync(async () => await pNoAuth.Generate(new VideoGenerateRequest(
      Prompt: "sunset",
      Model: "kandinskylab/Kandinsky-6.0-Base",
      Width: 500,
      Height: 300,
      DurationSeconds: 5,
      Fps: 24,
      NegativePrompt: "blur",
      Seed: 12,
      GenerateAudio: false,
      ImageBytes: JpegBytes))), "kandinsky generateBaseWithImage");

    AssertJsonEqual(expected["statusQueued"], await CaptureAsync(async () => await pNoAuth.GetStatus("job-queued")), "kandinsky statusQueued");
    AssertJsonEqual(expected["statusInProgress"], await CaptureAsync(async () => await pNoAuth.GetStatus("job-progress")), "kandinsky statusInProgress");
    AssertJsonEqual(expected["statusCompletedNoAuth"], await CaptureAsync(async () => await pNoAuth.GetStatus("job-done")), "kandinsky statusCompletedNoAuth");
    AssertJsonEqual(expected["statusCompletedAuth1"], await CaptureAsync(async () => await pAuth.GetStatus("job-done")), "kandinsky statusCompletedAuth1");
    AssertJsonEqual(expected["statusCompletedAuth2"], await CaptureAsync(async () => await pAuth.GetStatus("job-done")), "kandinsky statusCompletedAuth2");
    AssertJsonEqual(expected["statusFailedSafe"], await CaptureAsync(async () => await pAuth.GetStatus("job-fail-safe")), "kandinsky statusFailedSafe");
    AssertJsonEqual(expected["statusFailedRedacted"], await CaptureAsync(async () => await pAuth.GetStatus("job-fail-leak")), "kandinsky statusFailedRedacted");
    AssertJsonEqual(expected["statusUnknown"], await CaptureAsync(async () => await pNoAuth.GetStatus("job-unknown")), "kandinsky statusUnknown");
    AssertJsonEqual(expected["http500"], await CaptureAsync(async () => await pAuth.GetStatus("job-500")), "kandinsky http500");
    AssertJsonEqual(expected["nonJson200"], await CaptureAsync(async () => await pNoAuth.GetStatus("job-nonjson")), "kandinsky nonJson200");
    AssertJsonEqual(expected["missingJobId"], await CaptureAsync(async () => await new KandinskyVideos(http, new KandinskyVideoOptions($"{baseUrl}/kandinsky-noid"), secrets, env: _ => null).Generate(new JsonObject { ["prompt"] = "x" })), "kandinsky missingJobId");
    AssertJsonEqual(expected["unpollableMintedId"], await CaptureAsync(async () => await new KandinskyVideos(http, new KandinskyVideoOptions($"{baseUrl}/kandinsky-badid"), secrets, env: _ => null).Generate(new JsonObject { ["prompt"] = "x" })), "kandinsky unpollableMintedId");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) csharpWire.Add(r);
    AssertJsonEqual(nodeWire, csharpWire, "kandinsky wire");
  }

  [Fact]
  public async Task LtxVideosMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    string baseUrl = "";
    var (server, resolvedUrl) = await StartServerAsync(async ctx =>
    {
      recorded.Enqueue(await RecordHttpRequestAsync(ctx.Request));
      var path = ctx.Request.Path.Value ?? "";
      ctx.Response.ContentType = "application/json";
      if (path is "/ltx/v2/text-to-video" or "/ltx/v2/image-to-video")
      {
        ctx.Response.StatusCode = 202;
        await ctx.Response.WriteAsync("""{"id":"job-1","created_at":"2026-07-01T00:00:00Z"}""");
        return;
      }
      if (path == "/ltx/v1/upload")
      {
        await ctx.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          upload_url = $"{baseUrl}/ltx-upload/slot1",
          storage_uri = "ltx://uploaded/slot1",
          required_headers = new Dictionary<string, string> { ["x-upload-token"] = "tok-1" },
        }));
        return;
      }
      if (path == "/ltx-upload/slot1")
      {
        ctx.Response.StatusCode = 200;
        return;
      }
      if (path == "/ltx-upload-missing/v1/upload")
      {
        await ctx.Response.WriteAsync("""{"upload_url":"https://only.one"}""");
        return;
      }
      if (path == "/ltx-upload-403/v1/upload")
      {
        await ctx.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          upload_url = $"{baseUrl}/ltx-upload/denied",
          storage_uri = "ltx://uploaded/denied",
        }));
        return;
      }
      if (path == "/ltx-upload/denied")
      {
        ctx.Response.StatusCode = 403;
        ctx.Response.ContentType = "text/plain";
        await ctx.Response.WriteAsync("signature expired");
        return;
      }
      if (path == "/ltx-badid/v2/text-to-video")
      {
        ctx.Response.StatusCode = 202;
        await ctx.Response.WriteAsync("""{"id":"a?x=1"}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-pending")
      {
        await ctx.Response.WriteAsync("""{"id":"j-pending","status":"pending","created_at":"2026-07-01T00:00:00Z"}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-processing")
      {
        await ctx.Response.WriteAsync("""{"id":"j-processing","status":"processing"}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-done")
      {
        await ctx.Response.WriteAsync("""{"id":"j-done","status":"completed","created_at":"2026-07-01T00:00:00Z","completed_at":"2026-07-01T00:01:00Z","result":{"video_url":"https://cdn.ltx.example/out.mp4"}}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-nourl")
      {
        await ctx.Response.WriteAsync("""{"id":"j-nourl","status":"completed","result":{}}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-fail")
      {
        await ctx.Response.WriteAsync("""{"id":"j-fail","status":"failed","error":{"type":"content_filtered_error","message":"blocked"}}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-unknown")
      {
        await ctx.Response.WriteAsync("""{"id":"j-unknown","status":"weird"}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-402")
      {
        ctx.Response.StatusCode = 402;
        await ctx.Response.WriteAsync("""{"error":{"type":"insufficient_funds_error","message":"no credits"}}""");
        return;
      }
      if (path == "/ltx/v2/text-to-video/j-nonjson")
      {
        ctx.Response.ContentType = "text/html";
        await ctx.Response.WriteAsync("<html>waf</html>");
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    baseUrl = resolvedUrl;
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-media-embeddings.mjs",
      JsonSerializer.Serialize(new { mode = "ltx", baseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) nodeWire.Add(r);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(LtxVideos.DefaultBaseUrl, constants["defaultBaseUrl"]!.GetValue<string>());
    Assert.Equal(LtxVideos.DefaultModel, constants["defaultModel"]!.GetValue<string>());
    Assert.Equal(LtxVideos.DefaultResolution, constants["defaultResolution"]!.GetValue<string>());
    Assert.Equal(constants["models"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), LtxVideos.Models);
    Assert.Equal(constants["cameraMotions"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), LtxVideos.CameraMotions);
    Assert.Equal(LtxVideos.DefaultTimeoutMs, constants["defaultTimeoutMs"]!.GetValue<int>());
    AssertSecretsMatch("@molecule/api-ai-video-generation-ltx", expected["secrets"]!.AsArray());

    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-ai-video-generation-ltx"]));
    using var http = new HttpClient();
    var pNoKey = new LtxVideos(http, null, secrets, env: _ => null);
    var pOk = new LtxVideos(http, new LtxVideoOptions("ltx-key", $"{baseUrl}/ltx/"), secrets, env: _ => null);
    Assert.Equal(constants["name"]!.GetValue<string>(), pOk.Name);

    var validations = expected["validations"]!.AsObject();
    AssertJsonEqual(validations["missingKey"], await CaptureAsync(async () => await pNoKey.Generate(new JsonObject { ["prompt"] = "a" })), "ltx missingKey");
    AssertJsonEqual(validations["badModel"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["model"] = "ltx-1" })), "ltx badModel");
    AssertJsonEqual(validations["missingDuration23"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["model"] = "ltx-2-3-fast" })), "ltx missingDuration23");
    AssertJsonEqual(validations["nanDuration"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", DurationSeconds: double.NaN))), "ltx nanDuration");
    AssertJsonEqual(validations["infFps"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", Fps: double.PositiveInfinity))), "ltx infFps");
    AssertJsonEqual(validations["badResolution"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["resolution"] = "1080p" })), "ltx badResolution");
    AssertJsonEqual(validations["badCamera"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["cameraMotion"] = "pan_left" })), "ltx badCamera");

    string[] badIds =
    [
      "bad",
      "ltx/other/ltx-2-5-fast/1",
      "ltx/text-to-video/unknown/1",
      "ltx/text-to-video/ltx-2-5-fast/",
      "ltx/text-to-video/ltx-2-5-fast/..",
      "ltx/text-to-video/ltx-2-5-fast/%2e%2e",
      "ltx/text-to-video/ltx-2-5-fast/a?x",
    ];
    var badIdActual = new JsonArray();
    foreach (var id in badIds) badIdActual.Add(await CaptureAsync(async () => await pOk.GetStatus(id)));
    AssertJsonEqual(validations["badIdResults"], badIdActual, "ltx badIds");

    AssertJsonEqual(expected["generateT2VAuto"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "ocean" })), "ltx generateT2VAuto");
    AssertJsonEqual(expected["generateT2V23"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest(
      Prompt: "city",
      Model: "ltx-2-3-pro",
      DurationSeconds: 5.6,
      Width: 1920,
      Height: 1080,
      Fps: 24.4,
      GenerateAudio: true,
      CameraMotion: "dolly_in"))), "ltx generateT2V23");
    AssertJsonEqual(expected["generateI2VUrl"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("animate", ImageString: "https://cdn.example/frame.png"))), "ltx generateI2VUrl");
    AssertJsonEqual(expected["generateI2VLtxUri"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("animate", ImageString: "ltx://storage/abc"))), "ltx generateI2VLtxUri");
    AssertJsonEqual(expected["generateI2VUpload"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("animate", ImageBytes: JpegBytes))), "ltx generateI2VUpload");

    AssertJsonEqual(expected["statusPending"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-pending")), "ltx statusPending");
    AssertJsonEqual(expected["statusProcessing"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-processing")), "ltx statusProcessing");
    AssertJsonEqual(expected["statusCompleted"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-done")), "ltx statusCompleted");
    AssertJsonEqual(expected["statusCompletedNoUrl"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-nourl")), "ltx statusCompletedNoUrl");
    AssertJsonEqual(expected["statusFailed"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-fail")), "ltx statusFailed");
    AssertJsonEqual(expected["statusUnknown"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-unknown")), "ltx statusUnknown");
    AssertJsonEqual(expected["http402"], await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-402")), "ltx http402");

    var nonJsonActual = await CaptureAsync(async () => await pOk.GetStatus("ltx/text-to-video/ltx-2-5-fast/j-nonjson"));
    Assert.Equal(502, expected["nonJson200"]!["status"]!.GetValue<int>());
    Assert.Equal(502, nonJsonActual["status"]!.GetValue<int>());
    Assert.StartsWith("LTX API error (502): 2xx response with a non-JSON body (HTTP 200):", nonJsonActual["error"]!.GetValue<string>(), StringComparison.Ordinal);

    AssertJsonEqual(expected["uploadMissingFields"], await CaptureAsync(async () =>
      await new LtxVideos(http, new LtxVideoOptions("ltx-key", $"{baseUrl}/ltx-upload-missing"), secrets, env: _ => null).Generate(new VideoGenerateRequest("x", ImageBytes: PngBytes))), "ltx uploadMissingFields");
    AssertJsonEqual(expected["uploadPut403"], await CaptureAsync(async () =>
      await new LtxVideos(http, new LtxVideoOptions("ltx-key", $"{baseUrl}/ltx-upload-403"), secrets, env: _ => null).Generate(new VideoGenerateRequest("x", ImageBytes: PngBytes))), "ltx uploadPut403");
    AssertJsonEqual(expected["unpollableMintedId"], await CaptureAsync(async () =>
      await new LtxVideos(http, new LtxVideoOptions("ltx-key", $"{baseUrl}/ltx-badid"), secrets, env: _ => null).Generate(new JsonObject { ["prompt"] = "x" })), "ltx unpollableMintedId");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) csharpWire.Add(r);
    AssertJsonEqual(nodeWire, csharpWire, "ltx wire");
  }

  [Fact]
  public async Task MinimaxVideosMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    var (server, baseUrl) = await StartServerAsync(async ctx =>
    {
      recorded.Enqueue(await RecordHttpRequestAsync(ctx.Request));
      var path = ctx.Request.Path.Value ?? "";
      ctx.Response.ContentType = "application/json";
      if (path == "/minimax/v2/video_generation")
      {
        await ctx.Response.WriteAsync("""{"task_id":"task-1"}""");
        return;
      }
      if (path == "/minimax-noid/v2/video_generation")
      {
        await ctx.Response.WriteAsync("""{"base_resp":{"status_code":2013,"status_msg":"quota exceeded"}}""");
        return;
      }
      if (path == "/minimax-badid/v2/video_generation")
      {
        await ctx.Response.WriteAsync("""{"task_id":"../escape"}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-queued")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-queued","model":"MiniMax-H3","status":"queued","created_at":1750000000,"updated_at":1750000010}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-running")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-running","model":"MiniMax-H3","status":"running","created_at":1750000000,"updated_at":1750000020}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-done")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-done","model":"MiniMax-H3","status":"succeeded","created_at":1750000000,"updated_at":1750000060,"duration":5,"content":{"url":"https://cdn.minimax.example/v.mp4"}}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-nourl")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-nourl","status":"succeeded","content":{}}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-fail")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-fail","status":"failed","updated_at":1750000050,"error":{"code":1027,"message":"safety policy"}}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-cancel")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-cancel","status":"cancelled","updated_at":1750000055}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-notask")
      {
        await ctx.Response.WriteAsync("""{}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-unknown")
      {
        await ctx.Response.WriteAsync("""{"task":{"id":"t-unknown","status":"paused"}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-401")
      {
        ctx.Response.StatusCode = 401;
        await ctx.Response.WriteAsync("""{"base_resp":{"status_code":1004,"status_msg":"invalid key"}}""");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-500")
      {
        ctx.Response.StatusCode = 500;
        ctx.Response.ContentType = "text/plain";
        await ctx.Response.WriteAsync("backend crash");
        return;
      }
      if (path == "/minimax/v2/query/video_generation/t-nonjson")
      {
        ctx.Response.ContentType = "text/html";
        await ctx.Response.WriteAsync("<html>proxy</html>");
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-media-embeddings.mjs",
      JsonSerializer.Serialize(new { mode = "minimax", baseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) nodeWire.Add(r);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(MinimaxVideos.DefaultBaseUrl, constants["defaultBaseUrl"]!.GetValue<string>());
    Assert.Equal(MinimaxVideos.DefaultModel, constants["defaultModel"]!.GetValue<string>());
    Assert.Equal(constants["models"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), MinimaxVideos.Models);
    Assert.Equal(constants["resolutions"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), MinimaxVideos.Resolutions);
    Assert.Equal(constants["ratios"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), MinimaxVideos.Ratios);
    Assert.Equal(MinimaxVideos.DefaultDurationSeconds, constants["defaultDurationSeconds"]!.GetValue<int>());
    Assert.Equal(MinimaxVideos.DefaultResolution, constants["defaultResolution"]!.GetValue<string>());
    Assert.Equal(MinimaxVideos.DefaultRatio, constants["defaultRatio"]!.GetValue<string>());
    Assert.Equal(MinimaxVideos.DefaultTimeoutMs, constants["defaultTimeoutMs"]!.GetValue<int>());
    AssertSecretsMatch("@molecule/api-ai-video-generation-minimax", expected["secrets"]!.AsArray());

    var secrets = new Secrets(new Bonds([]), new InstalledBonds(["@molecule/api-ai-video-generation-minimax"]));
    using var http = new HttpClient();
    var pNoKey = new MinimaxVideos(http, null, secrets, env: _ => null);
    var pOk = new MinimaxVideos(http, new MinimaxVideoOptions("mm-key", $"{baseUrl}/minimax/"), secrets, env: _ => null);
    var pMax = new MinimaxVideos(http, new MinimaxVideoOptions("mm-key", $"{baseUrl}/minimax", "MiniMax-H3-Max", PromptExpansionMode: "quality"), secrets, env: _ => null);
    Assert.Equal(constants["name"]!.GetValue<string>(), pOk.Name);

    var validations = expected["validations"]!.AsObject();
    AssertJsonEqual(validations["missingKey"], await CaptureAsync(async () => await pNoKey.Generate(new JsonObject { ["prompt"] = "a" })), "mm missingKey");
    AssertJsonEqual(validations["badModel"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["model"] = "MiniMax-H1" })), "mm badModel");
    AssertJsonEqual(validations["expansionOnNonMax"], await CaptureAsync(async () =>
      await new MinimaxVideos(http, new MinimaxVideoOptions("mm-key", $"{baseUrl}/minimax", PromptExpansionMode: "quality"), secrets, env: _ => null).Generate(new JsonObject { ["prompt"] = "a", ["model"] = "MiniMax-H3" })), "mm expansionOnNonMax");
    AssertJsonEqual(validations["durationTooLowH3"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", DurationSeconds: 3))), "mm durationTooLowH3");
    AssertJsonEqual(validations["durationTooLowMax"], await CaptureAsync(async () => await pMax.Generate(new VideoGenerateRequest("a", DurationSeconds: 4))), "mm durationTooLowMax");
    AssertJsonEqual(validations["durationTooHigh"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", DurationSeconds: 16))), "mm durationTooHigh");
    AssertJsonEqual(validations["durationNaN"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", DurationSeconds: double.NaN))), "mm durationNaN");
    AssertJsonEqual(validations["badResolution"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["resolution"] = "hd" })), "mm badResolution");
    AssertJsonEqual(validations["twoKOnLite"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["model"] = "MiniMax-H3-Lite", ["resolution"] = "2560x1440" })), "mm twoKOnLite");
    AssertJsonEqual(validations["p480OnH3"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a", ["resolution"] = "854x480" })), "mm p480OnH3");
    AssertJsonEqual(validations["i2vOnLite"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", Model: "MiniMax-H3-Lite", ImageBytes: PngBytes))), "mm i2vOnLite");
    AssertJsonEqual(validations["infDims"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("a", Width: double.PositiveInfinity, Height: 720))), "mm infDims");

    string[] badIds = ["", "..", "%2e%2e", "a?x", "a#y"];
    var badIdActual = new JsonArray();
    foreach (var id in badIds) badIdActual.Add(await CaptureAsync(async () => await pOk.GetStatus(id)));
    AssertJsonEqual(validations["badIdResults"], badIdActual, "mm badIds");

    AssertJsonEqual(expected["generateDefault"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "a bird" })), "mm generateDefault");
    AssertJsonEqual(expected["generate2KPortrait"], await CaptureAsync(async () => await pOk.Generate(new JsonObject { ["prompt"] = "waterfall", ["resolution"] = "1440x2560", ["durationSeconds"] = 10 })), "mm generate2KPortrait");
    AssertJsonEqual(expected["generateMaxExpansion"], await CaptureAsync(async () => await pMax.Generate(new VideoGenerateRequest("cinematic", Width: 2520, Height: 1080))), "mm generateMaxExpansion");
    AssertJsonEqual(expected["generateI2VMmFile"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("dance", Model: "MiniMax-H3-Highspeed", ImageString: "mm_file://file-123", Resolution: "854x480"))), "mm generateI2VMmFile");
    AssertJsonEqual(expected["generateI2VRawPng"], await CaptureAsync(async () => await pOk.Generate(new VideoGenerateRequest("smile", Model: "MiniMax-H3-Highspeed", ImageBytes: PngBytes))), "mm generateI2VRawPng");

    AssertJsonEqual(expected["statusQueued"], await CaptureAsync(async () => await pOk.GetStatus("t-queued")), "mm statusQueued");
    AssertJsonEqual(expected["statusRunning"], await CaptureAsync(async () => await pOk.GetStatus("t-running")), "mm statusRunning");
    AssertJsonEqual(expected["statusSucceeded"], await CaptureAsync(async () => await pOk.GetStatus("t-done")), "mm statusSucceeded");
    AssertJsonEqual(expected["statusSucceededNoUrl"], await CaptureAsync(async () => await pOk.GetStatus("t-nourl")), "mm statusSucceededNoUrl");
    AssertJsonEqual(expected["statusFailed"], await CaptureAsync(async () => await pOk.GetStatus("t-fail")), "mm statusFailed");
    AssertJsonEqual(expected["statusCancelled"], await CaptureAsync(async () => await pOk.GetStatus("t-cancel")), "mm statusCancelled");
    AssertJsonEqual(expected["statusNoTask"], await CaptureAsync(async () => await pOk.GetStatus("t-notask")), "mm statusNoTask");
    AssertJsonEqual(expected["statusUnknown"], await CaptureAsync(async () => await pOk.GetStatus("t-unknown")), "mm statusUnknown");
    AssertJsonEqual(expected["http401BaseResp"], await CaptureAsync(async () => await pOk.GetStatus("t-401")), "mm http401BaseResp");
    AssertJsonEqual(expected["http500Plain"], await CaptureAsync(async () => await pOk.GetStatus("t-500")), "mm http500Plain");

    var nonJsonActual = await CaptureAsync(async () => await pOk.GetStatus("t-nonjson"));
    Assert.Equal(502, expected["nonJson200"]!["status"]!.GetValue<int>());
    Assert.Equal(502, nonJsonActual["status"]!.GetValue<int>());
    Assert.StartsWith("MiniMax API error (502): 2xx response with a non-JSON body (HTTP 200):", nonJsonActual["error"]!.GetValue<string>(), StringComparison.Ordinal);

    AssertJsonEqual(expected["missingTaskId"], await CaptureAsync(async () =>
      await new MinimaxVideos(http, new MinimaxVideoOptions("mm-key", $"{baseUrl}/minimax-noid"), secrets, env: _ => null).Generate(new JsonObject { ["prompt"] = "x" })), "mm missingTaskId");
    AssertJsonEqual(expected["unpollableTaskId"], await CaptureAsync(async () =>
      await new MinimaxVideos(http, new MinimaxVideoOptions("mm-key", $"{baseUrl}/minimax-badid"), secrets, env: _ => null).Generate(new JsonObject { ["prompt"] = "x" })), "mm unpollableTaskId");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var r)) csharpWire.Add(r);
    AssertJsonEqual(nodeWire, csharpWire, "minimax wire");
  }

  private sealed class DelegateLocalWorker(
    Func<string[], ResolvedLocalEmbeddingsOptions, CancellationToken, Task<JsonNode?>> extract,
    Action? onDispose = null) : ILocalEmbeddingsWorker
  {
    public Task<JsonNode?> ExtractBatchAsync(string[] batch, ResolvedLocalEmbeddingsOptions config, CancellationToken cancel = default) =>
      extract(batch, config, cancel);

    public ValueTask DisposeAsync()
    {
      onDispose?.Invoke();
      return ValueTask.CompletedTask;
    }
  }

  [Fact]
  public async Task LocalEmbeddingsMatchesPublishedContract()
  {
    var expected = (await Published.RunJson(
      "ai-media-embeddings.mjs",
      JsonSerializer.Serialize(new { mode = "local", baseUrl = "", tmpDir = "" }))).AsObject();

    int spawnCount = 0;
    var batchSizes = new List<int>();
    Task<ILocalEmbeddingsWorker> MakeWorker(ResolvedLocalEmbeddingsOptions cfg, CancellationToken ct)
    {
      spawnCount++;
      return Task.FromResult<ILocalEmbeddingsWorker>(new DelegateLocalWorker((batch, _, _) =>
      {
        batchSizes.Add(batch.Length);
        var arr = new JsonArray();
        foreach (var text in batch)
        {
          var vec = new JsonArray { text.Length };
          for (int i = 1; i < 384; i++) vec.Add(0);
          arr.Add(vec);
        }
        return Task.FromResult<JsonNode?>(arr);
      }));
    }

    var pDefault = new LocalEmbeddings(null, MakeWorker, env: _ => null);
    var pCustom = new LocalEmbeddings(new LocalEmbeddingsOptions(Model: "Xenova/all-MiniLM-L6-v2"), MakeWorker, env: _ => null);
    var pEnv = new LocalEmbeddings(null, MakeWorker, env: k => k == "MOL_EMBEDDINGS_LOCAL_MODEL" ? "mirror/bge" : null);

    Assert.Equal(expected["name"]!.GetValue<string>(), pDefault.Name);
    Assert.Equal("cls", pDefault.Settings.Pooling);
    Assert.True(pDefault.Settings.Normalize);
    Assert.Equal(32, pDefault.Settings.BatchSize);
    Assert.Equal(1, pDefault.Settings.InferenceThreads);
    Assert.Equal(300_000, pDefault.Settings.RequestTimeoutMs);

    static JsonObject ResultToJson(Hosted.EmbeddingResult r) => new()
    {
      ["embeddings"] = JsonSerializer.SerializeToNode(r.Embeddings),
      ["model"] = r.Model,
      ["usage"] = new JsonObject { ["promptTokens"] = (int)r.Usage.PromptTokens, ["totalTokens"] = (int)r.Usage.TotalTokens },
    };

    AssertJsonEqual(expected["emptyDefault"], ResultToJson(await pDefault.EmbedBatch([])), "local emptyDefault");
    AssertJsonEqual(expected["emptyDocs"], JsonSerializer.SerializeToNode(await pDefault.EmbedDocuments([])), "local emptyDocs");
    AssertJsonEqual(expected["emptyCustom"], ResultToJson(await pCustom.EmbedBatch([])), "local emptyCustom");
    AssertJsonEqual(expected["emptyEnv"], ResultToJson(await pEnv.EmbedBatch([])), "local emptyEnv");
    Assert.Equal(0, spawnCount);

    await pDefault.CloseAsync();
    AssertJsonEqual(expected["closedEmbed"], await CaptureAsync(async () => ResultToJson(await pDefault.EmbedBatch(["x"]))), "local closedEmbed");
    AssertJsonEqual(expected["closedQuery"], await CaptureAsync(async () => JsonSerializer.SerializeToNode(await pDefault.EmbedQuery("x"))), "local closedQuery");
    AssertJsonEqual(expected["closedDocs"], await CaptureAsync(async () => JsonSerializer.SerializeToNode(await pDefault.EmbedDocuments(["x"]))), "local closedDocs");

    // Batching, single-flight worker reuse, env parsing & offline localModelPath
    var pBatched = new LocalEmbeddings(
      new LocalEmbeddingsOptions(BatchSize: 32, LocalModelPath: "/models", CacheDir: "/cache", InferenceThreads: 2),
      MakeWorker,
      env: _ => null);
    Assert.Equal("/models", pBatched.Settings.LocalModelPath);
    Assert.False(pBatched.Settings.AllowRemoteModels);
    Assert.Equal("/cache", pBatched.Settings.CacheDir);
    Assert.Equal(2, pBatched.Settings.InferenceThreads);

    var texts = Enumerable.Range(1, 100).Select(i => new string('x', i)).ToArray();
    var vectors = await pBatched.EmbedDocuments(texts);
    Assert.Equal(100, vectors.Length);
    Assert.Equal(new[] { 32, 32, 32, 4 }, batchSizes);
    Assert.Equal(1, spawnCount);
    Assert.Equal(texts.Select(t => (double)t.Length).ToArray(), vectors.Select(v => v[0]).ToArray());

    // Malformed / zero env values fall back safely
    var pMalformedEnv = new LocalEmbeddings(
      null,
      MakeWorker,
      env: k => k switch
      {
        "MOL_EMBEDDINGS_LOCAL_BATCH_SIZE" => "lots",
        "MOL_EMBEDDINGS_LOCAL_THREADS" => "0",
        "MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS" => "-5",
        _ => null,
      });
    Assert.Equal(32, pMalformedEnv.Settings.BatchSize);
    Assert.Equal(1, pMalformedEnv.Settings.InferenceThreads);
    Assert.Equal(300_000, pMalformedEnv.Settings.RequestTimeoutMs);

    // Retry after transient load failure
    int attempts = 0;
    var pRetry = new LocalEmbeddings(null, (cfg, ct) =>
    {
      attempts++;
      if (attempts == 1) return Task.FromException<ILocalEmbeddingsWorker>(new InvalidOperationException("network blip"));
      return MakeWorker(cfg, ct);
    }, env: _ => null);
    var blip = await Assert.ThrowsAsync<InvalidOperationException>(() => pRetry.EmbedQuery("x"));
    Assert.Equal("network blip", blip.Message);
    var recovered = await pRetry.EmbedQuery("hello");
    Assert.Equal(384, recovered.Length);
    Assert.Equal(5, recovered[0]);

    // Non-numeric tensor validation
    var pBadTensor = new LocalEmbeddings(null, (_, _) =>
      Task.FromResult<ILocalEmbeddingsWorker>(new DelegateLocalWorker((_, _, _) =>
        Task.FromResult<JsonNode?>(JsonNode.Parse("""[["not a number"]]""")))), env: _ => null);
    var badErr = await Assert.ThrowsAsync<InvalidOperationException>(() => pBadTensor.EmbedQuery("x"));
    Assert.Equal("Embedding model output must be a batch of numeric vectors", badErr.Message);

    // Timeout terminates worker and next call spawns a fresh worker
    int timeoutSpawns = 0;
    int disposedWorkers = 0;
    var pTimeout = new LocalEmbeddings(
      new LocalEmbeddingsOptions(RequestTimeoutMs: 40),
      (_, _) =>
      {
        int id = ++timeoutSpawns;
        return Task.FromResult<ILocalEmbeddingsWorker>(new DelegateLocalWorker(async (batch, _, ct) =>
        {
          if (id == 1) await Task.Delay(Timeout.Infinite, ct);
          return JsonSerializer.SerializeToNode(batch.Select(t => new double[] { t.Length }).ToArray());
        }, () => disposedWorkers++));
      },
      env: _ => null);
    var toEx = await Assert.ThrowsAsync<TimeoutException>(() => pTimeout.EmbedQuery("slow"));
    Assert.Equal("Local embeddings request timed out after 40ms", toEx.Message);
    Assert.Equal(1, disposedWorkers);
    var freshVec = await pTimeout.EmbedQuery("fast");
    Assert.Equal(new[] { 4.0 }, freshVec);
    Assert.Equal(2, timeoutSpawns);

    await pCustom.CloseAsync();
    await pEnv.CloseAsync();
    await pBatched.CloseAsync();
    await pRetry.CloseAsync();
    await pTimeout.CloseAsync();
  }

  private sealed class FakeGemmaBackend(
    List<string[]> textBatches,
    List<(string? Text, int? ImageLen, int? AudioLen)> multimodalCalls,
    bool omitSentenceEmbedding = false) : IEmbeddingGemmaBackend
  {
    private static double[] UnitVector(int seed)
    {
      var raw = Enumerable.Range(0, 768).Select(i => i == 0 ? (double)seed : 1.0).ToArray();
      double norm = Math.Sqrt(raw.Sum(v => v * v));
      return raw.Select(v => v / norm).ToArray();
    }

    public Task<JsonNode?> EmbedTextsAsync(string[] texts, CancellationToken cancel = default)
    {
      textBatches.Add(texts);
      if (omitSentenceEmbedding) return Task.FromResult<JsonNode?>(new JsonObject { ["last_hidden_state"] = new JsonObject() });
      var rows = new JsonArray(texts.Select(t => JsonSerializer.SerializeToNode(UnitVector(t.Length))!).ToArray());
      return Task.FromResult<JsonNode?>(new JsonObject { ["sentence_embedding"] = rows });
    }

    public Task<JsonNode?> EmbedMultimodalAsync(string? text, byte[]? imageBytes, float[]? audioSamples, CancellationToken cancel = default)
    {
      multimodalCalls.Add((text, imageBytes?.Length, audioSamples?.Length));
      var rows = new JsonArray(JsonSerializer.SerializeToNode(UnitVector(7))!);
      return Task.FromResult<JsonNode?>(new JsonObject { ["sentence_embedding"] = rows });
    }
  }

  [Fact]
  public async Task EmbeddingGemmaMatchesPublishedContract()
  {
    var wav16Stereo = BuildWav(48000, 2, 16, 24);
    var (server, baseUrl) = await StartServerAsync(async ctx =>
    {
      if (ctx.Request.Path.Value == "/media/clip.wav")
      {
        ctx.Response.ContentType = "audio/wav";
        await ctx.Response.Body.WriteAsync(wav16Stereo);
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    await using var serverScope = server;

    var tmpDir = Directory.CreateTempSubdirectory("mol-gemma-test-");
    try
    {
      var expected = (await Published.RunJson(
        "ai-media-embeddings.mjs",
        JsonSerializer.Serialize(new { mode = "embeddinggemma", baseUrl, tmpDir = tmpDir.FullName }))).AsObject();

      using var http = new HttpClient();
      var pDefault = new EmbeddingGemma(http, null, null, env: _ => null);
      var pImage = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Modalities: ["image"]), null, env: _ => null);
      var pEnvMod = new EmbeddingGemma(http, null, null, env: k => k == "MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES" ? "image, audio" : null);

      var constants = expected["constants"]!.AsObject();
      Assert.Equal(constants["name"]!.GetValue<string>(), pDefault.Name);
      Assert.Equal(EmbeddingGemma.DefaultModel, constants["defaultModel"]!.GetValue<string>());
      Assert.Equal(constants["matryoshkaDimensions"]!.AsArray().Select(n => n!.GetValue<int>()).ToArray(), EmbeddingGemma.MatryoshkaDimensions);
      Assert.Equal(EmbeddingGemma.AudioSampleRate, constants["audioSampleRate"]!.GetValue<int>());
      Assert.Equal(constants["defaultModalities"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), pDefault.Modalities);
      Assert.Equal(constants["imageModalities"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), pImage.Modalities);
      Assert.Equal(constants["envModalities"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), pEnvMod.Modalities);

      // Matryoshka
      var rawVec = Enumerable.Range(0, 768).Select(i => i == 0 ? 3.0 : 1.0).ToArray();
      double norm = Math.Sqrt(rawVec.Sum(v => v * v));
      var unitVec = rawVec.Select(v => v / norm).ToArray();
      AssertJsonEqual(expected["matryoshka"], new JsonObject
      {
        ["same768"] = RoundNums(EmbeddingGemma.TruncateEmbedding(unitVec, 768).Take(6)),
        ["trunc512"] = RoundNums(EmbeddingGemma.TruncateEmbedding(unitVec, 512).Take(6)),
        ["trunc256"] = RoundNums(EmbeddingGemma.TruncateEmbedding(unitVec, 256).Take(6)),
        ["trunc128"] = RoundNums(EmbeddingGemma.TruncateEmbedding(unitVec, 128).Take(6)),
        ["zeroVec"] = JsonSerializer.SerializeToNode(EmbeddingGemma.TruncateEmbedding([0, 0, 0, 0], 2)),
      }, "gemma matryoshka");

      // Prefixes
      string[] tasks = ["search", "question-answering", "fact-checking", "code-retrieval", "classification", "clustering", "similarity"];
      var prefixTable = new JsonObject();
      foreach (var task in tasks)
      {
        prefixTable[task] = new JsonObject
        {
          ["query"] = EmbeddingGemma.ApplyTaskPrefix("hello", task, "query"),
          ["document"] = EmbeddingGemma.ApplyTaskPrefix("hello", task, "document"),
        };
      }
      AssertJsonEqual(expected["prefixes"], new JsonObject
      {
        ["isTask"] = JsonSerializer.SerializeToNode(tasks.Concat(["searching", ""]).Select(EmbeddingGemma.IsEmbeddingTask)),
        ["table"] = prefixTable,
        ["alreadyTask"] = EmbeddingGemma.ApplyTaskPrefix("task: fact checking | query: x", "search", "query"),
        ["alreadyTitle"] = EmbeddingGemma.ApplyTaskPrefix("title: doc | text: x", "search", "document"),
      }, "gemma prefixes");

      // Media decoding, resampling, HTTP & file loading
      var wav8 = BuildWav(16000, 1, 8, 8);
      var wav24 = BuildWav(16000, 1, 24, 8);
      var wav32Int = BuildWav(16000, 1, 32, 8);
      var wav32Float = BuildWav(16000, 1, 32, 8, audioFormat: 3);
      var wav64Float = BuildWav(16000, 1, 64, 8, audioFormat: 3);
      var wavExtensible = BuildWav(16000, 1, 16, 8, audioFormat: 1, extensiblePcm: true);
      var badFormatWav = BuildWav(16000, 1, 8, 8, audioFormat: 7);
      var localWavPath = Path.Combine(tmpDir.FullName, "gemma-clip.wav");

      AssertJsonEqual(expected["media"], new JsonObject
      {
        ["wav8"] = RoundNums(EmbeddingGemma.DecodeWav(wav8).Samples),
        ["wav16StereoResampled"] = RoundNums(EmbeddingGemma.Resample(EmbeddingGemma.DecodeWav(wav16Stereo), 16000)),
        ["wav24"] = RoundNums(EmbeddingGemma.DecodeWav(wav24).Samples),
        ["wav32Int"] = RoundNums(EmbeddingGemma.DecodeWav(wav32Int).Samples),
        ["wav32Float"] = RoundNums(EmbeddingGemma.DecodeWav(wav32Float).Samples),
        ["wav64Float"] = RoundNums(EmbeddingGemma.DecodeWav(wav64Float).Samples),
        ["wavExtensible"] = RoundNums(EmbeddingGemma.DecodeWav(wavExtensible).Samples),
        ["nonWavErr"] = CaptureSync(() => { EmbeddingGemma.DecodeWav(new byte[] { 1, 2, 3, 4 }); return null; }),
        ["badFormatErr"] = CaptureSync(() => { EmbeddingGemma.DecodeWav(badFormatWav); return null; }),
        ["httpBytes"] = Convert.ToBase64String(await EmbeddingGemma.ReadMediaBytesAsync(http, new EmbeddingGemmaMediaSource(UriOrPath: $"{baseUrl}/media/clip.wav"))),
        ["http404"] = await CaptureAsync(async () => JsonValue.Create(Convert.ToBase64String(await EmbeddingGemma.ReadMediaBytesAsync(http, new EmbeddingGemmaMediaSource(UriOrPath: $"{baseUrl}/media/missing.wav"))))),
        ["loadAudioFile"] = RoundNums(await EmbeddingGemma.LoadAudioAsync(http, new EmbeddingGemmaMediaSource(UriOrPath: localWavPath))),
        ["loadAudioHttp"] = RoundNums(await EmbeddingGemma.LoadAudioAsync(http, new EmbeddingGemmaMediaSource(UriOrPath: $"{baseUrl}/media/clip.wav", MimeType: "audio/x-wav"))),
        ["loadAudioBadMime"] = await CaptureAsync(async () => RoundNums(await EmbeddingGemma.LoadAudioAsync(http, new EmbeddingGemmaMediaSource(Bytes: wav8, MimeType: "audio/mpeg")))),
      }, "gemma media");

      // Validations
      static JsonObject EmbResultJson(Hosted.EmbeddingResult r) => new()
      {
        ["embeddings"] = JsonSerializer.SerializeToNode(r.Embeddings),
        ["model"] = r.Model,
        ["usage"] = new JsonObject { ["promptTokens"] = (int)r.Usage.PromptTokens, ["totalTokens"] = (int)r.Usage.TotalTokens },
      };

      AssertJsonEqual(expected["validations"], new JsonObject
      {
        ["videoModality"] = CaptureSync(() => { _ = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Modalities: ["video"]), null, env: _ => null); return null; }),
        ["badModality"] = CaptureSync(() => { _ = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Modalities: ["3d"]), null, env: _ => null); return null; }),
        ["badDtype"] = CaptureSync(() => { _ = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Dtype: "int8"), null, env: _ => null); return null; }),
        ["badDevice"] = CaptureSync(() => { _ = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Device: "cuda"), null, env: _ => null); return null; }),
        ["badTask"] = CaptureSync(() => { _ = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Task: "searching"), null, env: _ => null); return null; }),
        ["badDimensions"] = CaptureSync(() => { _ = new EmbeddingGemma(http, new EmbeddingGemmaOptions(Dimensions: 64), null, env: _ => null); return null; }),
        ["emptyEmbed"] = EmbResultJson(await pDefault.EmbedBatch([])),
        ["emptyDocs"] = JsonSerializer.SerializeToNode(await pDefault.EmbedDocuments([])),
        ["contentVideo"] = await CaptureAsync(async () => EmbResultJson(await pDefault.EmbedContent([new EmbeddingGemmaContentInput(Video: new EmbeddingGemmaMediaSource(Bytes: [1]))]))),
        ["contentEmpty"] = await CaptureAsync(async () => EmbResultJson(await pDefault.EmbedContent([new EmbeddingGemmaContentInput()]))),
        ["contentImageDisabled"] = await CaptureAsync(async () => EmbResultJson(await pDefault.EmbedContent([new EmbeddingGemmaContentInput(Image: new EmbeddingGemmaMediaSource(Bytes: [1]))]))),
        ["contentAudioDisabled"] = await CaptureAsync(async () => EmbResultJson(await pDefault.EmbedContent([new EmbeddingGemmaContentInput(Audio: new EmbeddingGemmaMediaSource(Bytes: [1]))]))),
      }, "gemma validations");

      // Full backend execution: batching, prefixing, multimodal interleaving, truncation, single-flight retry, output validation
      var textBatches = new List<string[]>();
      var multimodalCalls = new List<(string? Text, int? ImageLen, int? AudioLen)>();
      int loadAttempts = 0;
      var pMulti = new EmbeddingGemma(
        http,
        new EmbeddingGemmaOptions(Modalities: ["image", "audio"], BatchSize: 2),
        (_, _) =>
        {
          loadAttempts++;
          if (loadAttempts == 1) return Task.FromException<IEmbeddingGemmaBackend>(new InvalidOperationException("download failed"));
          return Task.FromResult<IEmbeddingGemmaBackend>(new FakeGemmaBackend(textBatches, multimodalCalls));
        },
        env: _ => null);

      var failLoad = await Assert.ThrowsAsync<InvalidOperationException>(() => pMulti.EmbedQuery("red planet?"));
      Assert.Equal("download failed", failLoad.Message);

      var qVec = await pMulti.EmbedQuery("red planet?");
      Assert.Equal(768, qVec.Length);
      Assert.Equal(2, loadAttempts);
      Assert.Equal(new[] { "task: search result | query: red planet?" }, textBatches[0]);

      var docs = await pMulti.EmbedDocuments(["a", "bb", "ccc", "dddd", "eeeee"]);
      Assert.Equal(5, docs.Length);
      Assert.Equal(new[] { 1, 2, 2, 1 }, textBatches.Select(b => b.Length).ToArray());

      var interleaveRes = await pMulti.EmbedContent(
        [
          new EmbeddingGemmaContentInput(
            Text: "my cats",
            Image: new EmbeddingGemmaMediaSource(Bytes: JpegBytes, MimeType: "image/jpeg"),
            Audio: new EmbeddingGemmaMediaSource(UriOrPath: $"{baseUrl}/media/clip.wav", MimeType: "audio/wav")),
        ],
        dimensions: 256,
        inputType: "query");
      var v256 = Assert.Single(interleaveRes.Embeddings);
      Assert.Equal(256, v256.Length);
      Assert.Equal(1.0, Math.Sqrt(v256.Sum(x => x * x)), 5);
      var call = Assert.Single(multimodalCalls);
      Assert.Equal("task: search result | query: my cats <|image|> <|audio|>", call.Text);
      Assert.Equal(JpegBytes.Length, call.ImageLen);
      Assert.Equal(8, call.AudioLen);

      var pMissingField = new EmbeddingGemma(
        http,
        null,
        (_, _) => Task.FromResult<IEmbeddingGemmaBackend>(new FakeGemmaBackend([], [], omitSentenceEmbedding: true)),
        env: _ => null);
      var missingOutEx = await Assert.ThrowsAsync<InvalidOperationException>(() => pMissingField.EmbedQuery("text"));
      Assert.Equal("EmbeddingGemma: model output is missing sentence_embedding", missingOutEx.Message);
    }
    finally
    {
      tmpDir.Delete(true);
    }
  }
}
