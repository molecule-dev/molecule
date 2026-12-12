using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record MediaModelOptions(string? Language = null, string? Instructions = null, string? Model = null, double? Temperature = null, int? MaxOutputTokens = null);
public sealed class LanguageMedia(ChatProviders chat, MediaModelOptions? config = null, IChatProvider? direct = null) : IOcr, ISpeech
{
  public string Name => "llm";
  public static string AudioMediaType(string? filename) => filename?.Split('.').Last().ToLowerInvariant() switch
  {
    "mp3" or "mpga" or "mpeg" => "audio/mpeg",
    "m4a" or "mp4" => "audio/mp4",
    "aac" => "audio/aac",
    "ogg" or "oga" or "opus" => "audio/ogg",
    "webm" => "audio/webm",
    "flac" => "audio/flac",
    _ => "audio/wav"
  };
  public static JsonObject? ParseSpeakerLines(string transcript)
  {
    var segments = new JsonArray();
    bool identified = false;
    foreach (var raw in transcript.Split('\n'))
    {
      var line = raw.Trim();
      if (line == "") continue;
      var match = Regex.Match(line, @"^\**\s*speaker[_\s-]?([0-9]+)\s*\**\s*:\s*(.*)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
      if (!match.Success && segments.Count > 0)
      {
        segments[^1]!["text"] = segments[^1]!["text"]!.ToString() + " " + line;
        continue;
      }
      var segment = new JsonObject { ["id"] = segments.Count, ["start"] = 0, ["end"] = 0, ["text"] = match.Success ? match.Groups[2].Value.Trim() : line };
      if (match.Success)
      {
        identified = true;
        segment["speaker"] = "speaker_" + double.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture);
      }
      segments.Add(segment);
    }
    return identified ? new JsonObject { ["segments"] = segments, ["text"] = string.Join("\n", segments.Select(s => s!["text"]!.ToString())) } : null;
  }
  public static string ImageSystemPrompt(string? instructions = null)
  {
    const string system = """
      You are an OCR engine. Transcribe EXACTLY the text visible in the image.
      - Output only recognized text: no commentary, no markdown fences, no preamble.
      - Preserve reading order (top to bottom, left to right) and original line breaks.
      - Transcribe text in its original language and script; do not translate.
      - Illegible text becomes a single "?" per unreadable word — never guess a plausible reading.
      - If the image contains no text, return an empty response.
      """;
    return string.IsNullOrEmpty(instructions) ? system : system + "\n- " + instructions;
  }
  public static string AudioSystemPrompt(bool diarize = false, int? maxSpeakers = null, string? instructions = null)
  {
    string system = """
      You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.
      - Output only the transcript: no commentary, no markdown fences, no preamble.
      - Transcribe in the language spoken; do not translate, summarize or correct the speaker.
      - Inaudible words become a single "?" each — never guess a plausible word.
      - If the audio contains no speech, return an empty response.
      """;
    if (diarize)
    {
      system += "\n- Label who is speaking: start every line with \"speaker_<n>: \" where speakers are numbered 0, 1, 2, … in the order they first speak, and start a new line whenever the speaker changes.";
      if (maxSpeakers is not (null or 0)) system += $"\n- There are at most {maxSpeakers} speakers.";
    }
    return string.IsNullOrEmpty(instructions) ? system : system + "\n- " + instructions;
  }
  public static string ImageUserPrompt(string? language = null) => "Transcribe all text in this image." + (string.IsNullOrEmpty(language) ? "" : $" The text is expected to be in \"{language}\" — transcribe it in that language.");
  public static string AudioUserPrompt(string? language = null, string? context = null) => "Transcribe this audio." + (string.IsNullOrEmpty(language) ? "" : $" The speech is expected to be in \"{language}\".") + (string.IsNullOrEmpty(context) ? "" : $" Context and spellings to expect: {context}");
  async Task<string> Ask(bool image, byte[] data, string mediaType, string system, string text, string? model, double? temperature, CancellationToken cancel)
  {
    var ai = direct ?? chat.RequireProvider();
    object[] content = [new { type = image ? "image" : "audio", mediaType, data = Convert.ToBase64String(data) }, new { type = "text", text }];
    var options = new JsonObject { ["system"] = system, ["messages"] = JsonSerializer.SerializeToNode(new[] { new { role = "user", content } }), ["maxTokens"] = config?.MaxOutputTokens ?? Math.Clamp((int)Math.Ceiling(data.Length / (image ? 2d : 64d)), 1024, 32000) };
    if (!string.IsNullOrEmpty(model)) options["model"] = model;
    if (temperature.HasValue) options["temperature"] = temperature;
    var buffer = new StringBuilder();
    await foreach (var evt in ai.ChatAsync(options, cancel).WithCancellation(cancel))
    {
      if (evt["type"]?.ToString() == "text") buffer.Append(evt["content"]?.ToString());
      if (evt["type"]?.ToString() == "error") throw new GenerationException(image ? "The OCR model returned an error" : "Transcription model error: " + evt["message"], evt["errorKey"]?.ToString());
    }
    var answer = buffer.ToString().Trim();
    var fenced = Regex.Match(answer, @"^```[a-zA-Z]*\n([\s\S]*?)\n```\z");
    return fenced.Success ? fenced.Groups[1].Value : answer;
  }
  public async Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null)
  {
    var text = await Ask(true, data, mimeType, ImageSystemPrompt(config?.Instructions), ImageUserPrompt(language ?? config?.Language), config?.Model, config?.Temperature, default);
    return new JsonObject { ["text"] = text, ["pages"] = new JsonArray(new JsonObject { ["pageNumber"] = 1, ["text"] = text }) };
  }
  public async Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default)
  {
    if (options?["responseFormat"]?.ToString() is "srt" or "vtt") throw new GenerationException($"The llm speech provider cannot produce '{options["responseFormat"]}' — a chat model returns no timings");
    var language = options?["language"]?.ToString() ?? config?.Language;
    var diarize = options?["diarize"]?.GetValue<bool>() ?? false;
    var system = AudioSystemPrompt(diarize, options?["maxSpeakers"]?.GetValue<int>(), config?.Instructions);
    var prompt = AudioUserPrompt(language, options?["prompt"]?.ToString());
    var transcript = await Ask(false, audio, AudioMediaType(options?["filename"]?.ToString()), system, prompt, options?["model"]?.ToString() ?? config?.Model, options?["temperature"]?.GetValue<double>(), cancel);
    var result = (diarize ? ParseSpeakerLines(transcript) : null) ?? new JsonObject { ["text"] = transcript };
    if (!string.IsNullOrEmpty(language)) result["language"] = language;
    return result;
  }
}
