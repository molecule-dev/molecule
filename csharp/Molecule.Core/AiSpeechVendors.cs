using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Globalization;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Channels;

namespace Molecule.Core;

// ─── Shared streaming speech contracts, PCM16/WAV & WebSocket transport ───────

public sealed record SpeechStreamWord(string Word, double Start, double End, string? Speaker = null);

public sealed record SpeechStreamEvent(
  string Type,
  string? Text = null,
  SpeechStreamWord[]? Words = null,
  string? Message = null);

public sealed record SpeechStreamParams(
  double? SampleRate = null,
  string? Language = null,
  string? Model = null,
  string? Prompt = null,
  bool? Diarize = null);

public interface IStreamingSpeech : ISpeech
{
  string Name { get; }
  bool StreamingAppendOnly { get; }
  IAsyncEnumerable<SpeechStreamEvent> TranscribeStream(
    IAsyncEnumerable<byte[]> audio,
    SpeechStreamParams? options = null,
    CancellationToken cancel = default);
}

public interface IRealtimeSocket
{
  Task SendAsync(string text, CancellationToken cancel = default);
  Task SendAsync(byte[] data, CancellationToken cancel = default);
  void Close(int code = 1000, string? reason = null);
}

public interface IRealtimeSocketHandlers
{
  void OnOpen();
  void OnMessage(string text);
  void OnMessage(byte[] data);
  void OnClose(int code, string reason);
  void OnError(string message);
}

public delegate IRealtimeSocket RealtimeSocketFactory(
  string url,
  IReadOnlyDictionary<string, string> headers,
  IRealtimeSocketHandlers handlers);

public static class RealtimeWebSockets
{
  private static readonly Regex HttpPrefixRegex = new(@"^http(s?)://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static string ToWebSocketUrl(string baseUrl) =>
    HttpPrefixRegex.Replace(baseUrl, m => $"ws{m.Groups[1].Value}://");

  public static JsonObject? ParseFrame(string text)
  {
    try
    {
      return JsonNode.Parse(text) as JsonObject;
    }
    catch (JsonException)
    {
      return null;
    }
  }

  public static IRealtimeSocket OpenClientWebSocket(
    string url,
    IReadOnlyDictionary<string, string> headers,
    IRealtimeSocketHandlers handlers) =>
    new ManagedRealtimeSocket(url, headers, handlers);

  private sealed class ManagedRealtimeSocket : IRealtimeSocket
  {
    private readonly ClientWebSocket ws = new();
    private readonly SemaphoreSlim sendGate = new(1, 1);
    private readonly CancellationTokenSource lifetime = new();
    private readonly IRealtimeSocketHandlers handlers;
    private readonly string url;
    private int closed;

    public ManagedRealtimeSocket(string url, IReadOnlyDictionary<string, string> headers, IRealtimeSocketHandlers handlers)
    {
      this.url = url;
      this.handlers = handlers;
      foreach (var (key, value) in headers)
      {
        ws.Options.SetRequestHeader(key, value);
      }
      _ = RunAsync();
    }

    private async Task RunAsync()
    {
      try
      {
        await ws.ConnectAsync(new Uri(url), lifetime.Token).ConfigureAwait(false);
        handlers.OnOpen();
        await ReceiveLoopAsync().ConfigureAwait(false);
      }
      catch (OperationCanceledException) when (Volatile.Read(ref closed) != 0)
      {
        handlers.OnClose(1000, "");
      }
      catch (Exception ex)
      {
        if (Volatile.Read(ref closed) == 0)
        {
          handlers.OnError($"WebSocket error on {url}: {ex.Message}");
          handlers.OnClose(1006, "");
        }
      }
      finally
      {
        try { ws.Dispose(); }
        catch (Exception) { }
      }
    }

    private async Task ReceiveLoopAsync()
    {
      var buffer = new byte[16384];
      using var message = new MemoryStream();
      while (ws.State is WebSocketState.Open or WebSocketState.CloseSent)
      {
        var result = await ws.ReceiveAsync(buffer, lifetime.Token).ConfigureAwait(false);
        if (result.MessageType == WebSocketMessageType.Close)
        {
          var code = result.CloseStatus.HasValue ? (int)result.CloseStatus.Value : 1000;
          var reason = result.CloseStatusDescription ?? "";
          if (ws.State == WebSocketState.CloseReceived)
          {
            try
            {
              await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception) { }
          }
          handlers.OnClose(code, reason);
          return;
        }
        message.Write(buffer, 0, result.Count);
        if (!result.EndOfMessage) continue;
        var payload = message.ToArray();
        message.SetLength(0);
        if (result.MessageType == WebSocketMessageType.Text)
          handlers.OnMessage(Encoding.UTF8.GetString(payload));
        else
          handlers.OnMessage(payload);
      }
      var finalCode = ws.CloseStatus.HasValue ? (int)ws.CloseStatus.Value : 1000;
      handlers.OnClose(finalCode, ws.CloseStatusDescription ?? "");
    }

    public async Task SendAsync(string text, CancellationToken cancel = default)
    {
      var bytes = Encoding.UTF8.GetBytes(text);
      await SendFrameAsync(bytes, WebSocketMessageType.Text, cancel).ConfigureAwait(false);
    }

    public Task SendAsync(byte[] data, CancellationToken cancel = default) =>
      SendFrameAsync(data, WebSocketMessageType.Binary, cancel);

    private async Task SendFrameAsync(byte[] bytes, WebSocketMessageType type, CancellationToken cancel)
    {
      using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, lifetime.Token);
      await sendGate.WaitAsync(linked.Token).ConfigureAwait(false);
      try
      {
        // Match WHATWG WebSocket.send(): once closing or closed, ignore frames so
        // ReceiveLoopAsync delivers the peer's close code (e.g. 4401) via OnClose.
        if (ws.State != WebSocketState.Open) return;
        try
        {
          await ws.SendAsync(bytes, type, endOfMessage: true, linked.Token).ConfigureAwait(false);
        }
        catch (WebSocketException) when (ws.State != WebSocketState.Open)
        {
          return;
        }
      }
      finally
      {
        sendGate.Release();
      }
    }

    public void Close(int code = 1000, string? reason = null)
    {
      if (Interlocked.Exchange(ref closed, 1) != 0) return;
      _ = CloseBestEffortAsync(code, reason);
    }

    private async Task CloseBestEffortAsync(int code, string? reason)
    {
      try
      {
        if (ws.State is WebSocketState.Open or WebSocketState.CloseReceived)
        {
          await sendGate.WaitAsync(TimeSpan.FromMilliseconds(250)).ConfigureAwait(false);
          try
          {
            if (ws.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
              using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(500));
              await ws.CloseOutputAsync((WebSocketCloseStatus)code, reason ?? "", cts.Token).ConfigureAwait(false);
            }
          }
          finally
          {
            sendGate.Release();
          }
        }
      }
      catch (Exception) { }
      finally
      {
        try { lifetime.Cancel(); }
        catch (Exception) { }
      }
    }
  }
}

internal static class SpeechNumberHelpers
{
  internal static double JsRound(double x) => Math.Floor(x + 0.5);

  internal static string FormatJsNumber(double value)
  {
    if (double.IsNaN(value)) return "NaN";
    if (double.IsPositiveInfinity(value)) return "Infinity";
    if (double.IsNegativeInfinity(value)) return "-Infinity";
    if (value == 0) return "0";
    return value.ToString(CultureInfo.InvariantCulture).Replace("E", "e", StringComparison.Ordinal);
  }

  internal static double ParseJsNumber(string? raw)
  {
    if (raw is null) return double.NaN;
    var trimmed = raw.Trim();
    if (trimmed.Length == 0) return 0;
    return double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) ? value : double.NaN;
  }

  internal static bool TryGetDouble(JsonNode? node, out double value)
  {
    value = 0;
    if (node is null || node.GetValueKind() != JsonValueKind.Number) return false;
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out value)) return true;
      if (jv.TryGetValue<long>(out var l)) { value = l; return true; }
      if (jv.TryGetValue<int>(out var i)) { value = i; return true; }
      if (jv.TryGetValue<decimal>(out var d)) { value = (double)d; return true; }
    }
    try
    {
      value = node.Deserialize<double>();
      return true;
    }
    catch (Exception)
    {
      return false;
    }
  }

  internal static string? FirstNonEmpty(params string?[] values)
  {
    foreach (var v in values)
    {
      if (!string.IsNullOrEmpty(v)) return v;
    }
    return null;
  }
}

public sealed record SpeechDecodedWav(int SampleRate, int Channels, short[] Samples);

public sealed class Pcm16Resampler
{
  private readonly double fromRate;
  private readonly double toRate;
  private readonly double step;
  private short[] tail = [];
  private double position;
  private byte? carry;

  public Pcm16Resampler(double fromRate, double toRate)
  {
    if (!double.IsFinite(fromRate) || fromRate <= 0 || !double.IsFinite(toRate) || toRate <= 0)
    {
      throw new ArgumentException(
        $"Invalid sample rate: {SpeechNumberHelpers.FormatJsNumber(fromRate)} \u2192 {SpeechNumberHelpers.FormatJsNumber(toRate)}");
    }
    this.fromRate = fromRate;
    this.toRate = toRate;
    step = fromRate / toRate;
  }

  public byte[] Push(byte[] chunk) => SpeechPcm.SamplesToBytes(PushSamples(Decode(chunk)));

  public byte[] Flush() => SpeechPcm.SamplesToBytes(FlushSamples());

  public short[] PushSamples(short[] samples)
  {
    if (fromRate == toRate) return samples;
    var buffer = new short[tail.Length + samples.Length];
    Array.Copy(tail, 0, buffer, 0, tail.Length);
    Array.Copy(samples, 0, buffer, tail.Length, samples.Length);
    var output = new List<short>();
    for (; ; )
    {
      int index = (int)Math.Floor(position);
      if (index + 1 >= buffer.Length) break;
      double fraction = position - index;
      double interpolated = buffer[index] * (1.0 - fraction) + buffer[index + 1] * fraction;
      output.Add((short)(int)SpeechNumberHelpers.JsRound(interpolated));
      position += step;
    }
    int drop = Math.Min((int)Math.Floor(position), Math.Max(buffer.Length - 1, 0));
    tail = drop < buffer.Length ? buffer[drop..] : [];
    position -= drop;
    return [.. output];
  }

