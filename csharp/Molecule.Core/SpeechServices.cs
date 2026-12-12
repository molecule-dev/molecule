using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record SpeechServiceOptions(string ApiKey, string? BaseUrl = null, string DefaultTTSModel = "tts-1", string DefaultSTTModel = "whisper-1", string DefaultVoice = "alloy", string DefaultResponseFormat = "mp3", double DefaultSpeed = 1, string DefaultVoiceId = "JBFqnCBsd6RMkjVDRZzb", string DefaultModel = "eleven_multilingual_v2", string DefaultOutputFormat = "mp3_44100_128", double DefaultStability = 0.5, double DefaultSimilarityBoost = 0.75);

public abstract class SpeechService(HttpClient client, SpeechServiceOptions config, bool eleven, Func<int, CancellationToken, Task>? delay) : ISpeech
{
  protected SpeechServiceOptions Options => config;
  protected static JsonContent Json(JsonObject value)
  {
    var body = JsonContent.Create(value); body.Headers.ContentType = new("application/json"); return body;
  }
  protected async Task<HttpResponseMessage> Send(string path, Func<HttpContent>? content, CancellationToken cancel)
  {
    var origin = config.BaseUrl ?? (eleven ? "https://api.elevenlabs.io" : "https://api.openai.com");
    for (int attempt = 0; ; attempt++)
    {
      using var req = new HttpRequestMessage(content == null ? HttpMethod.Get : HttpMethod.Post, origin + path) { Content = content?.Invoke() };
      if (eleven) req.Headers.Add("xi-api-key", config.ApiKey);
      else req.Headers.Authorization = new("Bearer", config.ApiKey);
      var response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cancel);
      if (response.IsSuccessStatusCode) return response;
      using (response)
      {
        int status = (int)response.StatusCode;
        if (attempt < 3 && (status is 429 or 503 || !eleven && status == 529))
        {
          int ms = 1000 << attempt;
          if (response.Headers.TryGetValues("retry-after", out var values) && values.FirstOrDefault() is { Length: > 0 } seconds)
          {
            var prefix = System.Text.RegularExpressions.Regex.Match(seconds, @"^\s*[+-]?[0-9]+").Value;
            ms = int.TryParse(prefix, out int n) ? Math.Clamp(n, 0, 60) * 1000 : 0;
          }
          await (delay ?? Task.Delay)(ms, cancel);
          continue;
        }
        var text = await response.Content.ReadAsStringAsync(cancel);
        var detail = "HTTP " + status;
        try
        {
          if (((JsonNode.Parse(text) as JsonObject)?[eleven ? "detail" : "error"] as JsonObject)?["message"]?.ToString() is { Length: > 0 } msg) detail = msg;
        }
        catch (JsonException) { if (text.Length is > 0 and < 200) detail = text; }
        throw new InvalidOperationException((eleven ? "ElevenLabs" : "OpenAI Speech") + " API error: " + detail);
      }
    }
  }
  public abstract Task<(byte[] Audio, string ContentType)> Synthesize(JsonObject input, CancellationToken cancel = default);
  protected static JsonObject Pick(JsonNode input, params string[] fields)
  {
    var output = new JsonObject();
    foreach (var key in fields) if (input.AsObject().ContainsKey(key)) output[key] = input[key]?.DeepClone();
    return output;
  }
}
public sealed class OpenAiSpeech(HttpClient client, SpeechServiceOptions options, Func<int, CancellationToken, Task>? delay = null) : SpeechService(client, options, false, delay), ISpeech
{
  public override async Task<(byte[] Audio, string ContentType)> Synthesize(JsonObject input, CancellationToken cancel = default)
  {
    var format = input["responseFormat"]?.ToString() ?? Options.DefaultResponseFormat;
    var body = Pick(input, "input", "instructions");
    body["model"] = input["model"]?.ToString() ?? Options.DefaultTTSModel;
    body["voice"] = input["voice"]?.ToString() ?? Options.DefaultVoice;
    body["response_format"] = format;
    body["speed"] = input["speed"]?.DeepClone() ?? Options.DefaultSpeed;
    using var response = await Send("/v1/audio/speech", () => Json(body), cancel);
    var type = format switch { "mp3" => "audio/mpeg", "opus" or "aac" or "flac" or "wav" or "pcm" => "audio/" + format, _ => response.Content.Headers.ContentType?.ToString() ?? "application/octet-stream" };
    return (await response.Content.ReadAsByteArrayAsync(cancel), type);
  }
  public Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default) => Recognize(audio, options ?? new(), false, cancel);
  public Task<JsonObject> Translate(byte[] audio, JsonObject? options = null, CancellationToken cancel = default) => Recognize(audio, options ?? new(), true, cancel);
  async Task<JsonObject> Recognize(byte[] audio, JsonObject input, bool translate, CancellationToken cancel)
  {
    var format = input["responseFormat"]?.ToString() ?? "verbose_json";
    HttpContent Content()
    {
      var form = new MultipartFormDataContent();
      void Add(string name, string value) { var part = new StringContent(value); part.Headers.ContentType = null; form.Add(part, name); }
      var binary = new ByteArrayContent(audio); binary.Headers.ContentType = new("application/octet-stream");
      form.Add(binary, "file", input["filename"]?.ToString() ?? "audio.wav");
      Add("model", input["model"]?.ToString() ?? Options.DefaultSTTModel);
      Add("response_format", format);
      if (!translate && input["language"] is { } language) Add("language", language.ToString());
      foreach (var key in new[] { "prompt", "temperature" }) if (input[key] is { } value) Add(key, value.ToString());
      if (!translate)
      {
        string? units = input["timestampGranularity"]?.ToString();
        if (units is "word" or "both") Add("timestamp_granularities[]", "word");
        if (units is "segment" or "both") Add("timestamp_granularities[]", "segment");
      }
      return form;
    }
    using var response = await Send(translate ? "/v1/audio/translations" : "/v1/audio/transcriptions", Content, cancel);
    if (format is "text" or "srt" or "vtt") return new JsonObject { ["text"] = await response.Content.ReadAsStringAsync(cancel) };
    var data = (await response.Content.ReadFromJsonAsync<JsonObject>(cancel))!;
    var result = Pick(data, "text", "language", "duration");
    if (data["segments"] is JsonArray segments) result["segments"] = new JsonArray(segments.Select(s => Pick(s!, "id", "start", "end", "text")).ToArray());
    if (!translate && data["words"] is JsonArray words) result["words"] = new JsonArray(words.Select(w => Pick(w!, "word", "start", "end")).ToArray());
    return result;
  }
}

