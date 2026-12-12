using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Globalization;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

public interface IDecisions
{
  string Name { get; }
  Task<JsonObject> Decide(JsonObject input, CancellationToken cancel = default);
}

public sealed class Decisions(HttpClient client, string name, IConfiguration config, string? baseUrl = null, string? apiKey = null, string? model = null, int? maxOptions = null, Func<Task<IReadOnlyDictionary<string, string>>>? headers = null, int? timeoutMs = null, string? decisionsUrl = null) : IDecisions
{
  public string Name => name;
  private string Label => name == "liquid-d1" ? "Liquid d1" : name == "intern-decision" ? "Intern-Decision" : char.ToUpperInvariant(name[0]) + name[1..];
  public static readonly IReadOnlyDictionary<string, string> Defaults = new Dictionary<string, string>
  {
    ["liquid-d1"] = "https://api.liquid.ai",
    ["jev"] = "https://api.typesafe.ai",
    ["laya"] = "http://localhost:8000",
    ["jeff"] = "http://localhost:8000",
    ["kev"] = "http://localhost:8008",
    ["intern-decision"] = "http://127.0.0.1:7860"
  }.AsReadOnly();
  private string Key => name == "liquid-d1" ? "LIQUID" : name == "jev" ? "TYPESAFE" : name.Replace('-', '_').ToUpperInvariant();
  private string? SelfHosted => (decisionsUrl ?? config["LIQUID_DECISIONS_URL"])?.TrimEnd('/');
  private string Endpoint => name == "liquid-d1" && !string.IsNullOrEmpty(SelfHosted) ? SelfHosted + "/v1/systemone" : (baseUrl ?? config[Key + (name is "jev" or "liquid-d1" ? "_BASE_URL" : "_URL")] ?? Defaults[name]).TrimEnd('/') + (name == "liquid-d1" ? "/decisions/v1/systemone" : name == "intern-decision" ? "/v1/decisions" : "/v1/systemone");
  private static double? Number(JsonNode? n) => n?.GetValueKind() == JsonValueKind.Number && double.IsFinite(n.Deserialize<double>()) ? n.Deserialize<double>() : null;
  private static string? Text(JsonNode? n) => n?.GetValueKind() == JsonValueKind.String ? n.ToString() : null;
  private Exception Error(string message) => new ArgumentException($"ai-decisions-{name}: {message}");
  private void Validate(JsonObject questions, JsonArray images)
  {
    if (name is "jev" or "kev" or "laya" && images.Count > 0) throw Error($"{Label} reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision or @molecule/api-ai-decisions-llm (over a vision model) to ask about images.");
    if (name is "jev" or "laya") return;
    if (name == "liquid-d1")
    {
      foreach (var (id, q) in questions)
      {
        if (Text(q?["type"]) != "score") continue;
        var count = q!["criteria"]!.AsArray().Count;
        if (count < 2 || count > 10) throw Error($"score question \"{id}\" has {count} levels; d1 answers 2–10, lowest first.");
      }
      if (images.Count > 8) throw Error($"{images.Count} images passed; the API accepts at most 8.");
      foreach (var image in images)
      {
        var mime = Text(image!["mimeType"]);
        if (mime is not ("image/jpeg" or "image/png" or "image/webp" or "image/gif")) throw Error($"image type \"{mime}\" is not supported; use image/jpeg, image/png, image/webp, image/gif.");
        if (string.IsNullOrEmpty(Text(image["data"]))) throw Error("each image needs base64 `data` (no `data:` URL prefix).");
      }
      return;
    }
    if (name == "intern-decision" && questions.Count > 16) throw Error($"{questions.Count} questions passed; Intern-Decision answers at most 16 per request. Split them across calls.");
    var max = name == "intern-decision" ? 62 : maxOptions ?? (name == "jeff" ? 26 : 255);
    foreach (var (id, q) in questions)
    {
      var type = q?["type"]?.ToString();
      if (type == "yesNo") continue;
      int count = q?["criteria"] switch { JsonObject obj => obj.Count, JsonArray arr => arr.Count, _ => 0 };
      if (name == "intern-decision" && (count < 1 || count > max)) throw Error($"question \"{id}\" has {count} options; Intern-Decision answers 1–62.");
      if (type == "choice" && (count < 1 || count > max)) throw Error($"question \"{id}\" has {count} options; {Label} answers 1–{max}. Shortlist the options first, or split the question.");
      int min = name == "jeff" ? 2 : 1, levels = name == "jeff" ? 10 : max;
      if (type == "score" && (count < min || count > levels)) throw Error($"question \"{id}\" has {count} score levels; {Label} answers {min}–{levels}.");
    }
    if (name == "jeff" && images.Count > 4) throw Error($"{images.Count} images passed; jeff-serve accepts at most 4.");
    if (images.Count > 8) throw Error($"{images.Count} images passed; the service accepts at most 8.");
    string[] allowed = name == "jeff" ? ["image/png", "image/jpeg", "image/webp"] : ["image/png", "image/jpeg", "image/webp", "image/gif"];
    long total = 0;
    foreach (var image in images)
    {
      var mime = image!["mimeType"]!.ToString();
      if (!allowed.Contains(mime)) throw Error($"image type \"{mime}\" is not supported; use {string.Join(", ", allowed)}.");
      if (name == "jeff") continue;
      var data = string.Concat(image["data"]!.ToString().Where(c => !char.IsWhiteSpace(c)));
      var size = data.Length * 3L / 4 - (data.EndsWith("==", StringComparison.Ordinal) ? 2 : data.EndsWith('=') ? 1 : 0);
      if (size < 1 || size > 12 * 1024 * 1024) throw Error($"each image must be 1 byte to 12 MB (got {size} bytes).");
      total += size;
    }
    if (total > 32 * 1024 * 1024) throw Error($"images total {total} bytes; the service accepts at most 32 MB per request.");
  }
  private JsonObject Body(JsonObject input, JsonObject questions, JsonArray images)
  {
    var wire = new JsonObject();
    foreach (var (id, q) in questions)
    {
      var type = Text(q!["type"]);
      var item = new JsonObject { ["instructions"] = q["instructions"]?.DeepClone() };
      switch (type)
      {
        case "choice":
        case "score":
          item["type"] = type;
          item["criteria"] = q["criteria"]?.DeepClone();
          break;
        case "yesNo":
          item["type"] = "noul";
          var criteria = new JsonObject();
          if (Text(q["criteria"]?["yes"]) is { Length: > 0 } yes) criteria["true"] = yes;
          if (Text(q["criteria"]?["no"]) is { Length: > 0 } no) criteria["false"] = no;
          if (criteria.Count > 0) item["criteria"] = criteria;
          break;
        default: throw new ArgumentException($"ai-decisions: question \"{id}\" has unknown type \"{type}\"");
      }
      wire[id] = item;
    }
    var body = new JsonObject { ["state"] = input["state"]!.DeepClone(), ["questions"] = wire };
    var selected = Text(input["model"]) ?? model;
    if (name is "kev" or "jeff" && string.IsNullOrEmpty(selected)) selected = string.IsNullOrEmpty(model) ? name + "-latest" : model;
    if (name == "liquid-d1") selected ??= "d1";
    if (name == "jev") selected ??= "jev-latest";
    if (name != "intern-decision" && (name != "laya" || !string.IsNullOrEmpty(selected))) body["model"] = selected;
    if (images.Count > 0)
    {
      var encoded = new JsonArray();
      foreach (var img in images)
      {
        if (name == "jeff") encoded.Add($"data:{img!["mimeType"]};base64,{img["data"]}");
        else if (name == "liquid-d1") encoded.Add(new JsonObject { ["content_type"] = img!["mimeType"]!.DeepClone(), ["base64"] = img["data"]!.DeepClone() });
        else encoded.Add(new JsonObject { ["type"] = img!["mimeType"]!.DeepClone(), ["data"] = img["data"]!.DeepClone() });
      }
      body["images"] = encoded;
    }
    return body;
  }
  private static JsonObject Parse(JsonObject questions, JsonNode response, double? minimum)
  {
    var answers = new JsonObject();
    foreach (var (id, q) in questions)
    {
      if (response["answers"]?[id] is not JsonObject wire) throw new InvalidDataException($"ai-decisions: the provider returned no answer for question \"{id}\"");
      var type = Text(q!["type"]);
      var item = new JsonObject { ["type"] = type };
      double Probability(string label) => Math.Clamp(Number(wire["probabilities"]?[label]) ?? 0, 0, 1);
      double confidence;
      if (type == "choice")
      {
        var values = q["criteria"]!.AsObject().ToDictionary(p => p.Key, p => Probability(p.Key));
        var choice = Text(wire["choice"]);
        if (choice == null || !values.ContainsKey(choice)) choice = values.OrderByDescending(p => p.Value).FirstOrDefault().Key ?? "";
        item["choice"] = choice;
        item["probabilities"] = JsonSerializer.SerializeToNode(values);
        confidence = values.GetValueOrDefault(choice);
      }
      else if (type == "score")
      {
        var values = Enumerable.Range(0, q["criteria"]!.AsArray().Count).Select(i => Probability(i.ToString(CultureInfo.InvariantCulture))).ToArray();
        int level = values.Length == 0 ? 0 : Array.IndexOf(values, values.Max());
        item["score"] = Number(wire["score"]) ?? values.Select((p, i) => p * i).Sum();
        item["level"] = level;
        item["probabilities"] = JsonSerializer.SerializeToNode(values);
        confidence = values.ElementAtOrDefault(level);
      }
      else
      {
        var prob = Math.Clamp(Number(wire["noul"]) ?? throw new InvalidDataException($"ai-decisions: the provider's answer to \"{id}\" has no noul probability"), 0, 1);
        item["probability"] = prob;
        item["answer"] = prob >= 0.5;
        confidence = Math.Max(prob, 1 - prob);
      }
      item["confidence"] = confidence;
      if (minimum.HasValue) item["lowConfidence"] = confidence < minimum.Value;
      answers[id] = item;
    }
    var result = new JsonObject { ["answers"] = answers };
    if (Text(response["model"]) is { } used) result["model"] = used;
    if (response["usage"] is { } usage) result["usage"] = new JsonObject { ["inputTokens"] = Number(usage["input_tokens"]) ?? 0, ["outputTokens"] = Number(usage["output_tokens"]) ?? 0 };
    return result;
  }
  private string Detail(string text, int status)
  {
    try
    {
      var node = JsonNode.Parse(text) as JsonObject;
      if (Text(node?["detail"]) is { } detail) return detail;
      if (name is not ("laya" or "jev" or "liquid-d1") && node?["detail"] is JsonArray errors)
        return string.Join("; ", errors.Select(entry => string.Join(": ", new[] { entry?["loc"] is JsonArray path ? string.Join(".", path.Select(p => p?.ToString())) : null, Text(entry?["msg"]) }.Where(s => !string.IsNullOrEmpty(s)))));
      if (Text((node?["error"] as JsonObject)?["message"]) is { } message) return message;
    }
    catch (JsonException) { }
    return text.Length is > 0 and < 300 ? text : $"HTTP {status}";
  }
  public async Task<JsonObject> Decide(JsonObject input, CancellationToken cancel = default)
  {
    if (input["state"] == null) throw new ArgumentException("ai-decisions: decide() requires a `state`");
    if (input["questions"] is not JsonObject { Count: > 0 } questions) throw new ArgumentException("ai-decisions: decide() requires at least one question");
    var images = input["images"]?.AsArray() ?? [];
    if (name == "liquid-d1" && images.Count > 0 && (Text(input["model"]) ?? model) == "d1:free") throw Error("model 'd1:free' does not accept images (it is text-only); use model 'd1', or self-host d1-3B with LIQUID_DECISIONS_URL.");
    Validate(questions, images);
    var key = apiKey ?? config[Key + "_API_KEY"];
    if (name == "jev" && string.IsNullOrEmpty(key)) throw Error("TYPESAFE_API_KEY is not set. Create a key at typesafe.ai, or bond @molecule/api-ai-decisions-laya to self-host.");
    if (name == "liquid-d1" && string.IsNullOrEmpty(SelfHosted) && string.IsNullOrEmpty(key)) throw Error("LIQUID_API_KEY is not set. Create a key at console.liquid.ai (Dashboard > API Keys), or set LIQUID_DECISIONS_URL to a llama-server running d1 (llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0) to self-host without a key.");
    var body = Body(input, questions, images);
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    if (name is "kev" or "liquid-d1") timeout.CancelAfter(timeoutMs ?? (name == "kev" ? 120000 : 30000));
    var token = timeout.Token;
    var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    if (!string.IsNullOrEmpty(key)) fields["authorization"] = "Bearer " + key;

    for (int attempt = 0; ; attempt++)
    {
      if (headers != null && (attempt == 0 || name == "liquid-d1")) foreach (var pair in await headers()) fields[pair.Key] = pair.Value;
      using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint) { Content = JsonContent.Create(body) };
      request.Content.Headers.ContentType = new("application/json");
      foreach (var (k, v) in fields)
      {
        if (k.Equals("content-type", StringComparison.OrdinalIgnoreCase)) request.Content.Headers.ContentType = new(v);
        else request.Headers.Add(k, v);
      }
      using var response = await client.SendAsync(request, token);
      if (response.IsSuccessStatusCode)
      {
        try { return Parse(questions, (await response.Content.ReadFromJsonAsync<JsonNode>(token))!, Number(input["minConfidence"])); }
        catch (JsonException error) when (name == "liquid-d1") { throw new HttpRequestException($"{Label} decision request failed (502): 2xx response with a non-JSON body (HTTP {(int)response.StatusCode}): {error.Message}", error, System.Net.HttpStatusCode.BadGateway); }
      }
      int code = (int)response.StatusCode;
      if (attempt < 3 && code is 429 or 502 or 503 or 504 or 529)
      {
        var seconds = response.Headers.TryGetValues("retry-after", out var values) && double.TryParse(values.FirstOrDefault(), CultureInfo.InvariantCulture, out var parsed) ? parsed : 0;
        await Task.Delay(TimeSpan.FromMilliseconds(double.IsFinite(seconds) && seconds > 0 ? Math.Min(seconds * 1000, 10000) : 250 * (1 << attempt)), token);
        continue;
      }
      var detail = Detail(await response.Content.ReadAsStringAsync(token), code);
      throw new HttpRequestException($"{Label} decision request failed ({code}): {detail}", null, response.StatusCode);
    }
  }
}