  public short[] FlushSamples()
  {
    if (fromRate == toRate) return [];
    var output = new List<short>();
    while (tail.Length > 0 && position <= tail.Length - 1)
    {
      output.Add(tail[(int)Math.Floor(position)]);
      position += step;
    }
    tail = [];
    position = 0;
    return [.. output];
  }

  private short[] Decode(byte[] chunk)
  {
    ReadOnlySpan<byte> bytes = chunk;
    byte[]? combined = null;
    if (carry.HasValue)
    {
      combined = new byte[chunk.Length + 1];
      combined[0] = carry.Value;
      Array.Copy(chunk, 0, combined, 1, chunk.Length);
      carry = null;
      bytes = combined;
    }
    if (bytes.Length % 2 == 1)
    {
      carry = bytes[^1];
      bytes = bytes[..^1];
    }
    var samples = new short[bytes.Length / 2];
    for (int i = 0; i < samples.Length; i++)
    {
      samples[i] = BinaryPrimitives.ReadInt16LittleEndian(bytes.Slice(i * 2, 2));
    }
    return samples;
  }
}

public static class SpeechPcm
{
  public const int TargetSampleRate = 16_000;

  public static bool IsWav(ReadOnlySpan<byte> bytes) =>
    bytes.Length >= 12 &&
    bytes[0] == (byte)'R' && bytes[1] == (byte)'I' && bytes[2] == (byte)'F' && bytes[3] == (byte)'F' &&
    bytes[8] == (byte)'W' && bytes[9] == (byte)'A' && bytes[10] == (byte)'V' && bytes[11] == (byte)'E';

  public static SpeechDecodedWav DecodeWav(ReadOnlySpan<byte> bytes)
  {
    if (!IsWav(bytes))
    {
      throw new InvalidDataException(
        "Audio is not a WAV file. This speech server accepts 16-bit PCM WAV only \u2014 convert m4a/webm/mp3 to WAV (e.g. with ffmpeg) before transcribing.");
    }
    long offset = 12;
    ushort format = 0;
    ushort channels = 0;
    uint sampleRate = 0;
    ushort bitsPerSample = 0;
    int dataStart = -1;
    int dataLen = 0;
    while (offset + 8 <= bytes.Length)
    {
      var id = Encoding.ASCII.GetString(bytes.Slice((int)offset, 4));
      uint size = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice((int)offset + 4, 4));
      long body = offset + 8;
      if (id == "fmt " && body + 16 <= bytes.Length)
      {
        format = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)body, 2));
        channels = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)body + 2, 2));
        sampleRate = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice((int)body + 4, 4));
        bitsPerSample = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)body + 14, 2));
      }
      else if (id == "data")
      {
        dataStart = (int)body;
        dataLen = (int)(Math.Min(body + size, bytes.Length) - body);
      }
      offset = body + size + (size % 2);
    }
    if ((format != 1 && format != 0xfffe) || bitsPerSample != 16 || channels < 1 || dataStart < 0)
    {
      throw new InvalidDataException(
        $"Unsupported WAV encoding (format {format}, {bitsPerSample}-bit, {channels} channel(s)). Only 16-bit PCM WAV is supported.");
    }
    var data = bytes.Slice(dataStart, dataLen);
    int frames = data.Length / (2 * channels);
    var samples = new short[frames];
    for (int frame = 0; frame < frames; frame++)
    {
      double sum = 0;
      for (int channel = 0; channel < channels; channel++)
      {
        sum += BinaryPrimitives.ReadInt16LittleEndian(data.Slice((frame * channels + channel) * 2, 2));
      }
      samples[frame] = (short)(int)SpeechNumberHelpers.JsRound(sum / channels);
    }
    return new((int)sampleRate, channels, samples);
  }

  public static short[] Resample(short[] samples, int fromRate, int toRate)
  {
    var resampler = new Pcm16Resampler(fromRate, toRate);
    var head = resampler.PushSamples(samples);
    var tail = resampler.FlushSamples();
    var output = new short[head.Length + tail.Length];
    Array.Copy(head, 0, output, 0, head.Length);
    Array.Copy(tail, 0, output, head.Length, tail.Length);
    return output;
  }

  public static byte[] EncodeWav(short[] samples, int sampleRate)
  {
    var output = new byte[44 + samples.Length * 2];
    "RIFF"u8.CopyTo(output.AsSpan(0, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(4, 4), (uint)(36 + samples.Length * 2));
    "WAVE"u8.CopyTo(output.AsSpan(8, 4));
    "fmt "u8.CopyTo(output.AsSpan(12, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(16, 4), 16u);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(20, 2), 1);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(22, 2), 1);
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(24, 4), (uint)sampleRate);
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(28, 4), (uint)(sampleRate * 2));
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(32, 2), 2);
    BinaryPrimitives.WriteUInt16LittleEndian(output.AsSpan(34, 2), 16);
    "data"u8.CopyTo(output.AsSpan(36, 4));
    BinaryPrimitives.WriteUInt32LittleEndian(output.AsSpan(40, 4), (uint)(samples.Length * 2));
    for (int i = 0; i < samples.Length; i++)
    {
      BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(44 + i * 2, 2), samples[i]);
    }
    return output;
  }

  public static byte[] ToTargetWav(ReadOnlySpan<byte> bytes)
  {
    var decoded = DecodeWav(bytes);
    return EncodeWav(Resample(decoded.Samples, decoded.SampleRate, TargetSampleRate), TargetSampleRate);
  }

  public static byte[] WavToTargetPcm(ReadOnlySpan<byte> bytes)
  {
    var decoded = DecodeWav(bytes);
    return SamplesToBytes(Resample(decoded.Samples, decoded.SampleRate, TargetSampleRate));
  }

  public static byte[] SamplesToBytes(short[] samples)
  {
    var output = new byte[samples.Length * 2];
    for (int i = 0; i < samples.Length; i++)
    {
      BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(i * 2, 2), samples[i]);
    }
    return output;
  }

  public static async IAsyncEnumerable<byte[]> ToTargetBlocks(
    IAsyncEnumerable<byte[]> audio,
    double sampleRate,
    int blockBytes,
    [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var resampler = new Pcm16Resampler(sampleRate, TargetSampleRate);
    var pending = new List<byte>();
    await foreach (var chunk in audio.WithCancellation(cancel).ConfigureAwait(false))
    {
      var converted = sampleRate == TargetSampleRate ? chunk : resampler.Push(chunk);
      if (converted.Length > 0) pending.AddRange(converted);
      while (pending.Count >= blockBytes)
      {
        var block = pending.GetRange(0, blockBytes).ToArray();
        pending.RemoveRange(0, blockBytes);
        yield return block;
      }
    }
    if (sampleRate != TargetSampleRate)
    {
      var flushed = resampler.Flush();
      if (flushed.Length > 0) pending.AddRange(flushed);
    }
    int usable = pending.Count - (pending.Count % 2);
    if (usable > 0) yield return pending.GetRange(0, usable).ToArray();
  }

  internal static async IAsyncEnumerable<byte[]> Single(byte[] bytes)
  {
    await Task.Yield();
    yield return bytes;
  }
}

// ─── 1. @molecule/api-ai-speech-audio8 ────────────────────────────────────────

public sealed class Audio8SpeechError(string message, int status = 0, string? code = null) : Exception(message)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record Audio8SpeechOptions(
  string? RealtimeUrl = null,
  double? TargetDelayMs = null,
  string? DefaultLanguage = null,
  string? Model = null,
  int? ChunkMs = null,
  int? FinalTimeoutMs = null,
  RealtimeSocketFactory? SocketFactory = null);