public sealed class ElevenLabsSpeech(HttpClient client, SpeechServiceOptions options, Func<int, CancellationToken, Task>? delay = null) : SpeechService(client, options, true, delay)
{
  string Format(JsonObject input) => input["outputFormat"]?.ToString() ?? Options.DefaultOutputFormat;
  Task<HttpResponseMessage> Synthesis(JsonObject input, bool stream, CancellationToken cancel)
  {
    string voice = (input["voiceId"] ?? input["voice"])?.ToString() is { Length: > 0 } v ? v : Options.DefaultVoiceId;
    var settings = Pick(input, "style", "speed");
    settings["stability"] = input["stability"]?.DeepClone() ?? Options.DefaultStability;
    settings["similarity_boost"] = input["similarityBoost"]?.DeepClone() ?? Options.DefaultSimilarityBoost;
    if (input.ContainsKey("useSpeakerBoost")) settings["use_speaker_boost"] = input["useSpeakerBoost"]?.DeepClone();
    var body = new JsonObject { ["text"] = (input["text"] ?? input["input"])?.DeepClone(), ["model_id"] = input["model"]?.ToString() ?? Options.DefaultModel, ["voice_settings"] = settings };
    if (input["languageCode"]?.ToString() is { Length: > 0 } lang) body["language_code"] = lang;
    var path = "/v1/text-to-speech/" + Uri.EscapeDataString(voice) + (stream ? "/stream" : "") + "?output_format=" + Uri.EscapeDataString(Format(input));
    return Send(path, () => Json(body), cancel);
  }
  public override async Task<(byte[] Audio, string ContentType)> Synthesize(JsonObject input, CancellationToken cancel = default)
  {
    using var response = await Synthesis(input, false, cancel);
    var type = Format(input) switch { "pcm_16000" or "pcm_22050" or "pcm_24000" or "pcm_44100" => "audio/pcm", "ulaw_8000" => "audio/basic", "opus" or "aac" or "flac" => "audio/" + Format(input), _ => "audio/mpeg" };
    return (await response.Content.ReadAsByteArrayAsync(cancel), type);
  }
  public async IAsyncEnumerable<byte[]> SynthesizeStream(JsonObject input, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    using var response = await Synthesis(input, true, cancel);
    if (response.Content.Headers.ContentLength == 0 && response.StatusCode == System.Net.HttpStatusCode.NoContent) throw new InvalidOperationException("ElevenLabs API returned no response body for streaming");
    await using var stream = await response.Content.ReadAsStreamAsync(cancel);
    byte[] buffer = new byte[16384];
    int read;
    while ((read = await stream.ReadAsync(buffer, cancel)) != 0) yield return buffer[..read];
  }
  public async Task<JsonArray> ListVoices(CancellationToken cancel = default)
  {
    using var response = await Send("/v1/voices", null, cancel);
    var result = (await response.Content.ReadFromJsonAsync<JsonObject>(cancel))!;
    JsonArray voices = [];
    foreach (var item in result["voices"]!.AsArray())
    {
      var voice = Pick(item!, "name", "category", "labels");
      if (item!["voice_id"] != null) voice["voiceId"] = item["voice_id"]!.ToString();
      if (item.AsObject().ContainsKey("preview_url")) voice["previewUrl"] = item["preview_url"]?.DeepClone();
      voices.Add(voice);
    }
    return voices;
  }
}
