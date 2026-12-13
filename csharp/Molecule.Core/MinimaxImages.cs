using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class MinimaxImageError(string message, int status, string? code = null, Exception? cause = null) : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record MinimaxImageOptions(
  string? ApiKey = null,
  string? BaseUrl = null,
  string? DefaultModel = null,
  int? TimeoutMs = null,
  bool DisablePromptEnhanced = false);

public sealed class MinimaxImages(
  HttpClient client,
  MinimaxImageOptions? options,
  Secrets secrets,
  ILogSink? logger = null,
  Func<string, string?>? env = null) : IImageService
{
  public const string DefaultBaseUrl = "https://api.minimax.io";
  public const string DefaultModel = "MiniMax-H3-Image";
  public static readonly string[] Models = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"];
  public const int MaxReferenceImages = 16;
  public const int DefaultTimeoutMs = 610_000;

  private static readonly JsonSerializerOptions WireJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

  public string Name => "minimax";

  public async Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default)
  {
    var input = new JsonObject { ["prompt"] = request.Prompt };
    if (!string.IsNullOrEmpty(request.Size)) input["size"] = request.Size;
    if (!string.IsNullOrEmpty(request.Model)) input["model"] = request.Model;
    return (await Generate(input, cancel))["images"]!.Deserialize<GeneratedImage[]>(JsonSerializerOptions.Web)!;
  }

  public Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default) => Run(input, false, cancel);

  public Task<JsonObject> Edit(JsonObject input, CancellationToken cancel = default) => Run(input, true, cancel);

  private static byte[] DecodeBase64Lenient(string input)
  {
    var stripped = Regex.Replace(input, "^data:[^;,]+;base64,", "", RegexOptions.CultureInvariant);
    var sb = new StringBuilder(stripped.Length);
    foreach (char c in stripped)
    {
      if (c == '=') break;
      if (c == '-') sb.Append('+');
      else if (c == '_') sb.Append('/');
      else if (char.IsAsciiLetterOrDigit(c) || c is '+' or '/') sb.Append(c);
    }
    int rem = sb.Length % 4;
    if (rem == 1) sb.Length -= 1;
    else if (rem > 1) sb.Append('=', 4 - rem);
    return sb.Length == 0 ? [] : Convert.FromBase64String(sb.ToString());
  }

  private static string ImageUrl(JsonNode image)
  {
    if (image is not JsonArray)
    {
      string raw = image.ToString().Trim();
      if (Regex.IsMatch(raw, "^(https?://|mm_file:|data:)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)) return raw;
    }
    var bytes = image is JsonArray a
      ? a.Select(v => v!.GetValue<byte>()).ToArray()
      : DecodeBase64Lenient(image.ToString());
    string mime = bytes.AsSpan().StartsWith(new byte[] { 255, 216, 255 })
      ? "jpeg"
      : bytes.Length >= 12 && bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8) && bytes.AsSpan(8, 4).SequenceEqual("WEBP"u8)
        ? "webp"
        : "png";
    return $"data:image/{mime};base64," + Convert.ToBase64String(bytes);
  }

  private static string NormalizeBaseUrl(string raw) =>
    Regex.Replace(raw.Trim().TrimEnd('/'), "/v1$", "", RegexOptions.CultureInvariant);

  private (string ApiKey, string BaseUrl, string DefaultModel, int TimeoutMs, bool DisablePromptEnhanced) ResolveConfig()
  {
    var getEnv = env ?? Environment.GetEnvironmentVariable;
    var apiKey = options?.ApiKey ?? getEnv("MINIMAX_API_KEY");
    if (string.IsNullOrWhiteSpace(apiKey))
      throw secrets.ConfigNotConfiguredError("MINIMAX_API_KEY", "MiniMax image generation");
    var baseUrl = NormalizeBaseUrl(options?.BaseUrl ?? getEnv("MINIMAX_BASE_URL") ?? DefaultBaseUrl);
    var envModel = getEnv("MINIMAX_IMAGE_MODEL");
    var defaultModel = options?.DefaultModel ?? (string.IsNullOrEmpty(envModel) ? DefaultModel : envModel);
    var timeoutMs = options?.TimeoutMs ?? DefaultTimeoutMs;
    var disablePromptEnhanced = options?.DisablePromptEnhanced == true;
    return (apiKey, baseUrl, defaultModel, timeoutMs, disablePromptEnhanced);
  }

  private async Task<JsonObject> Run(JsonObject input, bool edit, CancellationToken cancel)
  {
    var (apiKey, baseUrl, defaultModel, timeoutMs, disablePromptEnhanced) = ResolveConfig();
    string model = input["model"]?.ToString() ?? defaultModel;
    if (!Models.Contains(model, StringComparer.Ordinal))
      throw new MinimaxImageError($"\"model\" must be one of: {string.Join(", ", Models)} (got \"{model}\").", 400);

    var references = new List<JsonNode>();
    if (edit)
    {
      if (input.ContainsKey("mask"))
        throw new MinimaxImageError("MiniMax H3-Image has no masked editing — the edits API rejects a mask with HTTP 400. Describe the edit in the prompt instead.", 400);
      references.Add(input["image"]!);
      if (input["images"] is JsonArray more) references.AddRange(more.Select(i => i!));
      if (references.Count > MaxReferenceImages)
        throw new MinimaxImageError($"MiniMax H3-Image accepts at most {MaxReferenceImages} reference images per edit; got {references.Count} (image + images).", 400);
    }

    var n = input["n"]?.GetValueKind() == JsonValueKind.Number
      ? input["n"]!.Deserialize<double>()
      : input.ContainsKey("n") ? 0 : 1;
    if (n is < 1 or > 10 || !double.IsInteger(n))
      throw new MinimaxImageError($"\"n\" must be an integer between 1 and 10 (got {input["n"]?.ToString() ?? "null"}).", 400);

    var body = new JsonObject
    {
      ["model"] = model,
      ["prompt"] = input["prompt"]!.ToString(),
      ["n"] = (int)n
    };
    if (edit)
      body["images"] = JsonSerializer.SerializeToNode(references.Select(r => new { image_url = ImageUrl(r) }));
    if (input["size"]?.ToString() is { } size && size != "auto")
    {
      if (!Regex.IsMatch(size.Trim(), @"^[0-9]+x[0-9]+$"))
        throw new MinimaxImageError($"\"size\" must be a \"WIDTHxHEIGHT\" string or \"auto\" (got \"{size}\").", 400);
      body["size"] = size.Trim();
    }
    if (input["responseFormat"]?.ToString() == "base64") body["response_format"] = "b64_json";
    if (disablePromptEnhanced) body["disable_prompt_enhanced"] = true;

    string endpoint = edit ? "edits" : "generations";
    string url = baseUrl + "/v1/images/" + endpoint;
    using var req = new HttpRequestMessage(HttpMethod.Post, url)
    {
      Content = new StringContent(body.ToJsonString(WireJson), Encoding.UTF8)
    };
    req.Content.Headers.ContentType = new("application/json");
    req.Headers.Authorization = new("Bearer", apiKey);

    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(timeoutMs);

    HttpResponseMessage response;
    try { response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token); }
    catch (Exception e) when (!cancel.IsCancellationRequested && e is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new MinimaxImageError($"MiniMax request to {url} failed: {e.Message}", 0, null, e);
    }

    using (response)
    {
      int status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode)
      {
        string text;
        try { text = await response.Content.ReadAsStringAsync(timeout.Token); }
        catch (Exception) when (!cancel.IsCancellationRequested) { text = ""; }
        string detail = "HTTP " + status;
        string? code = null;
        try
        {
          var error = (JsonNode.Parse(text) as JsonObject)?["error"] as JsonObject;
          if (error?["message"]?.ToString() is { Length: > 0 } m) detail = m;
          var rawCode = error?["code"] ?? error?["type"];
          if (rawCode != null) code = rawCode.ToString();
        }
        catch (JsonException) { if (text.Length is > 0 and < 300) detail = text; }
        throw new MinimaxImageError($"MiniMax Images API error ({status}): {detail}", status, code);
      }

      string bodyText;
      try { bodyText = await response.Content.ReadAsStringAsync(timeout.Token); }
      catch (Exception e) when (!cancel.IsCancellationRequested && e is HttpRequestException or IOException or OperationCanceledException)
      {
        throw new MinimaxImageError($"MiniMax request to {url} failed: {e.Message}", 0, null, e);
      }

      JsonObject data;
      try
      {
        data = JsonNode.Parse(bodyText) as JsonObject ?? throw new JsonException("Response body was not a JSON object.");
      }
      catch (JsonException e)
      {
        throw new MinimaxImageError($"MiniMax Images API error (502): 2xx response with a non-JSON body (HTTP {status}): {e.Message}", 502, null, e);
      }

      JsonArray success = [];
      List<(string? Code, string? Message)> failures = [];
      foreach (var item in data["data"] as JsonArray ?? [])
      {
        if (item!["error"] is JsonObject error)
        {
          var code = error["code"]?.ToString();
          var message = error["message"]?.ToString();
          failures.Add((string.IsNullOrEmpty(code) ? null : code, string.IsNullOrEmpty(message) ? null : message));
          var fields = new Dictionary<string, object?> { ["endpoint"] = endpoint, ["model"] = model };
          if (!string.IsNullOrEmpty(code)) fields["code"] = code;
          if (!string.IsNullOrEmpty(message)) fields["itemMessage"] = message;
          logger?.Write(Severity.Warn, "MiniMax image generation item failed", fields);
        }
        else
        {
          success.Add(item.DeepClone());
        }
      }
      if (success.Count == 0)
      {
        string detail = failures.Count == 0
          ? "data[] was empty"
          : string.Join("; ", failures.Select(f => $"[{f.Code ?? "no code"}] {f.Message ?? "no message"}"));
        throw new MinimaxImageError($"MiniMax Images API returned {failures.Count} failed image(s) and no successes: {detail}.", 502, failures.FirstOrDefault().Code);
      }
      return OpenAiImages.Map(new JsonObject { ["data"] = success }, model);
    }
  }
}