public sealed class Audio8SpeechProvider(
  Audio8SpeechOptions? options = null,
  Func<string, string?>? env = null) : IStreamingSpeech
{
  public const string DefaultRealtimeUrl = "ws://127.0.0.1:18191/v1/realtime";
  public const int DefaultTargetDelayMs = 480;
  public const string DefaultModel = "audio8-asr-infinite";
  public const int DefaultFinalTimeoutMs = 30_000;
  private static readonly int[] AudioClocksMs = [80, 120, 160];

  private readonly Audio8SpeechOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public string Name => "audio8";
  public bool StreamingAppendOnly => false;

  public static string ToAudio8Language(string? language, string fallback)
  {
    if (string.IsNullOrEmpty(language)) return fallback;
    var primary = language.ToLowerInvariant().Split(['-', '_'])[0];
    if (primary is "zh" or "en") return primary;
    throw new ArgumentException($"Audio8-ASR-Infinite supports Chinese (zh) and English (en) only, got '{language}'");
  }

  public static int AssertTargetDelay(double delayMs)
  {
    if (!double.IsInteger(delayMs) || delayMs < 240 || delayMs > 560 ||
        !AudioClocksMs.Any(clock => (int)delayMs % clock == 0))
    {
      throw new ArgumentException(
        $"Audio8 target delay must be 240\u2013560 ms and a multiple of the audio clock (80/120/160), got {SpeechNumberHelpers.FormatJsNumber(delayMs)}");
    }
    return (int)delayMs;
  }

  public async Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default)
  {
    var pcm = SpeechPcm.WavToTargetPcm(audio);
    var language = ToAudio8Language(options?["language"]?.ToString(), config.DefaultLanguage ?? "en");
    var model = options?["model"]?.ToString();
    var text = "";
    await foreach (var evt in TranscribeStream(
      SpeechPcm.Single(pcm),
      new SpeechStreamParams(Language: language, Model: model),
      cancel).ConfigureAwait(false))
    {
      if (evt.Type == "final") text = evt.Text ?? "";
      else if (evt.Type == "error") throw new Audio8SpeechError(evt.Message ?? "");
    }
    return new JsonObject { ["text"] = text, ["language"] = language };
  }

  public async IAsyncEnumerable<SpeechStreamEvent> TranscribeStream(
    IAsyncEnumerable<byte[]> audio,
    SpeechStreamParams? options = null,
    [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var language = ToAudio8Language(options?.Language, config.DefaultLanguage ?? "en");
    var targetDelayMs = AssertTargetDelay(ResolveTargetDelay());
    var sampleRate = options?.SampleRate ?? SpeechPcm.TargetSampleRate;
    var chunkMs = config.ChunkMs ?? 100;
    var blockBytes = Math.Max(2, (int)Math.Floor(SpeechPcm.TargetSampleRate * chunkMs / 1000.0) * 2);
    var url = SpeechNumberHelpers.FirstNonEmpty(config.RealtimeUrl, getEnv("AUDIO8_REALTIME_URL"), DefaultRealtimeUrl)!;
    var finalTimeoutMs = config.FinalTimeoutMs ?? DefaultFinalTimeoutMs;
    var model = options?.Model ?? config.Model ?? DefaultModel;

    var channel = Channel.CreateUnbounded<SpeechStreamEvent>();
    var gate = new Lock();
    var ended = false;
    var stopped = false;
    CancellationTokenSource? finalTimer = null;

    void EndQueue()
    {
      lock (gate)
      {
        if (ended) return;
        ended = true;
        channel.Writer.TryComplete();
      }
    }

    void Fail(string message)
    {
      lock (gate)
      {
        if (ended) return;
        ended = true;
        channel.Writer.TryWrite(new SpeechStreamEvent("error", Message: message));
        channel.Writer.TryComplete();
      }
    }

    void Push(SpeechStreamEvent evt)
    {
      lock (gate)
      {
        if (ended) return;
        channel.Writer.TryWrite(evt);
      }
    }

    void CancelFinalTimer()
    {
      var t = Interlocked.Exchange(ref finalTimer, null);
      if (t is null) return;
      try { t.Cancel(); }
      catch (Exception) { }
      t.Dispose();
    }

    var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    IRealtimeSocket? socket = null;

    var handlers = new DelegateSocketHandlers(
      onOpen: () => opened.TrySetResult(),
      onText: text =>
      {
        var evt = RealtimeWebSockets.ParseFrame(text);
        if (evt is null) return;
        var type = evt["type"]?.ToString();
        if (type == "transcription.delta")
        {
          if (evt["delta"]?.GetValueKind() == JsonValueKind.String && evt["delta"]!.ToString() is { Length: > 0 } delta)
          {
            Push(new SpeechStreamEvent("partial", Text: delta));
          }
        }
        else if (type == "transcription.done")
        {
          CancelFinalTimer();
          var doneText = evt["text"]?.GetValueKind() == JsonValueKind.String ? evt["text"]!.ToString() : "";
          Push(new SpeechStreamEvent("final", Text: doneText));
          EndQueue();
          socket?.Close(1000);
        }
        else if (type == "error")
        {
          var nested = evt["error"] as JsonObject;
          var message = evt["message"]?.GetValueKind() == JsonValueKind.String
            ? evt["message"]!.ToString()
            : nested?["message"]?.GetValueKind() == JsonValueKind.String
              ? nested["message"]!.ToString()
              : evt.ToJsonString(WireFormat.Compact);
          Fail($"Audio8 realtime error: {message}");
          socket?.Close(1000);
        }
      },
      onBinary: _ => { },
      onClose: (code, reason) =>
      {
        CancelFinalTimer();
        opened.TrySetException(new InvalidOperationException($"connection closed ({code})"));
        bool shouldFail;
        lock (gate) { shouldFail = !ended && !stopped; }
        if (shouldFail)
        {
          Fail($"Audio8 realtime connection closed before transcription.done ({code}{(string.IsNullOrEmpty(reason) ? "" : ": " + reason)})");
        }
        EndQueue();
      },
      onError: message =>
      {
        CancelFinalTimer();
        opened.TrySetException(new InvalidOperationException(message));
        Fail($"Audio8 realtime connection failed: {message}");
      });

    socket = (config.SocketFactory ?? RealtimeWebSockets.OpenClientWebSocket)(
      url,
      new Dictionary<string, string>(),
      handlers);

    using var abortReg = cancel.Register(() =>
    {
      lock (gate) { stopped = true; }
      CancelFinalTimer();
      EndQueue();
      socket.Close(1000);
    });

    async Task PumpAsync()
    {
      await opened.Task.ConfigureAwait(false);
      await socket.SendAsync(new JsonObject
      {
        ["type"] = "session.update",
        ["model"] = model,
        ["language"] = language,
        ["target_delay_ms"] = targetDelayMs,
      }.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);
      await socket.SendAsync(new JsonObject
      {
        ["type"] = "input_audio_buffer.commit",
        ["final"] = false,
      }.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);

      await foreach (var block in SpeechPcm.ToTargetBlocks(audio, sampleRate, blockBytes).ConfigureAwait(false))
      {
        lock (gate) { if (stopped || ended) return; }
        await socket.SendAsync(new JsonObject
        {
          ["type"] = "input_audio_buffer.append",
          ["audio"] = Convert.ToBase64String(block),
        }.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);
      }

      lock (gate) { if (stopped || ended) return; }
      await socket.SendAsync(new JsonObject
      {
        ["type"] = "input_audio_buffer.commit",
        ["final"] = true,
      }.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);

      var timerCts = new CancellationTokenSource();
      var prev = Interlocked.Exchange(ref finalTimer, timerCts);
      prev?.Dispose();
      _ = Task.Delay(finalTimeoutMs, timerCts.Token).ContinueWith(t =>
      {
        if (t.IsCanceled) return;
        Fail($"Audio8 sent no transcription.done within {finalTimeoutMs} ms");
        socket.Close(1000);
      }, TaskScheduler.Default);
    }

    _ = PumpAsync().ContinueWith(t =>
    {
      if (!t.IsFaulted) return;
      var ex = t.Exception?.GetBaseException();
      Fail($"Audio8 stream failed: {ex?.Message ?? "unknown error"}");
      socket.Close(1000);
    }, TaskScheduler.Default);

    try
    {
      while (await channel.Reader.WaitToReadAsync().ConfigureAwait(false))
      {
        while (channel.Reader.TryRead(out var item))
        {
          yield return item;
        }
      }
    }
    finally
    {
      lock (gate) { stopped = true; }
      CancelFinalTimer();
      socket.Close(1000);
    }
  }

  private double ResolveTargetDelay()
  {
    if (config.TargetDelayMs.HasValue) return config.TargetDelayMs.Value;
    var raw = getEnv("AUDIO8_TARGET_DELAY_MS");
    return !string.IsNullOrEmpty(raw) ? SpeechNumberHelpers.ParseJsNumber(raw) : DefaultTargetDelayMs;
  }
}

// ─── 2. @molecule/api-ai-speech-confucius4 ────────────────────────────────────

public sealed class Confucius4SpeechError(string message, int status = 0) : Exception(message)
{
  public int Status => status;
}

public sealed record Confucius4SpeechOptions(
  string? WsUrl = null,
  string? SecretKey = null,
  string? SystemPrompt = null,
  string? DefaultLanguage = null,
  bool? UseVad = null,
  string? Mode = null,
  bool? Smooth = null,
  int? FinalTimeoutMs = null,
  RealtimeSocketFactory? SocketFactory = null,
  Func<string>? RequestIdFactory = null);

