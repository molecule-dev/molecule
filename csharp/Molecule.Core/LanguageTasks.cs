using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public interface ILanguageClassifier
{
  Task<JsonObject> Classify(JsonObject input, CancellationToken cancel = default);
}
public interface ILanguageRetrieval
{
  Task<IndexResult> Ingest(string collection, SemanticDocument[] documents, string? model = null);
  Task<JsonObject> Query(JsonObject input, CancellationToken cancel = default);
  Task Remove(string collection, string[] ids);
}
public sealed class GenerationException(string message, string? errorKey = null) : Exception(message)
{
  public string? ErrorKey => errorKey;
}
public sealed partial class LanguageTasks(ChatProviders chat, SemanticSearch search, string? aiProvider = null, string? defaultModel = null, double? temperature = null, IChatProvider? direct = null) : ILanguageClassifier, ILanguageRetrieval, IDecisions, ISummarizer
{
  public string Name => "llm";
  static readonly JsonSerializerOptions Relaxed = new(JsonSerializerOptions.Web) { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  static readonly JsonSerializerOptions OmitNull = new(JsonSerializerOptions.Web) { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
  public static string? ExtractJsonObject(string raw)
  {
    var s = raw.Trim();
    var match = Regex.Match(s, @"```(?:json)?\s*([\s\S]*?)```", RegexOptions.IgnoreCase, TimeSpan.FromSeconds(1));
    if (match.Groups[1].Length > 0) s = match.Groups[1].Value.Trim();
    int start = s.IndexOf('{');
    if (start < 0) return null;
    int depth = 0;
    bool quoted = false, escaped = false;
    for (int i = start; i < s.Length; i++)
    {
      char c = s[i];
      if (escaped) { escaped = false; continue; }
      if (quoted)
      {
        if (c == '\\') escaped = true;
        else if (c == '"') quoted = false;
        continue;
      }
      if (c == '"') quoted = true;
      else if (c == '{') depth++;
      else if (c == '}' && --depth == 0) return s[start..(i + 1)];
    }
    return null;
  }
  static JsonObject? Parse(string text)
  {
    try { return ExtractJsonObject(text) is string json ? JsonNode.Parse(json) as JsonObject : null; }
    catch (JsonException) { return null; }
  }
  static double Probability(JsonNode? value)
  {
    var number = ValidationMiddleware.Number(value);
    return double.IsFinite(number) ? Math.Clamp(number, 0, 1) : 0;
  }
  IChatProvider Select(string? name, string operation) => string.IsNullOrEmpty(name) ? chat.RequireProvider() : chat.GetProviderByName(name) ?? throw new GenerationException($"AI provider \"{name}\" is not bonded. Bond it before {operation}.");
  static async Task<(string Text, JsonNode? Usage)> Complete(IChatProvider ai, string operation, string system, JsonNode content, string? model, double? temperature, CancellationToken cancel)
  {
    var options = new JsonObject { ["system"] = system, ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = content }), ["stream"] = false };
    if (model != null) options["model"] = model;
    if (temperature != null) options["temperature"] = temperature;
    var text = new StringBuilder();
    JsonNode? usage = null;
    await foreach (var evt in ai.ChatAsync(options, cancel).WithCancellation(cancel))
    {
      switch (evt["type"]?.ToString())
      {
        case "text": text.Append(evt["content"]?.ToString()); break;
        case "usage" when operation == "rag":
        case "done": usage = evt["usage"]?.DeepClone(); break;
        case "error":
          throw operation switch
          {
            "rag" => new GenerationException("AI generation failed while producing a grounded answer", evt["errorKey"]?.ToString()),
            "classify" => new GenerationException("The AI provider returned an error"),
            _ => new GenerationException(evt["message"]?.ToString() ?? "")
          };
      }
    }
    return (text.ToString(), usage);
  }
  public Task<IndexResult> Ingest(string collection, SemanticDocument[] documents, string? model = null) => search.IndexDocuments(collection, documents, model);
  public Task Remove(string collection, string[] ids) => search.RemoveDocuments(collection, ids);
  public async Task<JsonObject> Query(JsonObject input, CancellationToken cancel = default)
  {
    var query = input["query"]!.ToString();
    var hits = await search.Search(input["collection"]!.ToString(), query, input["topK"]?.GetValue<int>() ?? 5, input["filter"]?.Deserialize<VectorFilter[]>(JsonSerializerOptions.Web), input["minScore"]?.GetValue<double>());
    var ai = Select(input["provider"]?.ToString(), "querying");
    var context = hits.Length == 0 ? "(no relevant documents were found)" : string.Join("\n\n", hits.Select((hit, i) => $"[{i + 1}] {hit.Content ?? ""}"));
    string system = "Answer the question using ONLY the provided context. Cite sources as [n]. If the context is insufficient, say so.";
    if (hits.Length == 0) system += "\n\nThe context is empty — no relevant documents were retrieved. Tell the user you do not have information on that rather than guessing.";
    if (input["system"]?.ToString() is { Length: > 0 } extra) system += "\n\n" + extra;
    var (answer, usage) = await Complete(ai, "rag", system, $"Context:\n{context}\n\nQuestion: {query}", input["model"]?.ToString(), null, cancel);
    var result = new JsonObject { ["answer"] = answer, ["sources"] = JsonSerializer.SerializeToNode(hits, OmitNull) };
    if (usage != null) result["usage"] = usage;
    return result;
  }
  public async Task<JsonObject> Classify(JsonObject input, CancellationToken cancel = default)
  {
    if (input["labels"] is not JsonArray { Count: > 0 } labels) throw new GenerationException("classify() requires a non-empty `labels` array of candidate labels.");
    var ai = Select(input["provider"]?.ToString(), "classifying");
    string system = "You are a strict text classifier.\nClassify the text against ONLY the provided candidate labels — never invent new labels.\n";
    system += input["multiLabel"]?.GetValue<bool>() == true ? "Multiple labels may apply; score each label independently." : "Exactly one label best applies; give the single best label the highest score.";
    if (input["instructions"]?.ToString() is { Length: > 0 } instructions) system += "\nAdditional guidance: " + instructions;
    system += "\nRespond with ONLY a JSON object of the form {\"scores\": {\"<label>\": <number between 0 and 1>, ...}} that includes EVERY candidate label. No preamble, no explanation, no code fences.";
    string user = $"Candidate labels: {labels.ToJsonString(Relaxed)}\n\nText to classify:\n{input["text"]}";
    var (text, usage) = await Complete(ai, "classify", system, user, input["model"]?.ToString(), 0, cancel);
    if (Parse(text)?["scores"] is not JsonObject record) throw new GenerationException("AI classification could not parse a JSON scores object from the model output: [redacted]");
    var scores = labels.Select(l => l!.ToString()).Select(label => new { label, score = Probability(record[label]) }).OrderByDescending(x => x.score).ToArray();
    var result = new JsonObject { ["labels"] = JsonSerializer.SerializeToNode(scores), ["top"] = scores[0].label };
    if (usage != null) result["usage"] = usage;
    return result;
  }
}
