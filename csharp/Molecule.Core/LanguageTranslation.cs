using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public interface ILanguageTranslation
{
  Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default);
  Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default);
  Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default);
}
public sealed record MaskedText(string Masked, string[] Originals);
public sealed class LanguageTranslation(ChatProviders chat, IChatProvider? direct = null, string? model = null, double? temperature = null, int batchSize = 40, string? instructions = null) : ILanguageTranslation
{
  long characters;
  static readonly JsonArray Languages = Load();
  static JsonArray Load()
  {
    using var file = typeof(LanguageTranslation).Assembly.GetManifestResourceStream("Molecule.model_translation_languages.json")!;
    return JsonNode.Parse(file)!.AsArray();
  }
  internal static JsonArray LanguagesCopy() => Languages.DeepClone().AsArray();
  public Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default) => Task.FromResult(GetSupportedLanguages());
  public Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default) => Task.FromResult(GetUsage());
  public JsonArray GetSupportedLanguages() => LanguagesCopy();
  public (long CharacterCount, double CharacterLimit) GetUsage() => (Interlocked.Read(ref characters), double.PositiveInfinity);
  public static string LanguageName(string code)
  {
    var match = Languages.FirstOrDefault(x => string.Equals(x!["language"]!.ToString(), code, StringComparison.OrdinalIgnoreCase));
    if (match != null) return match["name"]!.ToString();
    if (code.Contains('_') || code == "") return code;
    try { return CultureInfo.GetCultureInfo(code).EnglishName; }
    catch (CultureNotFoundException) { return code; }
  }
  public static MaskedText MaskText(string text, string[] protect)
  {
    var patterns = protect.Where(s => s.Length > 0).Distinct().OrderByDescending(s => s.Length).Select(Regex.Escape).ToArray();
    if (patterns.Length == 0) return new(text, []);
    List<string> originals = [];
    var masked = Regex.Replace(text, string.Join("|", patterns), m =>
    {
      originals.Add(m.Value);
      return $"⟦{originals.Count - 1}⟧";
    });
    return new(masked, originals.ToArray());
  }
  static readonly Regex Token = new("⟦([0-9]+)⟧");
  public static bool TokensIntact(string translated, string[] originals) => Token.Matches(translated).Select(m => int.TryParse(m.Groups[1].Value, out var i) ? i : -1).Order().SequenceEqual(Enumerable.Range(0, originals.Length));
  public static string UnmaskText(string translated, string[] originals) => Token.Replace(translated, m => int.TryParse(m.Groups[1].Value, out var i) && i < originals.Length ? originals[i] : m.Value);
  public static string[]? ParseTranslations(string answer, int expected)
  {
    int start = answer.IndexOf('{'), end = answer.LastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try
    {
      var body = JsonNode.Parse(answer[start..(end + 1)]) as JsonObject;
      if (body?["translations"] is not JsonArray list || list.Count != expected || list.Any(x => x?.GetValueKind() != JsonValueKind.String)) return null;
      return list.Select(x => x!.ToString()).ToArray();
    }
    catch (JsonException) { return null; }
  }
  public static string SystemPrompt(string target, string? source = null, string? context = null, string? extra = null)
  {
    var from = string.IsNullOrEmpty(source) ? "the source language (detect it)" : LanguageName(source);
    List<string> lines = [
      $"You are a professional software localizer. Translate every string from {from} into {LanguageName(target)} (language code \"{target}\").",
      "The input is a JSON object {\"strings\": [...]}. Answer with ONLY a JSON object {\"translations\": [...]} holding exactly one translation per input string, in the same order — no commentary, no code fences.",
      "Rules:",
      "- Tokens like ⟦0⟧ are placeholders for values filled in later. Copy each one exactly, once. You may move a token to where the grammar of the target language needs it. Never translate, renumber, drop or add a token.",
      "- Keep literal escape sequences such as \\n exactly as written, and keep any leading or trailing spaces.",
      "- These are short user-interface texts: buttons, labels, messages. Use the wording a native app in that language would use, and match the tone and length of the source.",
      "- Keep product names, brand names, code, file names and URLs unchanged.",
      "- If a string is already in the target language, or cannot be translated (a number, a symbol), return it unchanged."];
    if (!string.IsNullOrEmpty(context)) lines.Add("Context about these texts: " + context);
    if (!string.IsNullOrEmpty(extra)) lines.Add(extra);
    return string.Join("\n", lines);
  }
  public async Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default)
  {
    string[] texts = input["text"] is JsonArray array ? array.Deserialize<string[]>()! : [input["text"]!.ToString()];
    var source = input["sourceLang"]?.ToString();
    string[] protect = input["protect"]?.Deserialize<string[]>() ?? [];
    var masked = texts.Select(t => MaskText(t, protect)).ToArray();
    string?[] output = new string?[texts.Length];
    var prompt = SystemPrompt(input["targetLang"]!.ToString(), source, input["context"]?.ToString(), instructions);
    async Task<string[]?> Ask(int[] indices)
    {
      var ai = direct ?? chat.RequireProvider();
      var strings = indices.Select(i => masked[i].Masked).ToArray();
      var content = JsonSerializer.Serialize(new { strings }, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
      var options = new JsonObject { ["system"] = prompt, ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = content }), ["maxTokens"] = Math.Max(1024, strings.Sum(t => t.Length) * 4) };
      if (model != null) options["model"] = model;
      if (temperature != null) options["temperature"] = temperature;
      var answer = new StringBuilder();
      await foreach (var evt in ai.ChatAsync(options, cancel).WithCancellation(cancel))
      {
        if (evt["type"]?.ToString() == "text") answer.Append(evt["content"]?.ToString());
        if (evt["type"]?.ToString() == "error") throw new GenerationException("Translation model error: " + evt["message"], evt["errorKey"]?.ToString());
      }
      return ParseTranslations(answer.ToString(), indices.Length);
    }
    async Task Process(int[] indices)
    {
      if (indices.Length == 0) return;
      var result = await Ask(indices);
      List<int> failed = [];
      for (int k = 0; k < indices.Length; k++)
      {
        int i = indices[k];
        var translated = result?[k];
        if (translated != null) output[i] = UnmaskText(translated, masked[i].Originals);
        if (translated == null || !TokensIntact(translated, masked[i].Originals)) failed.Add(i);
      }
      if (failed.Count == 0) return;
      if (indices.Length == 1)
      {
        int i = indices[0];
        var retry = await Ask(indices);
        if (retry != null) output[i] = UnmaskText(retry[0], masked[i].Originals);
        output[i] ??= masked[i].Masked;
        return;
      }
      int half = (failed.Count + 1) / 2;
      await Process(failed.Take(half).ToArray());
      await Process(failed.Skip(half).ToArray());
    }
    foreach (var indices in Enumerable.Range(0, texts.Length).Chunk(Math.Max(1, batchSize))) await Process(indices);
    Interlocked.Add(ref characters, texts.Sum(s => (long)s.Length));
    return new JsonObject { ["translations"] = JsonSerializer.SerializeToNode(output.Select(text => new { text, detectedSourceLang = source ?? "" })) };
  }
}