public sealed class Confucius4SpeechProvider(
  Confucius4SpeechOptions? options = null,
  Func<string, string?>? env = null) : IStreamingSpeech
{
  public const string DefaultWsUrl = "ws://127.0.0.1:8272/asr_stream_api_v1";
  public const string Eos = "YOUDAO_ONETIME_ASR_STREAM_EOS";
  public const int MaxSystemPromptChars = 4000;
  public const int CloseBadSecretKey = 4401;
  public const int DefaultFinalTimeoutMs = 30_000;
  private const int BlockBytes = (SpeechPcm.TargetSampleRate * 160 * 2) / 1000;

  private readonly Confucius4SpeechOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public string Name => "confucius4";
  public bool StreamingAppendOnly => true;

  public async Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default)
  {
    var pcm = SpeechPcm.WavToTargetPcm(audio);
    var streamParams = new SpeechStreamParams(
      Language: options?["language"]?.ToString(),
      Prompt: options?["prompt"]?.ToString());
    var text = new StringBuilder();
    var closeCode = 0;
    await foreach (var evt in StreamCore(SpeechPcm.Single(pcm), streamParams, code => closeCode = code, cancel).ConfigureAwait(false))
    {
      if (evt.Type == "final") text.Append(evt.Text);
      else if (evt.Type == "error") throw new Confucius4SpeechError(evt.Message ?? "", closeCode);
    }
    return new JsonObject { ["text"] = text.ToString() };
  }

  public IAsyncEnumerable<SpeechStreamEvent> TranscribeStream(
    IAsyncEnumerable<byte[]> audio,
    SpeechStreamParams? options = null,
    CancellationToken cancel = default) =>
    StreamCore(audio, options ?? new SpeechStreamParams(), null, cancel);

  private async IAsyncEnumerable<SpeechStreamEvent> StreamCore(
    IAsyncEnumerable<byte[]> audio,
    SpeechStreamParams options,
    Action<int>? onCloseCode,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    var systemPrompt = options.Prompt ?? config.SystemPrompt ?? getEnv("CONFUCIUS4_SYSTEM_PROMPT");
    if (systemPrompt is not null && systemPrompt.Length > MaxSystemPromptChars)
    {
      throw new ArgumentException(
        $"Confucius4 system_prompt is {systemPrompt.Length} characters; the server accepts at most {MaxSystemPromptChars}");
    }
    var sampleRate = options.SampleRate ?? SpeechPcm.TargetSampleRate;
    var url = SpeechNumberHelpers.FirstNonEmpty(config.WsUrl, getEnv("CONFUCIUS4_WS_URL"), DefaultWsUrl)!;
    var secretKey = SpeechNumberHelpers.FirstNonEmpty(config.SecretKey, getEnv("CONFUCIUS4_SECRET_KEY"));
    if (string.IsNullOrEmpty(secretKey))
    {
      throw new InvalidOperationException("Confucius4 requires CONFUCIUS4_SECRET_KEY");
    }
    var finalTimeoutMs = config.FinalTimeoutMs ?? DefaultFinalTimeoutMs;

    var header = new JsonObject
    {
      ["channels"] = 1,
      ["sample_rate"] = SpeechPcm.TargetSampleRate,
      ["requestId"] = (config.RequestIdFactory ?? (() => Guid.NewGuid().ToString("D")))(),
      ["language"] = options.Language ?? config.DefaultLanguage ?? "zhen",
      ["use_vad"] = config.UseVad ?? false,
      ["secret_key"] = secretKey,
      ["mode"] = config.Mode ?? "slow",
    };
    if (config.Smooth.HasValue) header["smooth"] = config.Smooth.Value;
    if (!string.IsNullOrEmpty(systemPrompt)) header["system_prompt"] = systemPrompt;

    var channel = Channel.CreateUnbounded<SpeechStreamEvent>();
    var gate = new Lock();
    var ended = false;
    var stopped = false;
    var segment = "";
    CancellationTokenSource? finalTimer = null;

    void EndQueue()
    {
      lock (gate)
      {
        if (ended) return;
        ended = true;
        channel.Writer.TryComplete();
      }
    }

    void Fail(string message)
    {
      lock (gate)
      {
        if (ended) return;
        ended = true;
        channel.Writer.TryWrite(new SpeechStreamEvent("error", Message: message));
        channel.Writer.TryComplete();
      }
    }

    void SettleSegmentLocked()
    {
      if (segment.Length == 0 || ended) return;
      channel.Writer.TryWrite(new SpeechStreamEvent("final", Text: segment));
      segment = "";
    }

    void CancelFinalTimer()
    {
      var t = Interlocked.Exchange(ref finalTimer, null);
      if (t is null) return;
      try { t.Cancel(); }
      catch (Exception) { }
      t.Dispose();
    }

    var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    IRealtimeSocket? socket = null;

    var handlers = new DelegateSocketHandlers(
      onOpen: () => opened.TrySetResult(),
      onText: text =>
      {
        var message = RealtimeWebSockets.ParseFrame(text);
        if (message is null) return;
        if (message["status"]?.ToString() == "error")
        {
          Fail("Confucius4 server returned an error");
          socket?.Close(1000);
          return;
        }
        if (message["msg"] is not JsonObject msg) return;
        lock (gate)
        {
          if (ended) return;
          if (msg["text"]?.GetValueKind() == JsonValueKind.String && msg["text"]!.ToString() is { Length: > 0 } delta)
          {
            segment += delta;
            channel.Writer.TryWrite(new SpeechStreamEvent("delta", Text: delta));
          }
          if (msg["reset"]?.GetValueKind() == JsonValueKind.True)
          {
            SettleSegmentLocked();
            channel.Writer.TryWrite(new SpeechStreamEvent("turn-end"));
          }
        }
      },
      onBinary: _ => { },
      onClose: (code, reason) =>
      {
        CancelFinalTimer();
        onCloseCode?.Invoke(code);
        opened.TrySetException(new InvalidOperationException($"connection closed ({code})"));
        lock (gate)
        {
          if (ended || stopped) return;
          if (code == 1000)
          {
            SettleSegmentLocked();
            ended = true;
            channel.Writer.TryComplete();
            return;
          }
        }
        if (code == CloseBadSecretKey)
        {
          Fail("Confucius4 rejected the secret key (close 4401) \u2014 check CONFUCIUS4_SECRET_KEY");
        }
        else
        {
          Fail($"Confucius4 connection closed ({code}{(string.IsNullOrEmpty(reason) ? "" : ": " + reason)})");
        }
      },
      onError: message =>
      {
        CancelFinalTimer();
        opened.TrySetException(new InvalidOperationException(message));
        Fail($"Confucius4 connection failed: {message}");
      });

    socket = (config.SocketFactory ?? RealtimeWebSockets.OpenClientWebSocket)(
      url,
      new Dictionary<string, string>(),
      handlers);

    using var abortReg = cancel.Register(() =>
    {
      lock (gate) { stopped = true; }
      CancelFinalTimer();
      EndQueue();
      socket.Close(1000);
    });

    async Task PumpAsync()
    {
      await opened.Task.ConfigureAwait(false);
      await socket.SendAsync(header.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);
      await foreach (var block in SpeechPcm.ToTargetBlocks(audio, sampleRate, BlockBytes).ConfigureAwait(false))
      {
        lock (gate) { if (stopped || ended) return; }
        await socket.SendAsync(block).ConfigureAwait(false);
      }
      lock (gate) { if (stopped || ended) return; }
      await socket.SendAsync(Eos).ConfigureAwait(false);
      var timerCts = new CancellationTokenSource();
      var prev = Interlocked.Exchange(ref finalTimer, timerCts);
      prev?.Dispose();
      _ = Task.Delay(finalTimeoutMs, timerCts.Token).ContinueWith(t =>
      {
        if (t.IsCanceled) return;
        Fail($"Confucius4 did not close the stream within {finalTimeoutMs} ms of end-of-stream");
        socket.Close(1000);
      }, TaskScheduler.Default);
    }

    _ = PumpAsync().ContinueWith(t =>
    {
      if (!t.IsFaulted) return;
      var ex = t.Exception?.GetBaseException();
      Fail($"Confucius4 stream failed: {ex?.Message ?? "unknown error"}");
      socket.Close(1000);
    }, TaskScheduler.Default);

    try
    {
      while (await channel.Reader.WaitToReadAsync().ConfigureAwait(false))
      {
        while (channel.Reader.TryRead(out var item))
        {
          yield return item;
        }
      }
    }
    finally
    {
      lock (gate) { stopped = true; }
      CancelFinalTimer();
      socket.Close(1000);
    }
  }
}

// ─── 3. @molecule/api-ai-speech-nemo-speech ───────────────────────────────────

public sealed class NemoSpeechError(string message, int status, string? code = null, Exception? cause = null)
  : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record NemoSpeechOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  string? DefaultModel = null,
  int? TimeoutMs = null,
  int? FinalTimeoutMs = null,
  JsonObject? SessionUpdate = null,
  RealtimeSocketFactory? SocketFactory = null);

