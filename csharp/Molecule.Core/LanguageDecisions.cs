using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed partial class LanguageTasks
{
  static string Describe(string id, JsonObject q)
  {
    var prefix = "- " + JsonSerializer.Serialize(id, Relaxed);
    string instructions = q["instructions"]!.ToString();
    var criteria = q["criteria"];
    if (q["type"]?.ToString() == "choice")
    {
      var opts = string.Join("\n", criteria!.AsObject().Select(pair => $"    - {JsonSerializer.Serialize(pair.Key, Relaxed)}: {pair.Value}"));
      return prefix + " (pick exactly one option): " + instructions + "\n  Options:\n" + opts + "\n  Answer: {\"probabilities\": {<every option key>: <0..1>}}";
    }
    if (q["type"]?.ToString() == "score")
    {
      var levels = string.Join("\n", criteria!.AsArray().Select((value, i) => $"    {i}: {value}"));
      return prefix + " (rate on an ordered scale, lowest first): " + instructions + "\n  Levels:\n" + levels + "\n  Answer: {\"probabilities\": [<one 0..1 per level, in order>]}";
    }
    var yes = criteria?["yes"]?.ToString() is { Length: > 0 } y ? " Yes means: " + y + "." : "";
    var no = criteria?["no"]?.ToString() is { Length: > 0 } n ? " No means: " + n + "." : "";
    return prefix + " (how likely is this statement true): " + instructions + yes + no + "\n  Answer: {\"probability\": <0..1>}";
  }
  static double[] Normalize(double[] values)
  {
    var sum = values.Aggregate(0d, (a, b) => a + b);
    return values.Select(p => sum > 0 ? p / sum : 1d / values.Length).ToArray();
  }
  static JsonObject Answer(string id, JsonObject question, JsonNode? raw, double? threshold)
  {
    if (raw is not (JsonObject or JsonArray)) throw new GenerationException($"ai-decisions-llm: the model returned no answer for question \"{id}\"");
    var row = raw as JsonObject ?? new();
    var criteria = question["criteria"];
    JsonObject result;
    double confidence;
    if (question["type"]?.ToString() == "choice")
    {
      var keys = criteria!.AsObject().Select(p => p.Key).ToArray();
      var record = row["probabilities"] as JsonObject;
      var ps = Normalize(keys.Select(k => Probability(record?[k])).ToArray());
      var best = Array.IndexOf(ps, ps.Max());
      confidence = ps[best];
      result = new JsonObject { ["type"] = "choice", ["choice"] = keys[best], ["probabilities"] = JsonSerializer.SerializeToNode(keys.Zip(ps).ToDictionary(p => p.First, p => p.Second)) };
    }
    else if (question["type"]?.ToString() == "score")
    {
      var arr = row["probabilities"] as JsonArray ?? [];
      var ps = Normalize(criteria!.AsArray().Select((_, i) => i < arr.Count ? Probability(arr[i]) : 0).ToArray());
      var best = Array.IndexOf(ps, ps.Max());
      confidence = ps[best];
      double score = 0;
      for (int i = 0; i < ps.Length; i++) score += i * ps[i];
      result = new JsonObject { ["type"] = "score", ["score"] = score, ["level"] = best, ["probabilities"] = JsonSerializer.SerializeToNode(ps) };
    }
    else
    {
      if (!row.ContainsKey("probability")) throw new GenerationException($"ai-decisions-llm: the model's answer to \"{id}\" has no probability");
      var p = Probability(row["probability"]);
      confidence = Math.Max(p, 1 - p);
      result = new JsonObject { ["type"] = "yesNo", ["probability"] = p, ["answer"] = p >= 0.5 };
    }
    result["confidence"] = confidence;
    if (threshold != null) result["lowConfidence"] = confidence < threshold;
    return result;
  }
  public async Task<JsonObject> Decide(JsonObject input, CancellationToken cancel = default)
  {
    if (input["state"] is not { } state) throw new GenerationException("ai-decisions: decide() requires a `state`");
    if (input["questions"] is not JsonObject { Count: > 0 } questions) throw new GenerationException("ai-decisions: decide() requires at least one question");
    var ai = direct ?? (string.IsNullOrEmpty(aiProvider) ? chat.RequireProvider() : chat.GetProviderByName(aiProvider) ?? throw new GenerationException($"ai-decisions-llm: AI provider \"{aiProvider}\" is not bonded"));
    const string system = "You answer typed questions about a piece of state with calibrated probabilities.\nUse ONLY the given option keys and level indexes. Probabilities within one question sum to 1.\nRespond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences.";
    var images = input["images"] as JsonArray ?? [];
    string user = "State:\n" + (state.GetValueKind() == JsonValueKind.String ? state.ToString() : state.ToJsonString(Relaxed));
    if (images.Count > 0) user += $"\n\nThe {images.Count} attached image(s) are part of the state.";
    user += "\n\nQuestions:\n" + string.Join("\n", questions.Select(p => Describe(p.Key, p.Value!.AsObject())));
    JsonNode content = user;
    if (images.Count > 0)
    {
      var blocks = new JsonArray();
      foreach (var image in images) blocks.Add(new JsonObject { ["type"] = "image", ["mediaType"] = image!["mimeType"]?.DeepClone(), ["data"] = image["data"]?.DeepClone() });
      blocks.Add(new JsonObject { ["type"] = "text", ["text"] = user });
      content = blocks;
    }
    var (text, usage) = await Complete(ai, "decide", system, content, input["model"]?.ToString() ?? defaultModel, temperature, cancel);
    var parsed = Parse(text) ?? throw new GenerationException("ai-decisions-llm: could not parse a JSON answer object from the model output: " + text[..Math.Min(200, text.Length)]);
    var answers = new JsonObject();
    foreach (var (id, q) in questions) answers[id] = Answer(id, q!.AsObject(), parsed[id], input["minConfidence"]?.GetValue<double>());
    var result = new JsonObject { ["answers"] = answers };
    if (usage != null)
    {
      var tokens = new JsonObject();
      foreach (string key in new[] { "inputTokens", "outputTokens" }) if (usage[key] != null) tokens[key] = usage[key]!.DeepClone();
      result["usage"] = tokens;
    }
    return result;
  }
}
