using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record ExtractionField(string Name, string Type, string Description, bool Required = false);
public sealed record EmailReply(string Body, string? From = null, string? Subject = null);
public sealed record ComposeOptions(string Brief, string Tone = "professional", string Length = "medium", string? Audience = null, EmailReply? InReplyTo = null, string? SenderName = null, string? Model = null);
public sealed partial class AiPipelines(ChatProviders chat, Bonds? registry = null)
{
  private static readonly JsonObject Prompts = Load();
  private static JsonObject Load()
  {
    using var data = typeof(AiPipelines).Assembly.GetManifestResourceStream("Molecule.AiPrompts.json")!;
    return JsonNode.Parse(data)!.AsObject();
  }
  private static string Template(string name) => Prompts[name]!.GetValue<string>();
  private static string Fill(string template, params (string key, string value)[] entries)
  {
    foreach (var (key, value) in entries)
    {
      var marker = "{{" + key + "}}";
      var at = template.IndexOf(marker, StringComparison.Ordinal);
      if (at >= 0) template = template[..at] + value + template[(at + marker.Length)..];
    }
    return template;
  }
  private async Task<string> Ask(string prompt, string? model, double temperature, CancellationToken cancel)
  {
    var request = new JsonObject { ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = prompt }), ["temperature"] = temperature };
    if (model != null) request["model"] = model;
    var result = new StringBuilder();
    await foreach (var item in chat.RequireProvider().ChatAsync(request, cancel).WithCancellation(cancel))
      if (item["type"]?.ToString() == "text") result.Append(item["content"]?.ToString());
    return result.ToString();
  }
  private static JsonNode? Parse(string raw, Func<JsonNode?> fallback)
  {
    var match = Regex.Match(raw, "\x60\x60\x60(?:json)?\\s*([\\s\\S]*?)\x60\x60\x60", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));
    var text = (match.Success ? match.Groups[1].Value : raw).Trim();
    int start = text.IndexOfAny(['{', '[']);
    if (start >= 0)
    {
      int end = text.LastIndexOf(text[start] == '[' ? ']' : '}');
      if (end > start) text = text[start..(end + 1)];
    }
    try { return JsonNode.Parse(text); }
    catch (JsonException) { return fallback(); }
  }
  public async Task<JsonNode?> ExtractFields(string text, ExtractionField[] fields, string? context = null, string? model = null, double temperature = 0, CancellationToken cancel = default)
  {
    var lines = string.Join("\n", fields.Select(f => $"- \"{f.Name}\" ({f.Type}){(f.Required ? " (REQUIRED)" : "")}: {f.Description}"));
    var prefix = string.IsNullOrEmpty(context) ? "" : $"Document context: {context}\n\n";
    var prompt = $$"""
You are extracting structured data from a document.

{{prefix}}Extract the following fields. Return null for fields you cannot find.

Fields to extract:
{{lines}}

Respond with ONLY a JSON object in this shape:
{
  "data": { "<field_name>": <value or null>, ... },
  "confidence": { "<field_name>": 0.0-1.0, ... },
  "reasoning": "..."
}

Document text:
{{text}}
""";
    return Parse(await Ask(prompt, model, temperature, cancel), () => new JsonObject { ["data"] = new JsonObject(), ["reasoning"] = "AI returned malformed JSON" });
  }
  public static string[] MissingRequiredFields(JsonNode result, ExtractionField[] fields) => fields.Where(f => f.Required && result["data"]?[f.Name] == null).Select(f => f.Name).ToArray();
  public async Task<JsonNode?> ComposeEmail(ComposeOptions options, CancellationToken cancel = default)
  {
    var reply = options.InReplyTo;
    var block = reply == null ? "" : $"\nThis is a REPLY to the following message:\nFrom: {reply.From ?? "(unknown)"}\nSubject: {reply.Subject ?? "(no subject)"}\n{reply.Body}\n";
    var prompt = Fill(Template("PROMPT_TEMPLATE"), ("SENDER", options.SenderName ?? "the user"), ("BRIEF", options.Brief), ("AUDIENCE", options.Audience ?? "a general professional audience"), ("TONE_LABEL", options.Tone), ("TONE", Prompts["TONE_GUIDANCE"]![options.Tone]!.ToString()), ("LENGTH_LABEL", options.Length), ("LENGTH", Prompts["LENGTH_GUIDANCE"]![options.Length]!.ToString()), ("REPLY_BLOCK", block));
    var raw = await Ask(prompt, options.Model, 0.4, cancel);
    return Parse(raw, () => new JsonObject { ["subject"] = "(draft failed)", ["body"] = raw, ["reasoning"] = "malformed JSON" });
  }
  public async Task<JsonNode> GenerateQuiz(string source, int questionCount = 5, string[]? types = null, string difficulty = "medium", string? model = null, CancellationToken cancel = default)
  {
    var prompt = Fill(Template("GENERATE_PROMPT"), ("COUNT", questionCount.ToString(System.Globalization.CultureInfo.InvariantCulture)), ("TYPES", string.Join(", ", types ?? ["multiple_choice", "short_answer"])), ("DIFFICULTY", difficulty), ("SOURCE", source));
    return Parse(await Ask(prompt, model, 0.3, cancel), () => null) ?? new JsonObject { ["questions"] = new JsonArray() };
  }
  private static readonly JsonSerializerOptions Pretty = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, NewLine = "\n" };
  public async Task<JsonObject> GradeResponses(JsonObject quiz, JsonArray responses, string? model = null, CancellationToken cancel = default)
  {
    var questions = quiz["questions"]!.AsArray();
    var key = new JsonArray();
    foreach (var q in questions)
    {
      var row = new JsonObject();
      foreach (var field in new[] { "id", "type", "prompt", "answer", "options" })
        if (q!.AsObject().TryGetPropertyValue(field, out var value)) row[field] = value?.DeepClone();
      key.Add(row);
    }
    var prompt = Fill(Template("GRADE_PROMPT"), ("ANSWER_KEY", key.ToJsonString(Pretty)), ("RESPONSES", responses.ToJsonString(Pretty)));
    var parsed = Parse(await Ask(prompt, model, 0.3, cancel), () => null)?.AsArray() ?? new JsonArray();
    var earned = parsed.Sum(r => r?["score"]?.GetValue<double>() ?? 0);
    return new JsonObject { ["responses"] = parsed, ["total"] = questions.Count, ["earned"] = Math.Floor(earned * 100 + 0.5) / 100, ["percentage"] = questions.Count > 0 ? Math.Floor(earned / questions.Count * 100 + 0.5) : 0 };
  }
}