public sealed class NemoSpeechProvider(
  HttpClient client,
  NemoSpeechOptions? options = null,
  Func<string, string?>? env = null) : IStreamingSpeech
{
  public const string DefaultUrl = "http://127.0.0.1:8080";
  public const int DefaultTimeoutMs = 300_000;
  public const int DefaultFinalTimeoutMs = 30_000;
  public const int MaxDiarizationSpeakers = 8;

  private const int StreamBlockBytes = (SpeechPcm.TargetSampleRate / 10) * 2;
  private const string EventDelta = "conversation.item.input_audio_transcription.delta";
  private const string EventCompleted = "conversation.item.input_audio_transcription.completed";
  private static readonly Regex SpeakerPattern = new(@"^(?:speaker[_\s-]?)?(\d+)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private readonly NemoSpeechOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public string Name => "nemo-speech";
  public bool StreamingAppendOnly => false;

  public static string? SpeakerLabel(JsonNode? raw)
  {
    if (raw is null) return null;
    if (SpeechNumberHelpers.TryGetDouble(raw, out var n) && double.IsInteger(n) && n >= 0)
    {
      return $"speaker_{(long)n}";
    }
    if (raw.GetValueKind() == JsonValueKind.String)
    {
      var trimmed = raw.ToString().Trim();
      if (trimmed.Length == 0) return null;
      var match = SpeakerPattern.Match(trimmed);
      return match.Success
        ? $"speaker_{long.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture)}"
        : trimmed;
    }
    return null;
  }

  public static JsonArray? SegmentsFromWords(SpeechStreamWord[] words)
  {
    if (!words.Any(w => w.Speaker is not null)) return null;
    var segments = new List<JsonObject>();
    foreach (var word in words)
    {
      var last = segments.Count > 0 ? segments[^1] : null;
      var lastSpeaker = last is not null && last.TryGetPropertyValue("speaker", out var sp) ? sp?.ToString() : null;
      if (last is not null && lastSpeaker == word.Speaker)
      {
        last["end"] = word.End;
        last["text"] = $"{last["text"]!.ToString()} {word.Word.Trim()}";
      }
      else
      {
        var seg = new JsonObject
        {
          ["id"] = segments.Count,
          ["start"] = word.Start,
          ["end"] = word.End,
          ["text"] = word.Word.Trim(),
        };
        if (word.Speaker is not null) seg["speaker"] = word.Speaker;
        segments.Add(seg);
      }
    }
    return [.. segments];
  }

  private static SpeechStreamWord[] MapWords(JsonNode? rawWords)
  {
    if (rawWords is not JsonArray arr) return [];
    var result = new List<SpeechStreamWord>(arr.Count);
    foreach (var item in arr)
    {
      if (item is not JsonObject obj) continue;
      var word = obj["word"]?.GetValueKind() == JsonValueKind.String ? obj["word"]!.ToString() : "";
      var start = SpeechNumberHelpers.TryGetDouble(obj["start"], out var s) ? s : 0;
      var end = SpeechNumberHelpers.TryGetDouble(obj["end"], out var e) ? e : 0;
      var speaker = SpeakerLabel(obj["speaker"]);
      result.Add(new SpeechStreamWord(word, start, end, speaker));
    }
    return [.. result];
  }

  private static void AssertMaxSpeakers(double? maxSpeakers)
  {
    if (!maxSpeakers.HasValue) return;
    if (!double.IsInteger(maxSpeakers.Value) || maxSpeakers.Value < 1)
    {
      throw new ArgumentException($"maxSpeakers must be a positive integer, got {SpeechNumberHelpers.FormatJsNumber(maxSpeakers.Value)}");
    }
    if (maxSpeakers.Value > MaxDiarizationSpeakers)
    {
      throw new ArgumentException(
        $"maxSpeakers {SpeechNumberHelpers.FormatJsNumber(maxSpeakers.Value)} exceeds the diarizer's limit of {MaxDiarizationSpeakers} speakers");
    }
  }

  private static string NormalizeBaseUrl(string raw) =>
    Regex.Replace(raw.Trim().TrimEnd('/'), "/v1$", "", RegexOptions.CultureInvariant);

  private (string BaseUrl, string? ApiKey, int TimeoutMs) ResolveConfig()
  {
    var apiKey = config.ApiKey ?? getEnv("NEMO_SPEECH_API_KEY");
    var baseUrl = NormalizeBaseUrl(SpeechNumberHelpers.FirstNonEmpty(config.BaseUrl, getEnv("NEMO_SPEECH_URL"), DefaultUrl)!);
    return (baseUrl, string.IsNullOrEmpty(apiKey) ? null : apiKey, config.TimeoutMs ?? DefaultTimeoutMs);
  }

  private static MultipartFormDataContent CreateWavForm(byte[] audio)
  {
    var wav = SpeechPcm.ToTargetWav(audio);
    var form = new MultipartFormDataContent();
    var file = new ByteArrayContent(wav);
    file.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
    form.Add(file, "file", "audio.wav");
    return form;
  }

  private static void AddFormField(MultipartFormDataContent form, string name, string value)
  {
    var part = new StringContent(value);
    part.Headers.ContentType = null;
    form.Add(part, name);
  }

  public async Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default)
  {
    var responseFormat = options?["responseFormat"]?.ToString() ?? "verbose_json";
    var diarize = options?["diarize"]?.GetValueKind() == JsonValueKind.True;
    if (diarize && responseFormat != "verbose_json")
    {
      throw new ArgumentException(
        $"diarize requires responseFormat 'verbose_json' (got '{responseFormat}') \u2014 the server only returns speakers there");
    }
    double? maxSpeakers = options is not null && SpeechNumberHelpers.TryGetDouble(options["maxSpeakers"], out var ms) ? ms : null;
    AssertMaxSpeakers(maxSpeakers);
    var cfg = ResolveConfig();

    using var form = CreateWavForm(audio);
    var model = options?["model"]?.ToString() ?? config.DefaultModel;
    if (model is not null) AddFormField(form, "model", model);
    AddFormField(form, "response_format", responseFormat);
    if (options?["language"]?.ToString() is { } language) AddFormField(form, "language", language);
    if (diarize) AddFormField(form, "diarization", "true");

    using var response = await RequestAsync(cfg, "/v1/audio/transcriptions", form, cancel).ConfigureAwait(false);
    if (responseFormat is "text" or "srt" or "vtt")
    {
      return new JsonObject { ["text"] = await response.Content.ReadAsStringAsync(cancel).ConfigureAwait(false) };
    }
    var rawJson = await response.Content.ReadAsStringAsync(cancel).ConfigureAwait(false);
    var data = JsonNode.Parse(rawJson) as JsonObject ?? new JsonObject();
    var result = new JsonObject
    {
      ["text"] = data["text"]?.GetValueKind() == JsonValueKind.String ? data["text"]!.ToString() : "",
    };
    if (data["words"] is not null)
    {
      var words = MapWords(data["words"]);
      var wordsArr = new JsonArray();
      foreach (var w in words)
      {
        var wObj = new JsonObject { ["word"] = w.Word, ["start"] = w.Start, ["end"] = w.End };
        if (w.Speaker is not null) wObj["speaker"] = w.Speaker;
        wordsArr.Add(wObj);
      }
      result["words"] = wordsArr;
      var segments = SegmentsFromWords(words);
      if (segments is not null) result["segments"] = segments;
    }
    return result;
  }

  public async Task<JsonObject> Diarize(byte[] audio, double? maxSpeakers = null, CancellationToken cancel = default)
  {
    AssertMaxSpeakers(maxSpeakers);
    var cfg = ResolveConfig();
    using var form = CreateWavForm(audio);
    using var response = await RequestAsync(cfg, "/v1/audio/diarizations", form, cancel).ConfigureAwait(false);
    var rawJson = await response.Content.ReadAsStringAsync(cancel).ConfigureAwait(false);
    var data = JsonNode.Parse(rawJson) as JsonObject ?? new JsonObject();
    var segments = new List<(double Start, double End, string Speaker)>();
    if (data["segments"] is JsonArray arr)
    {
      foreach (var item in arr)
      {
        if (item is not JsonObject seg) continue;
        var start = SpeechNumberHelpers.TryGetDouble(seg["start"], out var s) ? s : 0;
        var end = SpeechNumberHelpers.TryGetDouble(seg["end"], out var e) ? e : 0;
        var speaker = SpeakerLabel(seg["speaker"]) ?? "speaker_unknown";
        segments.Add((start, end, speaker));
      }
    }
    var ordered = new JsonArray();
    foreach (var seg in segments.OrderBy(s => s.Start))
    {
      ordered.Add(new JsonObject
      {
        ["start"] = seg.Start,
        ["end"] = seg.End,
        ["speaker"] = seg.Speaker,
      });
    }
    return new JsonObject { ["segments"] = ordered };
  }

  public async IAsyncEnumerable<SpeechStreamEvent> TranscribeStream(
    IAsyncEnumerable<byte[]> audio,
    SpeechStreamParams? options = null,
    [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var sampleRate = options?.SampleRate ?? SpeechPcm.TargetSampleRate;
    var cfg = ResolveConfig();
    var url = $"{RealtimeWebSockets.ToWebSocketUrl(cfg.BaseUrl)}/v1/audio/transcriptions/realtime";
    var headers = cfg.ApiKey is not null
      ? new Dictionary<string, string> { ["Authorization"] = $"Bearer {cfg.ApiKey}" }
      : new Dictionary<string, string>();
    var finalTimeoutMs = config.FinalTimeoutMs ?? DefaultFinalTimeoutMs;

    var channel = Channel.CreateUnbounded<SpeechStreamEvent>();
    var gate = new Lock();
    var ended = false;
    var stopped = false;
    var committed = false;
    CancellationTokenSource? finalTimer = null;
    CancellationTokenSource? readyTimer = null;

    void EndQueue()
    {
      lock (gate)
      {
        if (ended) return;
        ended = true;
        channel.Writer.TryComplete();
      }
    }

    void Fail(string message)
    {
      lock (gate)
      {
        if (ended) return;
        ended = true;
        channel.Writer.TryWrite(new SpeechStreamEvent("error", Message: message));
        channel.Writer.TryComplete();
      }
    }

    void Push(SpeechStreamEvent evt)
    {
      lock (gate)
      {
        if (ended) return;
        channel.Writer.TryWrite(evt);
      }
    }

    static void CancelTimer(ref CancellationTokenSource? slot)
    {
      var t = Interlocked.Exchange(ref slot, null);
      if (t is null) return;
      try { t.Cancel(); }
      catch (Exception) { }
      t.Dispose();
    }

    var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    IRealtimeSocket? socket = null;

    var handlers = new DelegateSocketHandlers(
      onOpen: () =>
      {
        var timerCts = new CancellationTokenSource();
        var prev = Interlocked.Exchange(ref readyTimer, timerCts);
        prev?.Dispose();
        _ = Task.Delay(finalTimeoutMs, timerCts.Token).ContinueWith(t =>
        {
          if (t.IsCanceled) return;
          ready.TrySetException(new InvalidOperationException($"no session.created within {finalTimeoutMs} ms"));
        }, TaskScheduler.Default);
      },
      onText: text =>
      {
        var evt = RealtimeWebSockets.ParseFrame(text);
        if (evt is null) return;
        var type = evt["type"]?.ToString();
        if (type == "session.created")
        {
          CancelTimer(ref readyTimer);
          ready.TrySetResult();
        }
        else if (type == EventDelta)
        {
          var delta = evt["delta"]?.GetValueKind() == JsonValueKind.String
            ? evt["delta"]!.ToString()
            : evt["text"]?.GetValueKind() == JsonValueKind.String
              ? evt["text"]!.ToString()
              : null;
          if (!string.IsNullOrEmpty(delta)) Push(new SpeechStreamEvent("partial", Text: delta));
        }
        else if (type == EventCompleted)
        {
          var finalText = evt["transcript"]?.GetValueKind() == JsonValueKind.String
            ? evt["transcript"]!.ToString()
            : evt["text"]?.GetValueKind() == JsonValueKind.String
              ? evt["text"]!.ToString()
              : "";
          var words = MapWords(evt["words"]);
          Push(new SpeechStreamEvent("final", Text: finalText, Words: words.Length > 0 ? words : null));
          bool isCommitted;
          lock (gate) { isCommitted = committed; }
          if (isCommitted)
          {
            CancelTimer(ref finalTimer);
            EndQueue();
            socket?.Close(1000);
          }
        }
        else if (type == "error" || evt.ContainsKey("error"))
        {
          var errorObj = evt["error"] as JsonObject;
          var message = errorObj?["message"]?.GetValueKind() == JsonValueKind.String
            ? errorObj["message"]!.ToString()
            : evt.ToJsonString(WireFormat.Compact);
          Fail($"NeMo-Speech realtime error: {message}");
          socket?.Close(1000);
        }
      },
      onBinary: _ => { },
      onClose: (code, reason) =>
      {
        CancelTimer(ref finalTimer);
        CancelTimer(ref readyTimer);
        ready.TrySetException(new InvalidOperationException($"connection closed ({code})"));
        bool shouldFail;
        lock (gate) { shouldFail = !ended && !stopped && code != 1000; }
        if (shouldFail)
        {
          Fail($"NeMo-Speech realtime connection closed ({code}{(string.IsNullOrEmpty(reason) ? "" : ": " + reason)})");
        }
        EndQueue();
      },
      onError: message =>
      {
        CancelTimer(ref finalTimer);
        CancelTimer(ref readyTimer);
        ready.TrySetException(new InvalidOperationException(message));
        Fail($"NeMo-Speech realtime connection failed: {message}");
      });

    socket = (config.SocketFactory ?? RealtimeWebSockets.OpenClientWebSocket)(url, headers, handlers);

    using var abortReg = cancel.Register(() =>
    {
      lock (gate) { stopped = true; }
      CancelTimer(ref finalTimer);
      CancelTimer(ref readyTimer);
      EndQueue();
      socket.Close(1000);
    });

    async Task PumpAsync()
    {
      await ready.Task.ConfigureAwait(false);
      if (config.SessionUpdate is not null)
      {
        lock (gate) { if (stopped || ended) return; }
        var update = config.SessionUpdate.DeepClone().AsObject();
        update["type"] = "session.update";
        await socket.SendAsync(update.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);
      }
      await foreach (var block in SpeechPcm.ToTargetBlocks(audio, sampleRate, StreamBlockBytes).ConfigureAwait(false))
      {
        lock (gate) { if (stopped || ended) return; }
        await socket.SendAsync(block).ConfigureAwait(false);
      }
      lock (gate)
      {
        if (stopped || ended) return;
        committed = true;
      }
      await socket.SendAsync(new JsonObject { ["type"] = "input_audio_buffer.commit" }.ToJsonString(WireFormat.Compact)).ConfigureAwait(false);
      var timerCts = new CancellationTokenSource();
      var prev = Interlocked.Exchange(ref finalTimer, timerCts);
      prev?.Dispose();
      _ = Task.Delay(finalTimeoutMs, timerCts.Token).ContinueWith(t =>
      {
        if (t.IsCanceled) return;
        Fail($"NeMo-Speech sent no completed transcription within {finalTimeoutMs} ms");
        socket.Close(1000);
      }, TaskScheduler.Default);
    }

    _ = PumpAsync().ContinueWith(t =>
    {
      if (!t.IsFaulted) return;
      var ex = t.Exception?.GetBaseException();
      Fail($"NeMo-Speech stream failed: {ex?.Message ?? "unknown error"}");
      socket.Close(1000);
    }, TaskScheduler.Default);

    try
    {
      while (await channel.Reader.WaitToReadAsync().ConfigureAwait(false))
      {
        while (channel.Reader.TryRead(out var item))
        {
          yield return item;
        }
      }
    }
    finally
    {
      lock (gate) { stopped = true; }
      CancelTimer(ref finalTimer);
      CancelTimer(ref readyTimer);
      socket.Close(1000);
    }
  }

  private async Task<HttpResponseMessage> RequestAsync(
    (string BaseUrl, string? ApiKey, int TimeoutMs) cfg,
    string path,
    MultipartFormDataContent body,
    CancellationToken cancel)
  {
    using var req = new HttpRequestMessage(HttpMethod.Post, cfg.BaseUrl + path) { Content = body };
    if (cfg.ApiKey is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new NemoSpeechError($"NeMo-Speech server unreachable at {cfg.BaseUrl}: {ex.Message}", 0, null, ex);
    }

    if (!response.IsSuccessStatusCode)
    {
      using (response)
      {
        int status = (int)response.StatusCode;
        string raw;
        try
        {
          raw = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (!cancel.IsCancellationRequested)
        {
          raw = $"(error body unreadable: {ex.Message})";
        }
        string message = $"HTTP {status}";
        string? code = null;
        try
        {
          var parsed = JsonNode.Parse(raw) as JsonObject;
          var errObj = parsed?["error"] as JsonObject;
          if (errObj?["message"]?.GetValueKind() == JsonValueKind.String && errObj["message"]!.ToString() is { Length: > 0 } m)
            message = m;
          if (errObj?["type"]?.GetValueKind() == JsonValueKind.String)
            code = errObj["type"]!.ToString();
        }
        catch (JsonException)
        {
          if (raw.Length is > 0 and < 200) message = raw;
        }
        throw new NemoSpeechError($"NeMo-Speech error: {message}", status, code);
      }
    }
    return response;
  }
}

internal sealed class DelegateSocketHandlers(
  Action onOpen,
  Action<string> onText,
  Action<byte[]> onBinary,
  Action<int, string> onClose,
  Action<string> onError) : IRealtimeSocketHandlers
{
  public void OnOpen() => onOpen();
  public void OnMessage(string text) => onText(text);
  public void OnMessage(byte[] data) => onBinary(data);
  public void OnClose(int code, string reason) => onClose(code, reason);
  public void OnError(string message) => onError(message);
}

// ─── 4. @molecule/api-ai-speech-whistle ───────────────────────────────────────

public sealed class WhistleWavError(string code, string message) : Exception(message)
{
  public string Code => code;
}

public sealed class WhistleEngineError(string code, string message, Exception? cause = null) : Exception(message, cause)
{
  public string Code => code;
}

public sealed record WhistleDecodedWav(
  float[] Samples,
  int SampleRate,
  double Duration,
  int SourceSampleRate);

public sealed record WhistleModelProgressEvent(
  string Status,
  int? Progress = null,
  string? File = null);

public sealed record WhistleWord(string Word, double Start, double End, double Probability);

public sealed record WhistleTranscript(
  string Text,
  string Language,
  double TtftMs,
  double DecodeTps,
  WhistleWord[]? Words = null);

public sealed record WhistleStreamResult(
  string Text,
  WhistleWord[] Words,
  string Pending,
  string Language,
  double Received,
  double PassMs);

public sealed record WhistleEngineSource(
  string JsUrl,
  string WasmUrl,
  string WeightsUrl,
  string? EnginePath = null,
  string? WasmPath = null,
  string? WeightsPath = null);

public sealed record WhistleEngineCallOptions(
  string? Language = null,
  string? Keywords = null,
  bool WordTimestamps = false);

public interface IWhistleEngine
{
  WhistleTranscript Transcribe(float[] pcm, WhistleEngineCallOptions? options = null);
  WhistleStreamResult StreamProcess(float[] pcm, WhistleEngineCallOptions? options = null);
  WhistleStreamResult StreamStop();
}

public delegate Task<IWhistleEngine> WhistleEngineRuntimeFactory(
  byte[] glueBytes,
  byte[] wasmBytes,
  byte[] weightsBytes,
  CancellationToken cancel);

public sealed class WhistleFloatBlockResampler
{
  private readonly double fromRate;
  private readonly double toRate;
  private readonly int blockSize;
  private float[] raw = [];
  private long rawStart;
  private long produced;

  public WhistleFloatBlockResampler(double fromRate, double toRate, double blockSize)
  {
    if (!double.IsFinite(fromRate) || fromRate <= 0)
    {
      throw new ArgumentException(
        $"FloatBlockResampler: fromRate must be a finite, positive sample rate (got {SpeechNumberHelpers.FormatJsNumber(fromRate)})");
    }
    if (!double.IsFinite(toRate) || toRate <= 0)
    {
      throw new ArgumentException(
        $"FloatBlockResampler: toRate must be a finite, positive sample rate (got {SpeechNumberHelpers.FormatJsNumber(toRate)})");
    }
    if (!double.IsFinite(blockSize) || blockSize <= 0)
    {
      throw new ArgumentException(
        $"FloatBlockResampler: blockSize must be a finite, positive number of samples (got {SpeechNumberHelpers.FormatJsNumber(blockSize)})");
    }
    this.fromRate = fromRate;
    this.toRate = toRate;
    this.blockSize = (int)blockSize;
  }

  public List<float[]> Push(float[] chunk)
  {
    var blocks = new List<float[]>();
    if (fromRate == toRate)
    {
      var merged = new float[raw.Length + chunk.Length];
      Array.Copy(raw, 0, merged, 0, raw.Length);
      Array.Copy(chunk, 0, merged, raw.Length, chunk.Length);
      int start = 0;
      while (start + blockSize <= merged.Length)
      {
        var block = new float[blockSize];
        Array.Copy(merged, start, block, 0, blockSize);
        blocks.Add(block);
        start += blockSize;
      }
      raw = start < merged.Length ? merged[start..] : [];
      return blocks;
    }

    double ratio = fromRate / toRate;
    var buf = new float[raw.Length + chunk.Length];
    Array.Copy(raw, 0, buf, 0, raw.Length);
    Array.Copy(chunk, 0, buf, raw.Length, chunk.Length);
    raw = buf;
    for (; ; )
    {
      long lastNeeded = (long)Math.Floor((produced + blockSize - 1) * ratio) + 1;
      if (lastNeeded > rawStart + raw.Length - 1) break;
      var block = new float[blockSize];
      for (int i = 0; i < blockSize; i++)
      {
        double position = (produced + i) * ratio - rawStart;
        int index = (int)Math.Floor(position);
        double frac = position - index;
        float a = index >= 0 && index < raw.Length ? raw[index] : 0f;
        float b = index + 1 >= 0 && index + 1 < raw.Length ? raw[index + 1] : a;
        block[i] = (float)(a + (b - a) * frac);
      }
      produced += blockSize;
      long keepFrom = Math.Min((long)Math.Floor(produced * ratio) - rawStart, raw.Length);
      if (keepFrom > 0)
      {
        raw = keepFrom < raw.Length ? raw[(int)keepFrom..] : [];
        rawStart += keepFrom;
      }
      blocks.Add(block);
    }
    return blocks;
  }

  public float[]? Flush()
  {
    if (raw.Length == 0) return null;
    double ratio = fromRate / toRate;
    long lastAbsolute = rawStart + raw.Length - 1;
    long count = (long)Math.Floor(lastAbsolute / ratio) - produced + 1;
    if (count <= 0) return null;
    var block = new float[(int)count];
    for (int i = 0; i < block.Length; i++)
    {
      double position = (produced + i) * ratio - rawStart;
      int index = (int)Math.Floor(position);
      double frac = position - index;
      float a = index >= 0 && index < raw.Length ? raw[index] : 0f;
      float b = index + 1 >= 0 && index + 1 < raw.Length ? raw[index + 1] : a;
      block[i] = (float)(a + (b - a) * frac);
    }
    produced += count;
    if (fromRate == toRate)
    {
      rawStart += raw.Length;
      raw = [];
    }
    else
    {
      rawStart = lastAbsolute;
      raw = [raw[^1]];
    }
    return block;
  }
}

public static class WhistleWav
{
  public const int WhistleSampleRate = 16_000;
  public const int MinSourceSampleRate = 4000;
  public const int MaxSourceSampleRate = 384_000;
  private const ushort FormatPcm = 0x0001;
  private const ushort FormatFloat = 0x0003;

  private static readonly Dictionary<ushort, string> FormatNames = new()
  {
    [0x0006] = "a-law",
    [0x0007] = "\u03bc-law",
    [0x0011] = "IMA ADPCM",
    [0xfffe] = "WAVE_FORMAT_EXTENSIBLE",
  };

  public static float[] ResampleLinear(float[] samples, double fromRate, double toRate)
  {
    if (fromRate == toRate) return samples;
    double ratio = fromRate / toRate;
    int outLength = (int)Math.Floor(samples.Length / ratio);
    var output = new float[outLength];
    for (int i = 0; i < outLength; i++)
    {
      double position = i * ratio;
      int index = (int)Math.Floor(position);
      double frac = position - index;
      float a = index >= 0 && index < samples.Length ? samples[index] : 0f;
      float b = index + 1 >= 0 && index + 1 < samples.Length ? samples[index + 1] : a;
      output[i] = (float)(a + (b - a) * frac);
    }
    return output;
  }

  public static WhistleDecodedWav DecodeWavToMono16k(ReadOnlySpan<byte> bytes)
  {
    if (bytes.Length < 12 || bytes[0] != 0x52 || bytes[1] != 0x49 || bytes[2] != 0x46 || bytes[3] != 0x46)
    {
      throw new WhistleWavError("not-wav", "audio is not a RIFF/WAVE file");
    }
    if (bytes[8] != 0x57 || bytes[9] != 0x41 || bytes[10] != 0x56 || bytes[11] != 0x45)
    {
      throw new WhistleWavError("not-wav", "RIFF container is not a WAVE file");
    }

    long offset = 12;
    ushort audioFormat = 0;
    ushort channels = 0;
    uint sampleRate = 0;
    ushort bitsPerSample = 0;
    int dataStart = -1;
    int dataLength = 0;

    while (offset + 8 <= bytes.Length)
    {
      var chunkId = Encoding.ASCII.GetString(bytes.Slice((int)offset, 4));
      uint chunkSize = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice((int)offset + 4, 4));
      long body = offset + 8;
      if (chunkId == "fmt ")
      {
        if (body + 16 > bytes.Length)
        {
          throw new WhistleWavError("truncated", "fmt chunk is truncated");
        }
        audioFormat = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)body, 2));
        channels = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)body + 2, 2));
        sampleRate = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice((int)body + 4, 4));
        bitsPerSample = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)body + 14, 2));
      }
      else if (chunkId == "data")
      {
        dataStart = (int)body;
        dataLength = (int)(Math.Min(body + chunkSize, bytes.Length) - body);
      }
      offset = body + chunkSize + (chunkSize % 2);
    }

    if (audioFormat == 0 || channels == 0 || sampleRate == 0)
    {
      throw new WhistleWavError("truncated", "WAV file has no fmt chunk");
    }
    if (dataStart < 0 || dataLength == 0)
    {
      throw new WhistleWavError("truncated", "WAV file has no data chunk");
    }
    if (audioFormat != FormatPcm && audioFormat != FormatFloat)
    {
      var formatName = FormatNames.GetValueOrDefault(audioFormat) ?? audioFormat.ToString(CultureInfo.InvariantCulture);
      throw new WhistleWavError(
        "unsupported-format",
        $"WAV audio format {formatName} is compressed or exotic \u2014 decode to uncompressed PCM WAV first (e.g. ffmpeg -i in.webm out.wav)");
    }
    if (audioFormat == FormatFloat && bitsPerSample != 32)
    {
      throw new WhistleWavError("unsupported-format", $"float WAV must be 32-bit, got {bitsPerSample}-bit");
    }
    if (bitsPerSample is not (8 or 16 or 24 or 32))
    {
      throw new WhistleWavError(
        "unsupported-format",
        $"unsupported PCM bit depth {bitsPerSample} (8/16/24/32-bit integer or 32-bit float)");
    }
    if (sampleRate < MinSourceSampleRate || sampleRate > MaxSourceSampleRate)
    {
      throw new WhistleWavError(
        "unsupported-format",
        $"WAV sample rate {sampleRate} Hz is outside the supported range ({MinSourceSampleRate}\u2013{MaxSourceSampleRate} Hz)");
    }

    var data = bytes.Slice(dataStart, dataLength);
    int bytesPerSample = bitsPerSample / 8;
    int frameCount = data.Length / (bytesPerSample * channels);
    var mono = new float[frameCount];

    if (audioFormat == FormatFloat)
    {
      for (int frame = 0; frame < frameCount; frame++)
      {
        double sum = 0;
        for (int ch = 0; ch < channels; ch++)
        {
          sum += BinaryPrimitives.ReadSingleLittleEndian(data.Slice((frame * channels + ch) * 4, 4));
        }
        mono[frame] = (float)(sum / channels);
      }
    }
    else
    {
      for (int frame = 0; frame < frameCount; frame++)
      {
        double sum = 0;
        for (int ch = 0; ch < channels; ch++)
        {
          int pos = (frame * channels + ch) * bytesPerSample;
          switch (bitsPerSample)
          {
            case 8:
              sum += (data[pos] - 128) / 128.0;
              break;
            case 16:
              sum += BinaryPrimitives.ReadInt16LittleEndian(data.Slice(pos, 2)) / 32768.0;
              break;
            case 24:
              {
                int v = data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16);
                if (v >= 0x800000) v -= 0x1000000;
                sum += v / 8388608.0;
                break;
              }
            default:
              sum += BinaryPrimitives.ReadInt32LittleEndian(data.Slice(pos, 4)) / 2147483648.0;
              break;
          }
        }
        mono[frame] = (float)(sum / channels);
      }
    }

    var samples = ResampleLinear(mono, sampleRate, WhistleSampleRate);
    return new WhistleDecodedWav(samples, WhistleSampleRate, samples.Length / (double)WhistleSampleRate, (int)sampleRate);
  }
}

