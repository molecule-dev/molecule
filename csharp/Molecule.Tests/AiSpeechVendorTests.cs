using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net.WebSockets;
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

public sealed class AiSpeechVendorTests
{
  private static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
  };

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
      case Audio8SpeechError a:
        obj["status"] = a.Status;
        if (a.Code is not null) obj["code"] = a.Code;
        break;
      case Confucius4SpeechError c:
        obj["status"] = c.Status;
        break;
      case NemoSpeechError n:
        obj["status"] = n.Status;
        if (n.Code is not null) obj["code"] = n.Code;
        break;
      case WhistleWavError w:
        obj["code"] = w.Code;
        break;
      case WhistleEngineError e:
        obj["code"] = e.Code;
        break;
    }
    return obj;
  }

  private static JsonArray EventsToJson(List<SpeechStreamEvent> events)
  {
    var arr = new JsonArray();
    foreach (var evt in events)
    {
      var obj = new JsonObject { ["type"] = evt.Type };
      if (evt.Text is not null) obj["text"] = evt.Text;
      if (evt.Message is not null) obj["message"] = evt.Message;
      if (evt.Words is not null)
      {
        var words = new JsonArray();
        foreach (var w in evt.Words)
        {
          var wObj = new JsonObject { ["word"] = w.Word, ["start"] = w.Start, ["end"] = w.End };
          if (w.Speaker is not null) wObj["speaker"] = w.Speaker;
          words.Add(wObj);
        }
        obj["words"] = words;
      }
      arr.Add(obj);
    }
    return arr;
  }

  private static async Task<JsonArray> DrainStreamAsync(IAsyncEnumerable<SpeechStreamEvent> stream)
  {
    var events = new List<SpeechStreamEvent>();
    await foreach (var evt in stream) events.Add(evt);
    return EventsToJson(events);
  }

  private static async IAsyncEnumerable<byte[]> ChunkIterable(byte[] bytes, int[] sizes)
  {
    int offset = 0;
    int i = 0;
    while (offset < bytes.Length)
    {
      int size = sizes[i % sizes.Length];
      int len = Math.Min(size, bytes.Length - offset);
      var slice = new byte[len];
      Array.Copy(bytes, offset, slice, 0, len);
      await Task.Yield();
      yield return slice;
      offset += len;
      i++;
    }
  }

  private static byte[] BuildPcmWav(int sampleRate, int channels, int bitsPerSample, int frames, ushort audioFormat = 1)
  {
    int bytesPerSample = bitsPerSample / 8;
    int dataBytes = frames * channels * bytesPerSample;
    var output = new byte[44 + dataBytes];
    "RIFF"u8.CopyTo(output.AsSpan(0, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(4, 4), (uint)(36 + dataBytes));
    "WAVE"u8.CopyTo(output.AsSpan(8, 4));
    "fmt "u8.CopyTo(output.AsSpan(12, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(16, 4), 16u);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(20, 2), audioFormat);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(22, 2), (ushort)channels);
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(24, 4), (uint)sampleRate);
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(28, 4), (uint)(sampleRate * channels * bytesPerSample));
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(32, 2), (ushort)(channels * bytesPerSample));
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(34, 2), (ushort)bitsPerSample);
    "data"u8.CopyTo(output.AsSpan(36, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(40, 4), (uint)dataBytes);
    for (int f = 0; f < frames; f++)
    {
      for (int c = 0; c < channels; c++)
      {
        int pos = 44 + (f * channels + c) * bytesPerSample;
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

  private static byte[] MakePcm16Bytes(int sampleCount)
  {
    var output = new byte[sampleCount * 2];
    for (int i = 0; i < sampleCount; i++)
    {
      BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(i * 2, 2), (short)(((i * 257) % 20000) - 10000));
    }
    return output;
  }

  private static JsonArray RoundFloats(float[] arr, int digits = 5)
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

  private static async Task<(WebSocketMessageType Type, byte[] Payload)?> ReceiveFullMessageAsync(WebSocket ws, CancellationToken ct)
  {
    var buffer = new byte[16384];
    using var ms = new MemoryStream();
    try
    {
      while (ws.State is WebSocketState.Open or WebSocketState.CloseSent)
      {
        var res = await ws.ReceiveAsync(buffer, ct);
        if (res.MessageType == WebSocketMessageType.Close) return null;
        ms.Write(buffer, 0, res.Count);
        if (res.EndOfMessage) return (res.MessageType, ms.ToArray());
      }
      return null;
    }
    catch (Exception)
    {
      return null;
    }
  }

  private static async Task SendTextAsync(WebSocket ws, string text, CancellationToken ct)
  {
    await ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, ct);
  }

  private static async Task CloseSafeAsync(WebSocket ws, int code, string reason)
  {
    try
    {
      using var cts = new CancellationTokenSource(500);
      await ws.CloseAsync((WebSocketCloseStatus)code, reason, cts.Token);
    }
    catch (Exception) { }
  }

  private static async Task<(WebApplication Server, string BaseUrl, string WsBaseUrl)> StartServerAsync(RequestDelegate handler)
  {
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    var app = builder.Build();
    app.UseWebSockets();
    app.Run(handler);
    await app.StartAsync();
    var baseUrl = app.Urls.Single().TrimEnd('/');
    var wsBaseUrl = "ws://" + baseUrl["http://".Length..];
    return (app, baseUrl, wsBaseUrl);
  }

  private static async Task<JsonArray> ReadMultipartAsync(HttpRequest request)
  {
    var mediaType = MediaTypeHeaderValue.Parse(request.ContentType!);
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
    return parts;
  }

  [Fact]
  public async Task Audio8SpeechMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    var (server, baseUrl, wsBaseUrl) = await StartServerAsync(async ctx =>
    {
      if (!ctx.WebSockets.IsWebSocketRequest)
      {
        ctx.Response.StatusCode = 400;
        return;
      }
      var path = ctx.Request.Path.Value ?? "";
      using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
      var frames = new JsonArray();
      using var safety = new CancellationTokenSource(TimeSpan.FromSeconds(5));
      while (await ReceiveFullMessageAsync(ws, safety.Token) is { } msg)
      {
        var text = Encoding.UTF8.GetString(msg.Payload);
        var json = JsonNode.Parse(text)!.AsObject();
        frames.Add(json);
        var type = json["type"]?.ToString();
        if (path == "/audio8/server-error" && type == "session.update")
        {
          await SendTextAsync(ws, """{"type":"error","error":{"message":"GPU overloaded"}}""", safety.Token);
          await CloseSafeAsync(ws, 1000, "");
          break;
        }
        if (path == "/audio8/premature-close" && type == "session.update")
        {
          await CloseSafeAsync(ws, 1011, "crashed");
          break;
        }
        if (type == "input_audio_buffer.commit" && json["final"]?.GetValueKind() == JsonValueKind.True)
        {
          if (path == "/audio8/ok")
          {
            await SendTextAsync(ws, """{"type":"transcription.delta","delta":"ni"}""", safety.Token);
            await SendTextAsync(ws, """{"type":"transcription.delta","delta":"hao"}""", safety.Token);
            await SendTextAsync(ws, """{"type":"transcription.done","text":"nihao"}""", safety.Token);
            await CloseSafeAsync(ws, 1000, "");
            break;
          }
          if (path == "/audio8/transcribe")
          {
            await SendTextAsync(ws, """{"type":"transcription.done","text":"hello world"}""", safety.Token);
            await CloseSafeAsync(ws, 1000, "");
            break;
          }
        }
      }
      if (path is "/audio8/ok" or "/audio8/transcribe")
      {
        recorded.Enqueue(new JsonObject { ["path"] = path, ["frames"] = frames });
      }
    });
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-speech-vendors.mjs",
      JsonSerializer.Serialize(new { mode = "audio8", baseUrl, wsBaseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var item)) nodeWire.Add(item);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(Audio8SpeechProvider.DefaultRealtimeUrl, constants["defaultRealtimeUrl"]!.GetValue<string>());
    Assert.Equal(Audio8SpeechProvider.DefaultTargetDelayMs, constants["defaultTargetDelayMs"]!.GetValue<int>());
    Assert.Equal(Audio8SpeechProvider.DefaultModel, constants["defaultModel"]!.GetValue<string>());
    Assert.Equal(Audio8SpeechProvider.DefaultFinalTimeoutMs, constants["defaultFinalTimeoutMs"]!.GetValue<int>());
    AssertSecretsMatch("@molecule/api-ai-speech-audio8", expected["secrets"]!.AsArray());

    var helpers = expected["helpers"]!.AsObject();
    var langArgs = new (string? Lang, string Fallback)[]
    {
      (null, "en"), ("", "zh"), ("zh-CN", "en"), ("en_US", "zh"), ("fr", "en"),
    };
    for (int i = 0; i < langArgs.Length; i++)
    {
      var (lang, fb) = langArgs[i];
      AssertJsonEqual(helpers["lang"]![i], CaptureSync(() => JsonValue.Create(Audio8SpeechProvider.ToAudio8Language(lang, fb))), $"audio8 lang[{i}]");
    }

    var delayArgs = new[] { 240.0, 320, 360, 480, 560, 200, 600, 300, 480.5, double.NaN };
    for (int i = 0; i < delayArgs.Length; i++)
    {
      var d = delayArgs[i];
      AssertJsonEqual(helpers["delay"]![i], CaptureSync(() => JsonValue.Create(Audio8SpeechProvider.AssertTargetDelay(d))), $"audio8 delay[{i}]");
    }

    var wav48Stereo = BuildPcmWav(48000, 2, 16, 480);
    var wav8Bit = BuildPcmWav(16000, 1, 8, 16);
    var pcm48 = MakePcm16Bytes(4800);

    Assert.True(SpeechPcm.IsWav(wav48Stereo));
    Assert.False(SpeechPcm.IsWav(new byte[] { 1, 2, 3 }));
    var decoded48 = SpeechPcm.DecodeWav(wav48Stereo);
    AssertJsonEqual(helpers["decoded48"], new JsonObject
    {
      ["sampleRate"] = decoded48.SampleRate,
      ["channels"] = decoded48.Channels,
      ["samplesBase64"] = Convert.ToBase64String(SpeechPcm.SamplesToBytes(decoded48.Samples)),
    }, "audio8 decoded48");
    AssertJsonEqual(helpers["decodeNonWav"], CaptureSync(() => { SpeechPcm.DecodeWav(new byte[] { 1, 2, 3 }); return null; }), "audio8 decodeNonWav");
    AssertJsonEqual(helpers["decode8Bit"], CaptureSync(() => { SpeechPcm.DecodeWav(wav8Bit); return null; }), "audio8 decode8Bit");
    Assert.Equal(helpers["wavToTargetPcm"]!.GetValue<string>(), Convert.ToBase64String(SpeechPcm.WavToTargetPcm(wav48Stereo)));

    var resampler = new Pcm16Resampler(48000, 16000);
    var rp1 = resampler.Push(pcm48[..3001]);
    var rp2 = resampler.Push(pcm48[3001..]);
    var rf = resampler.Flush();
    var rAll = new byte[rp1.Length + rp2.Length + rf.Length];
    Array.Copy(rp1, 0, rAll, 0, rp1.Length);
    Array.Copy(rp2, 0, rAll, rp1.Length, rp2.Length);
    Array.Copy(rf, 0, rAll, rp1.Length + rp2.Length, rf.Length);
    Assert.Equal(helpers["resamplerAll"]!.GetValue<string>(), Convert.ToBase64String(rAll));
    AssertJsonEqual(helpers["resamplerInvalid"], CaptureSync(() => { _ = new Pcm16Resampler(0, 16000); return null; }), "audio8 resamplerInvalid");

    var pOk = new Audio8SpeechProvider(new Audio8SpeechOptions(
      RealtimeUrl: $"{wsBaseUrl}/audio8/ok",
      TargetDelayMs: 320,
      ChunkMs: 100,
      Model: "custom-audio8"), env: _ => null);
    Assert.Equal(constants["name"]!.GetValue<string>(), pOk.Name);
    Assert.False(pOk.StreamingAppendOnly);

    AssertJsonEqual(expected["streamOk"], await CaptureAsync(async () =>
      await DrainStreamAsync(pOk.TranscribeStream(ChunkIterable(pcm48, [3001, 6599]), new SpeechStreamParams(SampleRate: 48000, Language: "zh-CN")))), "audio8 streamOk");

    var pTranscribe = new Audio8SpeechProvider(new Audio8SpeechOptions(
      RealtimeUrl: $"{wsBaseUrl}/audio8/transcribe",
      DefaultLanguage: "en"), env: _ => null);
    AssertJsonEqual(expected["transcribeOk"], await CaptureAsync(async () =>
      await pTranscribe.Transcribe(wav48Stereo)), "audio8 transcribeOk");

    var pErr = new Audio8SpeechProvider(new Audio8SpeechOptions(RealtimeUrl: $"{wsBaseUrl}/audio8/server-error"), env: _ => null);
    AssertJsonEqual(expected["streamServerError"], await CaptureAsync(async () =>
      await DrainStreamAsync(pErr.TranscribeStream(ChunkIterable(MakePcm16Bytes(1600), [3200])))), "audio8 streamServerError");
    AssertJsonEqual(expected["transcribeServerError"], await CaptureAsync(async () =>
      await pErr.Transcribe(wav48Stereo)), "audio8 transcribeServerError");

    var pClose = new Audio8SpeechProvider(new Audio8SpeechOptions(RealtimeUrl: $"{wsBaseUrl}/audio8/premature-close"), env: _ => null);
    AssertJsonEqual(expected["streamPrematureClose"], await CaptureAsync(async () =>
      await DrainStreamAsync(pClose.TranscribeStream(ChunkIterable(MakePcm16Bytes(1600), [3200])))), "audio8 streamPrematureClose");

    var pTimeout = new Audio8SpeechProvider(new Audio8SpeechOptions(
      RealtimeUrl: $"{wsBaseUrl}/audio8/timeout",
      FinalTimeoutMs: 80), env: _ => null);
    AssertJsonEqual(expected["streamTimeout"], await CaptureAsync(async () =>
      await DrainStreamAsync(pTimeout.TranscribeStream(ChunkIterable(MakePcm16Bytes(1600), [3200])))), "audio8 streamTimeout");

    var pEnvBad = new Audio8SpeechProvider(
      new Audio8SpeechOptions(RealtimeUrl: $"{wsBaseUrl}/audio8/ok"),
      env: k => k == "AUDIO8_TARGET_DELAY_MS" ? "300" : null);
    AssertJsonEqual(expected["envDelayInvalid"], await CaptureAsync(async () =>
      await DrainStreamAsync(pEnvBad.TranscribeStream(ChunkIterable(MakePcm16Bytes(1600), [3200])))), "audio8 envDelayInvalid");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var item)) csharpWire.Add(item);
    AssertJsonEqual(nodeWire, csharpWire, "audio8 wire");
  }

  [Fact]
  public async Task Confucius4SpeechMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    var (server, baseUrl, wsBaseUrl) = await StartServerAsync(async ctx =>
    {
      if (!ctx.WebSockets.IsWebSocketRequest)
      {
        ctx.Response.StatusCode = 400;
        return;
      }
      var path = ctx.Request.Path.Value ?? "";
      using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
      JsonObject? header = null;
      using var pcm = new MemoryStream();
      string? eos = null;
      using var safety = new CancellationTokenSource(TimeSpan.FromSeconds(5));
      while (await ReceiveFullMessageAsync(ws, safety.Token) is { } msg)
      {
        if (msg.Type == WebSocketMessageType.Binary)
        {
          pcm.Write(msg.Payload, 0, msg.Payload.Length);
          continue;
        }
        var text = Encoding.UTF8.GetString(msg.Payload);
        if (header is null)
        {
          header = JsonNode.Parse(text)!.AsObject();
          Assert.True(Guid.TryParse(header["requestId"]?.ToString(), out _));
          header["requestId"] = "<uuid>";
          if (path == "/confucius4/bad-key")
          {
            await CloseSafeAsync(ws, 4401, "bad key");
            break;
          }
          if (path == "/confucius4/server-error")
          {
            await SendTextAsync(ws, """{"status":"error"}""", safety.Token);
            await CloseSafeAsync(ws, 1000, "");
            break;
          }
          if (path == "/confucius4/abnormal-close")
          {
            await CloseSafeAsync(ws, 1011, "oom");
            break;
          }
        }
        else if (text == Confucius4SpeechProvider.Eos)
        {
          eos = text;
          if (path == "/confucius4/ok")
          {
            await SendTextAsync(ws, """{"status":"ok","msg":{"text":"Hello "}}""", safety.Token);
            await SendTextAsync(ws, """{"status":"ok","msg":{"text":"world","reset":true}}""", safety.Token);
            await SendTextAsync(ws, """{"status":"ok","msg":{"text":"again"}}""", safety.Token);
            await CloseSafeAsync(ws, 1000, "");
            break;
          }
        }
      }
      if (path == "/confucius4/ok")
      {
        recorded.Enqueue(new JsonObject
        {
          ["path"] = path,
          ["header"] = header,
          ["pcmLength"] = (int)pcm.Length,
          ["pcmSha256"] = Convert.ToHexStringLower(SHA256.HashData(pcm.ToArray())),
          ["eos"] = eos,
        });
      }
    });
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-speech-vendors.mjs",
      JsonSerializer.Serialize(new { mode = "confucius4", baseUrl, wsBaseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var item)) nodeWire.Add(item);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(Confucius4SpeechProvider.DefaultWsUrl, constants["defaultWsUrl"]!.GetValue<string>());
    Assert.Equal(Confucius4SpeechProvider.Eos, constants["eos"]!.GetValue<string>());
    Assert.Equal(Confucius4SpeechProvider.MaxSystemPromptChars, constants["maxSystemPromptChars"]!.GetValue<int>());
    Assert.Equal(Confucius4SpeechProvider.CloseBadSecretKey, constants["closeBadSecretKey"]!.GetValue<int>());
    Assert.Equal(Confucius4SpeechProvider.DefaultFinalTimeoutMs, constants["defaultFinalTimeoutMs"]!.GetValue<int>());
    AssertSecretsMatch("@molecule/api-ai-speech-confucius4", expected["secrets"]!.AsArray());

    var wav16 = BuildPcmWav(16000, 1, 16, 2560);
    var pcm16 = MakePcm16Bytes(2560);

    var pNoKey = new Confucius4SpeechProvider(new Confucius4SpeechOptions(WsUrl: $"{wsBaseUrl}/confucius4/ok"), env: _ => null);
    AssertJsonEqual(expected["missingKey"], await CaptureAsync(async () =>
      await DrainStreamAsync(pNoKey.TranscribeStream(ChunkIterable(pcm16, [5120])))), "confucius4 missingKey");

    var pOk = new Confucius4SpeechProvider(new Confucius4SpeechOptions(
      WsUrl: $"{wsBaseUrl}/confucius4/ok",
      SecretKey: "sec-123",
      UseVad: true,
      Mode: "fast",
      Smooth: true), env: _ => null);
    Assert.Equal(constants["name"]!.GetValue<string>(), pOk.Name);
    Assert.True(pOk.StreamingAppendOnly);

    AssertJsonEqual(expected["promptTooLong"], await CaptureAsync(async () =>
      await DrainStreamAsync(pOk.TranscribeStream(ChunkIterable(pcm16, [5120]), new SpeechStreamParams(Prompt: new string('a', 4001))))), "confucius4 promptTooLong");
    AssertJsonEqual(expected["streamOk"], await CaptureAsync(async () =>
      await DrainStreamAsync(pOk.TranscribeStream(ChunkIterable(pcm16, [5120]), new SpeechStreamParams(Language: "en", Prompt: "Molecule")))), "confucius4 streamOk");
    AssertJsonEqual(expected["transcribeOk"], await CaptureAsync(async () =>
      await pOk.Transcribe(wav16, new JsonObject { ["language"] = "en", ["prompt"] = "Molecule" })), "confucius4 transcribeOk");

    var pBadKey = new Confucius4SpeechProvider(new Confucius4SpeechOptions(WsUrl: $"{wsBaseUrl}/confucius4/bad-key", SecretKey: "wrong"), env: _ => null);
    AssertJsonEqual(expected["streamBadKey"], await CaptureAsync(async () =>
      await DrainStreamAsync(pBadKey.TranscribeStream(ChunkIterable(pcm16, [5120])))), "confucius4 streamBadKey");
    AssertJsonEqual(expected["transcribeBadKey"], await CaptureAsync(async () =>
      await pBadKey.Transcribe(wav16)), "confucius4 transcribeBadKey");

    var pErr = new Confucius4SpeechProvider(new Confucius4SpeechOptions(WsUrl: $"{wsBaseUrl}/confucius4/server-error", SecretKey: "sec-123"), env: _ => null);
    AssertJsonEqual(expected["streamServerError"], await CaptureAsync(async () =>
      await DrainStreamAsync(pErr.TranscribeStream(ChunkIterable(pcm16, [5120])))), "confucius4 streamServerError");

    var pClose = new Confucius4SpeechProvider(new Confucius4SpeechOptions(WsUrl: $"{wsBaseUrl}/confucius4/abnormal-close", SecretKey: "sec-123"), env: _ => null);
    AssertJsonEqual(expected["streamAbnormalClose"], await CaptureAsync(async () =>
      await DrainStreamAsync(pClose.TranscribeStream(ChunkIterable(pcm16, [5120])))), "confucius4 streamAbnormalClose");

    var pTimeout = new Confucius4SpeechProvider(new Confucius4SpeechOptions(
      WsUrl: $"{wsBaseUrl}/confucius4/timeout",
      SecretKey: "sec-123",
      FinalTimeoutMs: 80), env: _ => null);
    AssertJsonEqual(expected["streamTimeout"], await CaptureAsync(async () =>
      await DrainStreamAsync(pTimeout.TranscribeStream(ChunkIterable(pcm16, [5120])))), "confucius4 streamTimeout");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var item)) csharpWire.Add(item);
    AssertJsonEqual(nodeWire, csharpWire, "confucius4 wire");
  }

  [Fact]
  public async Task NemoSpeechMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<JsonObject>();
    var (server, baseUrl, wsBaseUrl) = await StartServerAsync(async ctx =>
    {
      var path = ctx.Request.Path.Value ?? "";
      if (ctx.WebSockets.IsWebSocketRequest)
      {
        var auth = ctx.Request.Headers.Authorization.FirstOrDefault();
        using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
        using var safety = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        if (path == "/nemo-ws-nocreated/v1/audio/transcriptions/realtime")
        {
          while (await ReceiveFullMessageAsync(ws, safety.Token) is not null) { }
          return;
        }
        await SendTextAsync(ws, """{"type":"session.created"}""", safety.Token);
        var textFrames = new JsonArray();
        using var pcm = new MemoryStream();
        while (await ReceiveFullMessageAsync(ws, safety.Token) is { } msg)
        {
          if (msg.Type == WebSocketMessageType.Binary)
          {
            pcm.Write(msg.Payload, 0, msg.Payload.Length);
            continue;
          }
          var json = JsonNode.Parse(Encoding.UTF8.GetString(msg.Payload))!.AsObject();
          textFrames.Add(json);
          if (json["type"]?.ToString() == "input_audio_buffer.commit")
          {
            if (path == "/nemo/v1/audio/transcriptions/realtime")
            {
              await SendTextAsync(ws, """{"type":"conversation.item.input_audio_transcription.delta","delta":"hel"}""", safety.Token);
              await SendTextAsync(ws, """{"type":"conversation.item.input_audio_transcription.completed","transcript":"hello world","words":[{"word":"hello","start":0,"end":0.4,"speaker":0},{"word":"world","start":0.4,"end":0.9,"speaker":"speaker_1"}]}""", safety.Token);
              await CloseSafeAsync(ws, 1000, "");
              break;
            }
            if (path == "/nemo-ws-error/v1/audio/transcriptions/realtime")
            {
              await SendTextAsync(ws, """{"type":"error","error":{"message":"session broken"}}""", safety.Token);
              await CloseSafeAsync(ws, 1000, "");
              break;
            }
            if (path == "/nemo-ws-close/v1/audio/transcriptions/realtime")
            {
              await CloseSafeAsync(ws, 1011, "crash");
              break;
            }
          }
        }
        if (path == "/nemo/v1/audio/transcriptions/realtime")
        {
          recorded.Enqueue(new JsonObject
          {
            ["kind"] = "ws",
            ["path"] = path,
            ["auth"] = auth,
            ["textFrames"] = textFrames,
            ["pcmLength"] = (int)pcm.Length,
            ["pcmSha256"] = Convert.ToHexStringLower(SHA256.HashData(pcm.ToArray())),
          });
        }
        return;
      }

      var parts = await ReadMultipartAsync(ctx.Request);
      recorded.Enqueue(new JsonObject
      {
        ["kind"] = "http",
        ["method"] = ctx.Request.Method,
        ["path"] = path,
        ["auth"] = ctx.Request.Headers.Authorization.FirstOrDefault(),
        ["parts"] = parts,
      });

      if (path == "/nemo/v1/audio/transcriptions")
      {
        var fmt = parts.Select(p => p!.AsObject()).FirstOrDefault(p => p["name"]?.ToString() == "response_format")?["value"]?.ToString();
        if (fmt == "text")
        {
          ctx.Response.ContentType = "text/plain";
          await ctx.Response.WriteAsync("plain line");
          return;
        }
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"text":"Hello there hi","words":[{"word":"Hello","start":0,"end":0.4,"speaker":0},{"word":"there","start":0.4,"end":0.8,"speaker":"0"},{"word":"hi","start":0.9,"end":1.2,"speaker":"Speaker-1"}]}""");
        return;
      }
      if (path == "/nemo-err400/v1/audio/transcriptions")
      {
        ctx.Response.StatusCode = 400;
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"error":{"message":"bad wav","type":"invalid_request_error"}}""");
        return;
      }
      if (path == "/nemo-err502/v1/audio/transcriptions")
      {
        ctx.Response.StatusCode = 502;
        ctx.Response.ContentType = "text/plain";
        await ctx.Response.WriteAsync("gateway down");
        return;
      }
      if (path == "/nemo/v1/audio/diarizations")
      {
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync("""{"segments":[{"start":2.0,"end":3.0,"speaker":1},{"start":0.0,"end":1.5,"speaker":0},{"start":3.5,"end":4.0}]}""");
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    await using var serverScope = server;

    var expected = (await Published.RunJson(
      "ai-speech-vendors.mjs",
      JsonSerializer.Serialize(new { mode = "nemo", baseUrl, wsBaseUrl }))).AsObject();

    var nodeWire = new JsonArray();
    while (recorded.TryDequeue(out var item)) nodeWire.Add(item);

    var constants = expected["constants"]!.AsObject();
    Assert.Equal(NemoSpeechProvider.DefaultUrl, constants["defaultUrl"]!.GetValue<string>());
    Assert.Equal(NemoSpeechProvider.DefaultTimeoutMs, constants["defaultTimeoutMs"]!.GetValue<int>());
    Assert.Equal(NemoSpeechProvider.DefaultFinalTimeoutMs, constants["defaultFinalTimeoutMs"]!.GetValue<int>());
    Assert.Equal(NemoSpeechProvider.MaxDiarizationSpeakers, constants["maxDiarizationSpeakers"]!.GetValue<int>());
    AssertSecretsMatch("@molecule/api-ai-speech-nemo-speech", expected["secrets"]!.AsArray());

    var helpers = expected["helpers"]!.AsObject();
    JsonNode?[] speakerInputs = [0, 2, "0", "speaker_3", "Speaker-4", "speaker 5", "alice", -1, "", null];
    var actualSpeakers = new JsonArray(speakerInputs.Select(v => (JsonNode?)NemoSpeechProvider.SpeakerLabel(v)).ToArray());
    AssertJsonEqual(helpers["speakerLabels"], actualSpeakers, "nemo speakerLabels");
    AssertJsonEqual(helpers["groupedSegments"], NemoSpeechProvider.SegmentsFromWords([
      new SpeechStreamWord("Hello", 0, 0.4, "speaker_0"),
      new SpeechStreamWord("there", 0.4, 0.8, "speaker_0"),
      new SpeechStreamWord("hi", 0.9, 1.2, "speaker_1"),
    ]), "nemo groupedSegments");
    Assert.Null(NemoSpeechProvider.SegmentsFromWords([new SpeechStreamWord("plain", 0, 0.5)]));

    using var http = new HttpClient();
    var pOk = new NemoSpeechProvider(http, new NemoSpeechOptions(
      BaseUrl: $"{baseUrl}/nemo/v1/",
      ApiKey: "nemo-key",
      DefaultModel: "parakeet-tdt",
      SessionUpdate: new JsonObject { ["diarization"] = true }), env: _ => null);
    Assert.Equal(constants["name"]!.GetValue<string>(), pOk.Name);
    Assert.False(pOk.StreamingAppendOnly);

    var pErr400 = new NemoSpeechProvider(http, new NemoSpeechOptions(BaseUrl: $"{baseUrl}/nemo-err400"), env: _ => null);
    var pErr502 = new NemoSpeechProvider(http, new NemoSpeechOptions(BaseUrl: $"{baseUrl}/nemo-err502"), env: _ => null);
    var pWsErr = new NemoSpeechProvider(http, new NemoSpeechOptions(BaseUrl: $"{baseUrl}/nemo-ws-error"), env: _ => null);
    var pWsNoCreated = new NemoSpeechProvider(http, new NemoSpeechOptions(BaseUrl: $"{baseUrl}/nemo-ws-nocreated", FinalTimeoutMs: 80), env: _ => null);
    var pWsClose = new NemoSpeechProvider(http, new NemoSpeechOptions(BaseUrl: $"{baseUrl}/nemo-ws-close"), env: _ => null);

    var wav48 = BuildPcmWav(48000, 2, 16, 480);
    var pcm16 = MakePcm16Bytes(1600);

    var validations = expected["validations"]!.AsObject();
    AssertJsonEqual(validations["diarizeText"], await CaptureAsync(async () =>
      await pOk.Transcribe(wav48, new JsonObject { ["diarize"] = true, ["responseFormat"] = "text" })), "nemo diarizeText");
    AssertJsonEqual(validations["maxZero"], await CaptureAsync(async () =>
      await pOk.Transcribe(wav48, new JsonObject { ["maxSpeakers"] = 0 })), "nemo maxZero");
    AssertJsonEqual(validations["maxNine"], await CaptureAsync(async () =>
      await pOk.Diarize(wav48, maxSpeakers: 9)), "nemo maxNine");
    AssertJsonEqual(validations["maxFloat"], await CaptureAsync(async () =>
      await pOk.Diarize(wav48, maxSpeakers: 1.5)), "nemo maxFloat");

    AssertJsonEqual(expected["transcribeVerboseDiarize"], await CaptureAsync(async () =>
      await pOk.Transcribe(wav48, new JsonObject { ["language"] = "en", ["diarize"] = true, ["maxSpeakers"] = 4 })), "nemo transcribeVerboseDiarize");
    AssertJsonEqual(expected["transcribeText"], await CaptureAsync(async () =>
      await pOk.Transcribe(wav48, new JsonObject { ["responseFormat"] = "text" })), "nemo transcribeText");
    AssertJsonEqual(expected["transcribeHttp400"], await CaptureAsync(async () =>
      await pErr400.Transcribe(wav48)), "nemo transcribeHttp400");
    AssertJsonEqual(expected["transcribeHttp502"], await CaptureAsync(async () =>
      await pErr502.Transcribe(wav48)), "nemo transcribeHttp502");
    AssertJsonEqual(expected["diarizeOk"], await CaptureAsync(async () =>
      await pOk.Diarize(wav48, maxSpeakers: 4)), "nemo diarizeOk");

    AssertJsonEqual(expected["streamOk"], await CaptureAsync(async () =>
      await DrainStreamAsync(pOk.TranscribeStream(ChunkIterable(pcm16, [3200])))), "nemo streamOk");
    AssertJsonEqual(expected["streamServerError"], await CaptureAsync(async () =>
      await DrainStreamAsync(pWsErr.TranscribeStream(ChunkIterable(pcm16, [3200])))), "nemo streamServerError");
    AssertJsonEqual(expected["streamReadyTimeout"], await CaptureAsync(async () =>
      await DrainStreamAsync(pWsNoCreated.TranscribeStream(ChunkIterable(pcm16, [3200])))), "nemo streamReadyTimeout");
    AssertJsonEqual(expected["streamAbnormalClose"], await CaptureAsync(async () =>
      await DrainStreamAsync(pWsClose.TranscribeStream(ChunkIterable(pcm16, [3200])))), "nemo streamAbnormalClose");

    var csharpWire = new JsonArray();
    while (recorded.TryDequeue(out var item)) csharpWire.Add(item);
    AssertJsonEqual(nodeWire, csharpWire, "nemo wire");
  }

  private sealed class DeterministicWhistleEngine(string engineMode) : IWhistleEngine
  {
    private int windowCount;
    private int streamCall;

    public WhistleTranscript Transcribe(float[] pcm, WhistleEngineCallOptions? options = null)
    {
      if (engineMode == "silence")
        return new WhistleTranscript("", "", 0, 0);
      if (engineMode == "windowed")
      {
        windowCount++;
        var words = options?.WordTimestamps == true
          ? new[] { new WhistleWord($"chunk{windowCount}", 0, 1, 1) }
          : null;
        return new WhistleTranscript($"chunk {windowCount}", "en", 1, 1, words);
      }
      var normalWords = options?.WordTimestamps == true
        ? new[]
        {
          new WhistleWord("hello", 0, 0.5, 0.9),
          new WhistleWord("world", 0.5, 1, 0.8),
        }
        : null;
      return new WhistleTranscript(" hello world ", options?.Language ?? "en", 40, 120, normalWords);
    }

    public WhistleStreamResult StreamProcess(float[] pcm, WhistleEngineCallOptions? options = null)
    {
      streamCall++;
      if (streamCall == 1)
        return new WhistleStreamResult("", [], "Hello", "en", 1, 1);
      return new WhistleStreamResult("Hello world", [], "this is", "en", 2, 1);
    }

    public WhistleStreamResult StreamStop()
    {
      streamCall = 0;
      return new WhistleStreamResult("", [], "", "en", 2, 1);
    }
  }

  private static string BuildFakeWhistleGlue(string engineMode) =>
    $$"""
    // mode:{{engineMode}}
    var createNeedle = async function () {
      var bump = 16
      var lastJson = ''
      var windowCount = 0
      var streamCall = 0
      var mod = {
        HEAPU8: new Uint8Array(16 * 1024 * 1024),
        _malloc: function (n) { var p = bump; bump += n; return p },
        _free: function () {},
        _needle_load: function () { return 0 },
        _needle_models: function () { return 2 },
        _needle_last_error: function () { return 0 },
        UTF8ToString: function () { return lastJson },
        ccall: function (name, returnType, argTypes, args) {
          if (name === 'needle_transcribe') {
            if ('{{engineMode}}' === 'silence') {
              lastJson = JSON.stringify({ text: '', language: '', ttft_ms: 0, decode_tps: 0 })
            } else if ('{{engineMode}}' === 'windowed') {
              windowCount += 1
              var w = args[4] ? [{ word: 'chunk' + windowCount, start: 0, end: 1, probability: 1 }] : undefined
              lastJson = JSON.stringify({ text: 'chunk ' + windowCount, language: 'en', ttft_ms: 1, decode_tps: 1, ...(w ? { words: w } : {}) })
            } else {
              var words = args[4] ? [{ word: 'hello', start: 0, end: 0.5, probability: 0.9 }, { word: 'world', start: 0.5, end: 1, probability: 0.8 }] : undefined
              lastJson = JSON.stringify({ text: ' hello world ', language: args[2] || 'en', ttft_ms: 40, decode_tps: 120, ...(words ? { words } : {}) })
            }
            return 1
          }
          if (name === 'needle_stream_transcribe_process') {
            streamCall += 1
            if (streamCall === 1) {
              lastJson = JSON.stringify({ text: '', words: [], pending: 'Hello', language: 'en', received: 1, pass_ms: 1 })
            } else {
              lastJson = JSON.stringify({ text: 'Hello world', words: [], pending: 'this is', language: 'en', received: 2, pass_ms: 1 })
            }
            return 1
          }
          if (name === 'needle_stream_transcribe_stop') {
            streamCall = 0
            lastJson = JSON.stringify({ text: '', words: [], pending: '', language: 'en', received: 2, pass_ms: 1 })
            return 1
          }
          return 0
        },
      }
      return mod
    }
    """;

  [Fact]
  public async Task WhistleSpeechMatchesPublishedContract()
  {
    var recorded = new ConcurrentQueue<string>();
    var wasmBytes = new byte[64];
    var weightsBytes = Enumerable.Range(0, 128).Select(i => (byte)((i * 7 + 1) & 0xff)).ToArray();

    var (server, baseUrl, wsBaseUrl) = await StartServerAsync(async ctx =>
    {
      var path = ctx.Request.Path.Value ?? "";
      recorded.Enqueue(path);
      if (path == "/whistle/fail404/whistle.cact")
      {
        ctx.Response.StatusCode = 404;
        return;
      }
      if (path.EndsWith("/needle.js", StringComparison.Ordinal))
      {
        var engineMode = path.Contains("/silence/", StringComparison.Ordinal) ? "silence"
          : path.Contains("/windowed/", StringComparison.Ordinal) ? "windowed"
          : "normal";
        ctx.Response.ContentType = "application/javascript";
        await ctx.Response.WriteAsync(BuildFakeWhistleGlue(engineMode));
        return;
      }
      if (path.EndsWith("/needle.wasm", StringComparison.Ordinal))
      {
        ctx.Response.ContentType = "application/wasm";
        ctx.Response.ContentLength = wasmBytes.Length;
        await ctx.Response.Body.WriteAsync(wasmBytes);
        return;
      }
      if (path.EndsWith("/whistle.cact", StringComparison.Ordinal))
      {
        ctx.Response.ContentType = "application/octet-stream";
        ctx.Response.ContentLength = weightsBytes.Length;
        await ctx.Response.Body.WriteAsync(weightsBytes);
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    await using var serverScope = server;

    var tmpDir = Directory.CreateTempSubdirectory("mol-whistle-test-");
    try
    {
      var expected = (await Published.RunJson(
        "ai-speech-vendors.mjs",
        JsonSerializer.Serialize(new { mode = "whistle", baseUrl, wsBaseUrl, tmpDir = tmpDir.FullName }))).AsObject();

      var nodePaths = new List<string>();
      while (recorded.TryDequeue(out var p)) nodePaths.Add(p);

      var constants = expected["constants"]!.AsObject();
      Assert.Equal(constants["languages"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), WhistleSpeechProvider.Languages);
      Assert.Equal(WhistleSpeechProvider.DefaultEngineUrl, constants["defaultEngineUrl"]!.GetValue<string>());
      Assert.Equal(WhistleSpeechProvider.DefaultWeightsUrl, constants["defaultWeightsUrl"]!.GetValue<string>());
      Assert.Equal(WhistleSpeechProvider.WhistleSampleRate, constants["sampleRate"]!.GetValue<int>());
      Assert.Equal(WhistleSpeechProvider.WhistleMaxClipSeconds, constants["maxClipSeconds"]!.GetValue<int>());
      AssertSecretsMatch("@molecule/api-ai-speech-whistle", expected["secrets"]!.AsArray());

      var helpers = expected["helpers"]!.AsObject();
      var kwActual = new JsonArray(
        WhistleEngineLoader.NormalizeKeywords(["Acme", "vialoh"]),
        WhistleEngineLoader.NormalizeKeywords("single"),
        WhistleEngineLoader.NormalizeKeywords(""),
        WhistleEngineLoader.NormalizeKeywords([]),
        WhistleEngineLoader.NormalizeKeywords((string?)null),
        WhistleEngineLoader.NormalizeKeywords((string[]?)null));
      AssertJsonEqual(helpers["keywords"], kwActual, "whistle keywords");

      var wav8 = BuildPcmWav(16000, 1, 8, 8);
      var wav16Stereo = BuildPcmWav(48000, 2, 16, 24);
      var wav24 = BuildPcmWav(16000, 1, 24, 8);
      var wav32Int = BuildPcmWav(16000, 1, 32, 8);
      var wav32Float = BuildPcmWav(16000, 1, 32, 8, audioFormat: 3);
      var wav1s = BuildPcmWav(16000, 1, 16, 16000);
      var wav2s = BuildPcmWav(16000, 1, 16, 32000);
      var wav61s = BuildPcmWav(16000, 1, 16, 61 * 16000);

      AssertJsonEqual(helpers["wavOk"], new JsonObject
      {
        ["pcm8"] = RoundFloats(WhistleWav.DecodeWavToMono16k(wav8).Samples),
        ["pcm16Stereo"] = RoundFloats(WhistleWav.DecodeWavToMono16k(wav16Stereo).Samples),
        ["pcm24"] = RoundFloats(WhistleWav.DecodeWavToMono16k(wav24).Samples),
        ["pcm32Int"] = RoundFloats(WhistleWav.DecodeWavToMono16k(wav32Int).Samples),
        ["float32"] = RoundFloats(WhistleWav.DecodeWavToMono16k(wav32Float).Samples),
      }, "whistle wavOk");

      var riffAvi = new byte[] { 0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20 };
      var shortFmt = new byte[24];
      new byte[] { 0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20, 16, 0, 0, 0 }.CopyTo(shortFmt, 0);
      var noFmt = new byte[24];
      new byte[] { 0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x64, 0x61, 0x74, 0x61, 4, 0, 0, 0, 1, 2, 3, 4 }.CopyTo(noFmt, 0);
      var noData = wav8[..36];
      var mulawWav = BuildPcmWav(16000, 1, 8, 8, audioFormat: 0x0007);
      var extWav = BuildPcmWav(16000, 1, 16, 8, audioFormat: 0xfffe);
      var pcm12Wav = BuildPcmWav(16000, 1, 16, 8);
      BinaryPrimitives.WriteUInt16LittleEndian(pcm12Wav.AsSpan(34, 2), 12);
      var float64Wav = BuildPcmWav(16000, 1, 64, 8, audioFormat: 3);
      var rateLowWav = BuildPcmWav(1000, 1, 16, 8);
      var rateHighWav = BuildPcmWav(500000, 1, 16, 8);

      byte[][] badWavs = [new byte[] { 1, 2, 3, 4 }, riffAvi, shortFmt, noFmt, noData, mulawWav, extWav, pcm12Wav, float64Wav, rateLowWav, rateHighWav];
      var wavErrActual = new JsonArray(badWavs.Select(b => (JsonNode)CaptureSync(() => { WhistleWav.DecodeWavToMono16k(b); return null; })).ToArray());
      AssertJsonEqual(helpers["wavErrors"], wavErrActual, "whistle wavErrors");

      var rId = new WhistleFloatBlockResampler(16000, 16000, 4);
      var idBlocks = new JsonArray();
      foreach (var b in rId.Push([0.1f, 0.2f, 0.3f, 0.4f, 0.5f])) idBlocks.Add(RoundFloats(b));
      idBlocks.Add(RoundFloats(rId.Flush()!));

      var rFrac = new WhistleFloatBlockResampler(44100, 16000, 4);
      var fracInput = Enumerable.Range(0, 24).Select(i => i / 24f).ToArray();
      var fracBlocks1 = new JsonArray(rFrac.Push(fracInput[..14]).Select(b => (JsonNode)RoundFloats(b)).ToArray());
      var fracFlush1 = RoundFloats(rFrac.Flush()!);
      var fracBlocks2 = new JsonArray(rFrac.Push(fracInput[14..]).Select(b => (JsonNode)RoundFloats(b)).ToArray());
      var fracFlush2 = rFrac.Flush();

      AssertJsonEqual(helpers["resampler"], new JsonObject
      {
        ["idBlocks"] = idBlocks,
        ["fracBlocks1"] = fracBlocks1,
        ["fracFlush1"] = fracFlush1,
        ["fracBlocks2"] = fracBlocks2,
        ["fracFlush2"] = fracFlush2 is null ? null : RoundFloats(fracFlush2),
        ["badFrom"] = CaptureSync(() => { _ = new WhistleFloatBlockResampler(0, 16000, 4); return null; }),
        ["badTo"] = CaptureSync(() => { _ = new WhistleFloatBlockResampler(16000, -1, 4); return null; }),
        ["badBlock"] = CaptureSync(() => { _ = new WhistleFloatBlockResampler(16000, 16000, double.NaN); return null; }),
      }, "whistle resampler");

      using var http = new HttpClient();
      var loader = new WhistleEngineLoader(http, (glue, _, _, _) =>
      {
        var firstLine = Encoding.UTF8.GetString(glue).Split('\n')[0].Trim();
        var engineMode = firstLine.StartsWith("// mode:", StringComparison.Ordinal) ? firstLine["// mode:".Length..] : "normal";
        return Task.FromResult<IWhistleEngine>(new DeterministicWhistleEngine(engineMode));
      });
      var streamGate = new SemaphoreSlim(1, 1);

      var pNormal = new WhistleSpeechProvider(loader, new WhistleSpeechOptions(
        EngineUrl: $"{baseUrl}/whistle/normal/needle.js",
        WeightsUrl: $"{baseUrl}/whistle/normal/whistle.cact"), env: _ => null, streamGate: streamGate);
      Assert.Equal(constants["name"]!.GetValue<string>(), pNormal.Name);
      Assert.True(pNormal.StreamingAppendOnly);

      AssertJsonEqual(expected["transcribeOk"], await CaptureAsync(async () =>
        await pNormal.Transcribe(wav2s, new JsonObject
        {
          ["timestampGranularity"] = "word",
          ["language"] = "de-DE",
          ["prompt"] = "Acme\nvialoh",
        })), "whistle transcribeOk");

      var pSilence = new WhistleSpeechProvider(loader, new WhistleSpeechOptions(
        EngineUrl: $"{baseUrl}/whistle/silence/needle.js",
        WeightsUrl: $"{baseUrl}/whistle/silence/whistle.cact"), env: _ => null, streamGate: streamGate);
      AssertJsonEqual(expected["transcribeSilence"], await CaptureAsync(async () =>
        await pSilence.Transcribe(wav1s)), "whistle transcribeSilence");

      var pWindowed = new WhistleSpeechProvider(loader, new WhistleSpeechOptions(
        EngineUrl: $"{baseUrl}/whistle/windowed/needle.js",
        WeightsUrl: $"{baseUrl}/whistle/windowed/whistle.cact"), env: _ => null, streamGate: streamGate);
      AssertJsonEqual(expected["transcribeWindowed"], await CaptureAsync(async () =>
        await pWindowed.Transcribe(wav61s, new JsonObject { ["timestampGranularity"] = "word" })), "whistle transcribeWindowed");

      AssertJsonEqual(expected["unsupportedLanguage"], await CaptureAsync(async () =>
        await pNormal.Transcribe(wav1s, new JsonObject { ["language"] = "pt" })), "whistle unsupportedLanguage");

      var pBadPaths = new WhistleSpeechProvider(loader, new WhistleSpeechOptions(EnginePath: "/opt/needle.js"), env: _ => null, streamGate: streamGate);
      AssertJsonEqual(expected["engineWithoutWasm"], await CaptureAsync(async () =>
        await pBadPaths.Transcribe(wav1s)), "whistle engineWithoutWasm");

      var pcm2s = new byte[2 * 16000 * 2];
      for (int i = 0; i < pcm2s.Length; i++) pcm2s[i] = (byte)((i * 7) & 0xff);
      AssertJsonEqual(expected["streamOk"], await CaptureAsync(async () =>
        await DrainStreamAsync(pNormal.TranscribeStream(ChunkIterable(pcm2s, [3333])))), "whistle streamOk");

      double[] badRates = [0, -8000, double.NaN];
      var actualBadRates = new JsonArray();
      foreach (var rate in badRates)
      {
        actualBadRates.Add(await CaptureAsync(async () =>
          await DrainStreamAsync(pNormal.TranscribeStream(ChunkIterable(pcm2s[..3200], [1600]), new SpeechStreamParams(SampleRate: rate)))));
      }
      AssertJsonEqual(expected["streamBadRates"], actualBadRates, "whistle streamBadRates");

      var weightsLocalPath = Path.Combine(tmpDir.FullName, "local-whistle.cact");
      var pLocalWeights = new WhistleSpeechProvider(loader, new WhistleSpeechOptions(
        EngineUrl: $"{baseUrl}/whistle/normal/needle.js",
        WeightsPath: weightsLocalPath), env: _ => null, streamGate: streamGate);
      AssertJsonEqual(expected["localWeightsOk"], await CaptureAsync(async () =>
        await pLocalWeights.Transcribe(wav1s)), "whistle localWeightsOk");

      var pFail404 = new WhistleSpeechProvider(loader, new WhistleSpeechOptions(
        EngineUrl: $"{baseUrl}/whistle/normal/needle.js",
        WeightsUrl: $"{baseUrl}/whistle/fail404/whistle.cact"), env: _ => null, streamGate: streamGate);
      AssertJsonEqual(expected["download404"], await CaptureAsync(async () =>
        await pFail404.Transcribe(wav1s)), "whistle download404");

      var csharpPaths = new List<string>();
      while (recorded.TryDequeue(out var p)) csharpPaths.Add(p);
      nodePaths.Sort(StringComparer.Ordinal);
      csharpPaths.Sort(StringComparer.Ordinal);
      Assert.Equal(nodePaths, csharpPaths);
    }
    finally
    {
      tmpDir.Delete(true);
    }
  }
}
