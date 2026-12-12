using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class MinimaxImageError(string message, int status, string? code = null, Exception? cause = null) : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}
public sealed record MinimaxImageOptions(string ApiKey, string? BaseUrl = null, string? DefaultModel = null, int TimeoutMs = 610000, bool DisablePromptEnhanced = false);
public sealed class MinimaxImages(HttpClient client, MinimaxImageOptions options, Secrets secrets, ILogSink? logger = null) : IImageService
{
  public async Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default)
  {
    var input = new JsonObject { ["prompt"] = request.Prompt, ["size"] = request.Size, ["model"] = request.Model };
    return (await Generate(input, cancel))["images"]!.Deserialize<GeneratedImage[]>(JsonSerializerOptions.Web)!;
  }
  public Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default) => Run(input, false, cancel);
  public Task<JsonObject> Edit(JsonObject input, CancellationToken cancel = default) => Run(input, true, cancel);
  static string ImageUrl(JsonNode image)
  {
    string raw = image.ToString().Trim();
    if (Regex.IsMatch(raw, "^(https?://|mm_file:|data:)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)) return raw;
    var bytes = image is JsonArray a ? a.Select(v => v!.GetValue<byte>()).ToArray() : Convert.FromBase64String(raw);
    string mime = bytes.AsSpan().StartsWith(new byte[] { 255, 216, 255 }) ? "jpeg" : bytes.Length >= 12 && bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8) && bytes.AsSpan(8, 4).SequenceEqual("WEBP"u8) ? "webp" : "png";
    return $"data:image/{mime};base64," + Convert.ToBase64String(bytes);
  }
  async Task<JsonObject> Run(JsonObject input, bool edit, CancellationToken cancel)
  {
    if (string.IsNullOrWhiteSpace(options.ApiKey)) throw secrets.ConfigNotConfiguredError("MINIMAX_API_KEY", "MiniMax image generation");
    string model = input["model"]?.ToString() ?? options.DefaultModel ?? "MiniMax-H3-Image";
    if (model is not ("MiniMax-H3-Image" or "MiniMax-H3-Image-Highspeed")) throw new MinimaxImageError($"\"model\" must be one of: MiniMax-H3-Image, MiniMax-H3-Image-Highspeed (got \"{model}\").", 400);
    var references = new List<JsonNode>();
    if (edit)
    {
      if (input.ContainsKey("mask")) throw new MinimaxImageError("MiniMax H3-Image has no masked editing — the edits API rejects a mask with HTTP 400. Describe the edit in the prompt instead.", 400);
      references.Add(input["image"]!);
      if (input["images"] is JsonArray more) references.AddRange(more.Select(i => i!));
      if (references.Count > 16) throw new MinimaxImageError($"MiniMax H3-Image accepts at most 16 reference images per edit; got {references.Count} (image + images).", 400);
    }
    var n = input["n"]?.GetValueKind() == JsonValueKind.Number ? input["n"]!.Deserialize<double>() : input.ContainsKey("n") ? 0 : 1;
    if (n is < 1 or > 10 || !double.IsInteger(n)) throw new MinimaxImageError($"\"n\" must be an integer between 1 and 10 (got {input["n"]?.ToString() ?? "null"}).", 400);
    var body = new JsonObject { ["model"] = model, ["prompt"] = input["prompt"]!.ToString(), ["n"] = (int)n };
    if (edit) body["images"] = JsonSerializer.SerializeToNode(references.Select(r => new { image_url = ImageUrl(r) }));
    if (input["size"]?.ToString() is { } size && size != "auto")
    {
      if (!Regex.IsMatch(size.Trim(), @"^[0-9]+x[0-9]+$")) throw new MinimaxImageError($"\"size\" must be a \"WIDTHxHEIGHT\" string or \"auto\" (got \"{size}\").", 400);
      body["size"] = size.Trim();
    }
    if (input["responseFormat"]?.ToString() == "base64") body["response_format"] = "b64_json";
    if (options.DisablePromptEnhanced) body["disable_prompt_enhanced"] = true;
    string endpoint = edit ? "edits" : "generations";
    string url = Regex.Replace((options.BaseUrl ?? "https://api.minimax.io").Trim().TrimEnd('/'), "/v1$", "") + "/v1/images/" + endpoint;
    using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = JsonContent.Create(body) };
    req.Content.Headers.ContentType = new("application/json");
    req.Headers.Authorization = new("Bearer", options.ApiKey);
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(options.TimeoutMs);
    HttpResponseMessage response;
    try { response = await client.SendAsync(req, timeout.Token); }
    catch (Exception e) when (!cancel.IsCancellationRequested && e is HttpRequestException or OperationCanceledException) { throw new MinimaxImageError($"MiniMax request to {url} failed: {e.Message}", 0, null, e); }
    using (response)
    {
      var text = await response.Content.ReadAsStringAsync(cancel);
      int status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode)
      {
        string detail = "HTTP " + status; string? code = null;
        try
        {
          var error = (JsonNode.Parse(text) as JsonObject)?["error"] as JsonObject;
          if (error?["message"]?.ToString() is { Length: > 0 } m) detail = m;
          code = (error?["code"] ?? error?["type"])?.ToString();
        }
        catch (JsonException) { if (text.Length is > 0 and < 300) detail = text; }
        throw new MinimaxImageError($"MiniMax Images API error ({status}): {detail}", status, code);
      }
      JsonNode data;
      try { data = JsonNode.Parse(text)!; } catch (JsonException e) { throw new MinimaxImageError($"MiniMax Images API error (502): 2xx response with a non-JSON body (HTTP {status}): {e.Message}", 502, null, e); }
      JsonArray success = [];
      List<(string? Code, string? Message)> failures = [];
      foreach (var item in data["data"] as JsonArray ?? [])
      {
        if (item!["error"] is JsonObject error)
        {
          var code = error["code"]?.ToString(); var message = error["message"]?.ToString();
          failures.Add((string.IsNullOrEmpty(code) ? null : code, string.IsNullOrEmpty(message) ? null : message));
          logger?.Write(Severity.Warn, "MiniMax image generation item failed", new { endpoint, model, code, itemMessage = message });
        }
        else success.Add(item.DeepClone());
      }
      if (success.Count == 0)
      {
        string detail = failures.Count == 0 ? "data[] was empty" : string.Join("; ", failures.Select(f => $"[{f.Code ?? "no code"}] {f.Message ?? "no message"}"));
        throw new MinimaxImageError($"MiniMax Images API returned {failures.Count} failed image(s) and no successes: {detail}.", 502, failures.FirstOrDefault().Code);
      }
      return OpenAiImages.Map(new JsonObject { ["data"] = success }, model);
    }
  }
}