public sealed class WhistleEngineLoader(
  HttpClient client,
  WhistleEngineRuntimeFactory? runtimeFactory = null)
{
  private readonly ConcurrentDictionary<string, Task<IWhistleEngine>> cache = new(StringComparer.Ordinal);

  public static string? NormalizeKeywords(string[]? keywords) =>
    keywords is null ? null : NormalizeKeywords(string.Join('\n', keywords));

  public static string? NormalizeKeywords(string? keywords) =>
    string.IsNullOrEmpty(keywords) ? null : keywords;

  public Task<IWhistleEngine> LoadAsync(
    WhistleEngineSource source,
    Action<WhistleModelProgressEvent>? onProgress = null,
    int timeoutMs = 120_000,
    CancellationToken cancel = default)
  {
    var key = $"{source.EnginePath ?? ""}\0{source.JsUrl}\0{source.WasmPath ?? ""}\0{source.WasmUrl}\0{source.WeightsPath ?? source.WeightsUrl}";
    return cache.GetOrAdd(key, cacheKey =>
    {
      var task = LoadCoreAsync(source, onProgress, timeoutMs, cancel);
      _ = task.ContinueWith(t =>
      {
        if (!t.IsFaulted && !t.IsCanceled) return;
        onProgress?.Invoke(new WhistleModelProgressEvent("error"));
        cache.TryRemove(new KeyValuePair<string, Task<IWhistleEngine>>(cacheKey, task));
      }, TaskScheduler.Default);
      return task;
    });
  }

  private async Task<IWhistleEngine> LoadCoreAsync(
    WhistleEngineSource source,
    Action<WhistleModelProgressEvent>? onProgress,
    int timeoutMs,
    CancellationToken cancel)
  {
    onProgress?.Invoke(new WhistleModelProgressEvent("loading"));
    var glueBytes = await ReadEngineFileAsync(source.EnginePath, source.JsUrl, "needle.js", onProgress, timeoutMs, cancel).ConfigureAwait(false);
    var wasmTask = ReadEngineFileAsync(source.WasmPath, source.WasmUrl, "needle.wasm", onProgress, timeoutMs, cancel);
    var weightsTask = ReadEngineFileAsync(source.WeightsPath, source.WeightsUrl, "whistle.cact", onProgress, timeoutMs, cancel);
    await Task.WhenAll(wasmTask, weightsTask).ConfigureAwait(false);
    var wasmBytes = await wasmTask.ConfigureAwait(false);
    var weightsBytes = await weightsTask.ConfigureAwait(false);

    if (runtimeFactory is null)
    {
      throw new WhistleEngineError("load-failed", "No Whistle WASM runtime bridge is configured in this .NET host.");
    }
    var inner = await runtimeFactory(glueBytes, wasmBytes, weightsBytes, cancel).ConfigureAwait(false);
    onProgress?.Invoke(new WhistleModelProgressEvent("ready"));
    return new GuardedWhistleEngine(inner);
  }

  private async Task<byte[]> ReadEngineFileAsync(
    string? path,
    string url,
    string file,
    Action<WhistleModelProgressEvent>? onProgress,
    int timeoutMs,
    CancellationToken cancel)
  {
    if (path is not null)
    {
      try
      {
        return await File.ReadAllBytesAsync(path, cancel).ConfigureAwait(false);
      }
      catch (Exception ex) when (!cancel.IsCancellationRequested)
      {
        throw new WhistleEngineError("download-failed", $"Whistle engine file {file} could not be read from {path}: {ex.Message}", ex);
      }
    }

    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(timeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new WhistleEngineError("download-failed", $"Whistle engine file {file} could not be fetched from {url}: {ex.Message}", ex);
    }

    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        throw new WhistleEngineError(
          "download-failed",
          $"Whistle engine file {file} fetch failed: HTTP {(int)response.StatusCode} from {url}");
      }
      try
      {
        long total = response.Content.Headers.ContentLength ?? 0;
        if (total <= 0)
        {
          return await response.Content.ReadAsByteArrayAsync(timeout.Token).ConfigureAwait(false);
        }
        await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
        using var memory = new MemoryStream();
        var buffer = new byte[16384];
        long loaded = 0;
        int read;
        while ((read = await stream.ReadAsync(buffer, timeout.Token).ConfigureAwait(false)) > 0)
        {
          memory.Write(buffer, 0, read);
          loaded += read;
          onProgress?.Invoke(new WhistleModelProgressEvent(
            "downloading",
            Math.Min(100, (int)SpeechNumberHelpers.JsRound((loaded / (double)total) * 100.0)),
            file));
        }
        return memory.ToArray();
      }
      catch (Exception ex) when (!cancel.IsCancellationRequested)
      {
        throw new WhistleEngineError("download-failed", $"Whistle engine file {file} download failed mid-stream from {url}: {ex.Message}", ex);
      }
    }
  }

  private sealed class GuardedWhistleEngine(IWhistleEngine inner) : IWhistleEngine
  {
    public WhistleTranscript Transcribe(float[] pcm, WhistleEngineCallOptions? options = null)
    {
      if (pcm.Length > WhistleSpeechProvider.WhistleMaxClipSeconds * WhistleWav.WhistleSampleRate)
      {
        throw new WhistleEngineError(
          "transcribe-failed",
          $"clip is {SpeechNumberHelpers.FormatJsNumber(pcm.Length / (double)WhistleWav.WhistleSampleRate)}s; Whistle transcribes at most {WhistleSpeechProvider.WhistleMaxClipSeconds}s per pass \u2014 chunk the audio");
      }
      return inner.Transcribe(pcm, options);
    }

    public WhistleStreamResult StreamProcess(float[] pcm, WhistleEngineCallOptions? options = null) =>
      inner.StreamProcess(pcm, options);

    public WhistleStreamResult StreamStop() => inner.StreamStop();
  }
}

public sealed record WhistleSpeechOptions(
  string? EngineUrl = null,
  string? WeightsUrl = null,
  string? EnginePath = null,
  string? WasmPath = null,
  string? WeightsPath = null,
  string? DefaultLanguage = null,
  string[]? DefaultKeywords = null,
  string? DefaultKeywordsText = null,
  int? DownloadTimeoutMs = null);

public sealed class WhistleSpeechProvider(
  WhistleEngineLoader loader,
  WhistleSpeechOptions? options = null,
  Func<string, string?>? env = null,
  SemaphoreSlim? streamGate = null) : IStreamingSpeech
{
  public static readonly string[] Languages = ["en", "de", "fr", "es", "it", "nl", "pl"];
  public const string DefaultEngineUrl = "https://huggingface.co/Cactus-Compute/needle3/resolve/main/wasm/needle.js";
  public const string DefaultWeightsUrl = "https://huggingface.co/Cactus-Compute/whistle/resolve/main/whistle.cact";
  public const int WhistleSampleRate = WhistleWav.WhistleSampleRate;
  public const int WhistleMaxClipSeconds = 30;
  public const int DefaultDownloadTimeoutMs = 120_000;

  private static readonly SemaphoreSlim GlobalStreamGate = new(1, 1);

  private readonly WhistleSpeechOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;
  private readonly SemaphoreSlim gate = streamGate ?? GlobalStreamGate;

  public string Name => "whistle";
  public bool StreamingAppendOnly => true;

  public static string? ResolveLanguage(string? language)
  {
    if (string.IsNullOrEmpty(language)) return null;
    var primary = language.Split('-')[0].ToLowerInvariant();
    if (!Languages.Contains(primary, StringComparer.Ordinal))
    {
      throw new ArgumentException(
        $"Whistle transcribes {string.Join(", ", Languages)} \u2014 not '{language}' (use @molecule/api-ai-speech-openai for other languages)");
    }
    return primary;
  }

  public static string ResolveWasmUrl(string jsUrl)
  {
    var baseUri = Uri.TryCreate(jsUrl, UriKind.Absolute, out var abs)
      ? abs
      : new Uri(new Uri("file:///whistle-shim/"), jsUrl);
    return new Uri(baseUri, "needle.wasm").AbsoluteUri;
  }

  private string? ResolveDefaultKeywords() =>
    config.DefaultKeywords is not null
      ? WhistleEngineLoader.NormalizeKeywords(config.DefaultKeywords)
      : WhistleEngineLoader.NormalizeKeywords(config.DefaultKeywordsText);

  private Task<IWhistleEngine> LoadEngineAsync(CancellationToken cancel)
  {
    var enginePath = config.EnginePath ?? getEnv("NEEDLE_ENGINE_PATH");
    var wasmPath = config.WasmPath ?? getEnv("NEEDLE_WASM_PATH");
    if ((enginePath is not null) != (wasmPath is not null))
    {
      throw new InvalidOperationException("enginePath and wasmPath must be set together (local needle.js and needle.wasm)");
    }
    var jsUrl = config.EngineUrl ?? getEnv("WHISTLE_ENGINE_URL") ?? DefaultEngineUrl;
    var weightsUrl = config.WeightsUrl ?? getEnv("WHISTLE_WEIGHTS_URL") ?? DefaultWeightsUrl;
    var weightsPath = config.WeightsPath ?? getEnv("NEEDLE_WHISTLE_WEIGHTS");
    var source = new WhistleEngineSource(
      jsUrl,
      ResolveWasmUrl(jsUrl),
      weightsUrl,
      enginePath,
      wasmPath,
      weightsPath);
    return loader.LoadAsync(source, null, config.DownloadTimeoutMs ?? DefaultDownloadTimeoutMs, cancel);
  }

  public async Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default)
  {
    var decoded = WhistleWav.DecodeWavToMono16k(audio);
    var language = ResolveLanguage(options?["language"]?.ToString() ?? config.DefaultLanguage);
    var keywords = options?["prompt"] is { } promptNode
      ? WhistleEngineLoader.NormalizeKeywords(promptNode.ToString())
      : ResolveDefaultKeywords();
    var granularity = options?["timestampGranularity"]?.ToString();
    var wantWords = granularity is "word" or "both";
    var engine = await LoadEngineAsync(cancel).ConfigureAwait(false);

    const int windowSamples = WhistleMaxClipSeconds * WhistleSampleRate;
    var segments = new JsonArray();
    var words = new JsonArray();
    var text = new StringBuilder();
    string? detected = null;
    int segmentId = 0;

    for (int start = 0; start < decoded.Samples.Length; start += windowSamples)
    {
      int len = Math.Min(windowSamples, decoded.Samples.Length - start);
      var window = new float[len];
      Array.Copy(decoded.Samples, start, window, 0, len);
      var pass = engine.Transcribe(window, new WhistleEngineCallOptions(language, keywords, wantWords));
      if (detected is null && !string.IsNullOrEmpty(pass.Language)) detected = pass.Language;
      var chunkText = pass.Text.Trim();
      if (chunkText.Length == 0) continue;
      double offset = start / (double)WhistleSampleRate;
      double end = offset + len / (double)WhistleSampleRate;
      if (text.Length > 0) text.Append(' ');
      text.Append(chunkText);
      segments.Add(new JsonObject
      {
        ["id"] = segmentId++,
        ["start"] = offset,
        ["end"] = end,
        ["text"] = chunkText,
      });
      if (pass.Words is not null)
      {
        foreach (var w in pass.Words)
        {
          words.Add(new JsonObject
          {
            ["word"] = w.Word,
            ["start"] = w.Start + offset,
            ["end"] = w.End + offset,
          });
        }
      }
    }

    var result = new JsonObject
    {
      ["text"] = text.ToString(),
      ["duration"] = decoded.Duration,
    };
    if (detected is not null) result["language"] = detected;
    if (segments.Count > 0) result["segments"] = segments;
    if (words.Count > 0) result["words"] = words;
    return result;
  }

  public async IAsyncEnumerable<SpeechStreamEvent> TranscribeStream(
    IAsyncEnumerable<byte[]> audio,
    SpeechStreamParams? options = null,
    [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var sourceRate = options?.SampleRate ?? WhistleSampleRate;
    if (!double.IsFinite(sourceRate) || sourceRate <= 0)
    {
      throw new ArgumentException(
        $"Whistle streaming needs a finite, positive sampleRate (got {SpeechNumberHelpers.FormatJsNumber(sourceRate)}).");
    }
    var engine = await LoadEngineAsync(cancel).ConfigureAwait(false);
    var language = ResolveLanguage(options?.Language ?? config.DefaultLanguage);
    var keywords = options?.Prompt is not null
      ? WhistleEngineLoader.NormalizeKeywords(options.Prompt)
      : ResolveDefaultKeywords();
    var resampler = new WhistleFloatBlockResampler(sourceRate, WhistleSampleRate, WhistleSampleRate);

    byte? heldByte = null;
    var committed = "";
    string? lastPending = null;
    var stopped = false;
    var streamEnded = false;
    var holdsSession = false;
    var sessionStarted = false;

    using var abortReg = cancel.Register(() => stopped = true);

    static float[] Pcm16ToFloat(ReadOnlySpan<byte> bytes)
    {
      int count = bytes.Length / 2;
      var output = new float[count];
      for (int i = 0; i < count; i++)
      {
        output[i] = BinaryPrimitives.ReadInt16LittleEndian(bytes.Slice(i * 2, 2)) / 32768f;
      }
      return output;
    }

    try
    {
      await foreach (var chunk in audio.ConfigureAwait(false))
      {
        if (stopped || cancel.IsCancellationRequested) break;
        ReadOnlySpan<byte> bytes = chunk;
        byte[]? joined = null;
        if (heldByte.HasValue)
        {
          joined = new byte[chunk.Length + 1];
          joined[0] = heldByte.Value;
          Array.Copy(chunk, 0, joined, 1, chunk.Length);
          heldByte = null;
          bytes = joined;
        }
        if (bytes.Length % 2 == 1)
        {
          heldByte = bytes[^1];
          bytes = bytes[..^1];
        }
        foreach (var block in resampler.Push(Pcm16ToFloat(bytes)))
        {
          if (stopped || cancel.IsCancellationRequested) break;
          if (!holdsSession)
          {
            await gate.WaitAsync().ConfigureAwait(false);
            holdsSession = true;
          }
          if (stopped || cancel.IsCancellationRequested) break;
          sessionStarted = true;
          var pass = engine.StreamProcess(block, new WhistleEngineCallOptions(language, keywords));
          var text = pass.Text.Trim();
          if (text.Length > 0)
          {
            committed += committed.Length == 0 ? text : $" {text}";
            yield return new SpeechStreamEvent("delta", Text: text);
          }
          var pending = pass.Pending.Trim();
          if (pending.Length > 0 && pending != lastPending)
          {
            lastPending = pending;
            yield return new SpeechStreamEvent("partial", Text: pending);
          }
          else if (pending.Length == 0 && lastPending is not null)
          {
            lastPending = null;
          }
        }
      }

      if (stopped || cancel.IsCancellationRequested) yield break;

      var tailBlock = resampler.Flush();
      if (tailBlock is { Length: > 0 })
      {
        if (!holdsSession)
        {
          await gate.WaitAsync().ConfigureAwait(false);
          holdsSession = true;
        }
        if (stopped || cancel.IsCancellationRequested) yield break;
        sessionStarted = true;
        var pass = engine.StreamProcess(tailBlock, new WhistleEngineCallOptions(language, keywords));
        var text = pass.Text.Trim();
        if (text.Length > 0)
        {
          committed += committed.Length == 0 ? text : $" {text}";
          yield return new SpeechStreamEvent("delta", Text: text);
        }
      }

      if (sessionStarted)
      {
        var stop = engine.StreamStop();
        streamEnded = true;
        var tail = stop.Text.Trim();
        if (tail.Length > 0)
        {
          committed += committed.Length == 0 ? tail : $" {tail}";
          yield return new SpeechStreamEvent("delta", Text: tail);
        }
      }

      if (committed.Length > 0)
      {
        yield return new SpeechStreamEvent("final", Text: committed);
      }
    }
    finally
    {
      if (holdsSession)
      {
        if (sessionStarted && !streamEnded)
        {
          try { engine.StreamStop(); }
          catch (Exception) { }
        }
        gate.Release();
      }
    }
  }
}
