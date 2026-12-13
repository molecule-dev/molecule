using System.Buffers.Binary;
using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

internal static class MediaVendorHelpers
{
  private static readonly Regex DataUriPrefix = new("^data:[^;,]+;base64,", RegexOptions.CultureInvariant);
  private static readonly Regex DotSegment = new(@"^(?:\.|%2e){1,2}$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  internal static byte[] DecodeBase64Lenient(string input)
  {
    var stripped = DataUriPrefix.Replace(input, "");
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

  internal static (byte[] Bytes, string MimeType, string Extension) SniffImage(byte[] bytes)
  {
    if (bytes.Length >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff)
      return (bytes, "image/jpeg", "jpg");
    if (bytes.Length >= 12 &&
        bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8) &&
        bytes.AsSpan(8, 4).SequenceEqual("WEBP"u8))
      return (bytes, "image/webp", "webp");
    return (bytes, "image/png", "png");
  }

  internal static (byte[] Bytes, string MimeType, string Extension) DecodeImageNode(JsonNode node)
  {
    byte[] bytes = node is JsonArray arr
      ? arr.Select(v => v!.GetValue<byte>()).ToArray()
      : DecodeBase64Lenient(node.ToString());
    return SniffImage(bytes);
  }

  internal static bool IsPollablePathTail(string? id)
  {
    if (string.IsNullOrEmpty(id)) return false;
    if (id.Contains('?', StringComparison.Ordinal) || id.Contains('#', StringComparison.Ordinal)) return false;
    foreach (var segment in id.Split('/'))
    {
      if (segment.Length == 0 || DotSegment.IsMatch(segment)) return false;
    }
    return true;
  }

  internal static void AddFormField(MultipartFormDataContent form, string name, string value)
  {
    var part = new StringContent(value);
    part.Headers.ContentType = null;
    form.Add(part, name);
  }

  internal static void AddFilePart(MultipartFormDataContent form, string name, byte[] bytes, string fileName, string mimeType)
  {
    var part = new ByteArrayContent(bytes);
    part.Headers.ContentType = new MediaTypeHeaderValue(mimeType);
    form.Add(part, name, fileName);
  }

  internal static string? EmptyToNull(string? value) => string.IsNullOrEmpty(value) ? null : value;

  internal static string? ToIsoFromUnixSeconds(double seconds)
  {
    if (!double.IsFinite(seconds)) return null;
    double ms = seconds * 1000.0;
    if (!double.IsFinite(ms) || ms < -62135596800000.0 || ms > 253402300799999.0) return null;
    return WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(ms)));
  }

  internal static string EncodePathSegments(string path) =>
    string.Join('/', path.Split('/').Select(WireFormat.Encode));
}

// ─── 5. @molecule/api-ai-image-generation-vllm-omni ───────────────────────────

public sealed class VllmOmniImageError(string message, int status, string? code = null, Exception? cause = null)
  : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record VllmOmniImageOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  string? DefaultModel = null,
  int? TimeoutMs = null);

public sealed class VllmOmniImages(
  HttpClient client,
  VllmOmniImageOptions? options,
  Secrets secrets,
  Func<string, string?>? env = null) : IImageService
{
  public const int DefaultTimeoutMs = 300_000;
  public const string QwenImage21Model = "Qwen/Qwen-Image-2.1";
  public const int QwenImage21MaxReferenceImages = 10;
  public const string MinimaxH3ImageModel = "MiniMaxAI/MiniMax-H3-Image";
  public const int MinimaxH3ImageMaxReferenceImages = 16;
  public const int MinimaxH3ImageSteps = 6;
  public const int MinimaxH3ImageGuidance = 1;
  public const string MinimaxH3ImageDefaultSize = "4096x4096";

  public static readonly IReadOnlyDictionary<string, string> QwenImage21Sizes = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["1:1"] = "2048x2048",
    ["4:3"] = "2400x1792",
    ["3:4"] = "1792x2400",
    ["3:2"] = "2528x1696",
    ["2:3"] = "1696x2528",
    ["16:9"] = "2752x1536",
    ["9:16"] = "1536x2752",
  };

  public static readonly IReadOnlyDictionary<string, string> MinimaxH3ImageSizes = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["1:1"] = "4096x4096",
    ["4:3"] = "4736x3552",
    ["3:4"] = "3552x4736",
    ["3:2"] = "5024x3360",
    ["2:3"] = "3360x5024",
    ["16:9"] = "5472x3072",
    ["9:16"] = "3072x5472",
    ["21:9"] = "6272x2688",
  };

  private static readonly Regex QwenModelRegex = new(@"qwen-image-2\.1$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex MinimaxModelRegex = new(@"minimax-h3-image", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex SizeRegex = new(@"^(\d+)x(\d+)$", RegexOptions.CultureInvariant);
  private static readonly Regex TrailingDotsRegex = new(@"\.+$", RegexOptions.CultureInvariant);

  private readonly VllmOmniImageOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public string Name => "vllm-omni";

  public static bool IsQwenImage21(string model) => QwenModelRegex.IsMatch(model);

  public static bool IsMinimaxH3Image(string model) => MinimaxModelRegex.IsMatch(model);

  public static string NearestQwenImage21Size(string size) => NearestSize(size, QwenImage21Sizes);

  public static string NearestMinimaxH3ImageSize(string size) => NearestSize(size, MinimaxH3ImageSizes);

  public static string TransparentPrompt(string description)
  {
    var trimmed = TrailingDotsRegex.Replace(description.Trim(), "");
    return $"This is an RGBA image with transparency. {trimmed}. The image has alpha channel and the background is transparent.";
  }

  private static string NearestSize(string size, IReadOnlyDictionary<string, string> table)
  {
    var match = SizeRegex.Match(size.Trim());
    if (!match.Success) return size;
    double w = double.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
    double h = double.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture);
    if (w == 0 || h == 0) return size;
    double target = Math.Log(w / h);
    string best = table["1:1"];
    double bestDistance = double.PositiveInfinity;
    foreach (var native in table.Values)
    {
      var parts = native.Split('x');
      double nw = double.Parse(parts[0], CultureInfo.InvariantCulture);
      double nh = double.Parse(parts[1], CultureInfo.InvariantCulture);
      double distance = Math.Abs(Math.Log(nw / nh) - target);
      if (distance < bestDistance)
      {
        best = native;
        bestDistance = distance;
      }
    }
    return best;
  }

  private static string NormalizeBaseUrl(string raw) =>
    Regex.Replace(raw.Trim().TrimEnd('/'), "/v1$", "", RegexOptions.CultureInvariant);

  private static string? ResolveSize(string? size, string model)
  {
    if (string.IsNullOrEmpty(size)) return null;
    if (IsQwenImage21(model)) return NearestQwenImage21Size(size);
    if (IsMinimaxH3Image(model)) return NearestMinimaxH3ImageSize(size);
    return size;
  }

  private static string? SizeFromDimensions(JsonObject input, string model)
  {
    if (SpeechNumberHelpers.TryGetDouble(input["width"], out var w) && w != 0 &&
        SpeechNumberHelpers.TryGetDouble(input["height"], out var h) && h != 0)
    {
      return ResolveSize($"{SpeechNumberHelpers.FormatJsNumber(w)}x{SpeechNumberHelpers.FormatJsNumber(h)}", model);
    }
    if (input["aspectRatio"]?.ToString() is { Length: > 0 } ratio && (IsQwenImage21(model) || IsMinimaxH3Image(model)))
    {
      var table = IsQwenImage21(model) ? QwenImage21Sizes : MinimaxH3ImageSizes;
      if (table.TryGetValue(ratio.Trim(), out var native)) return native;
      var parts = ratio.Split(':');
      if (parts.Length >= 2 &&
          double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var aw) && aw != 0 &&
          double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out var ah) && ah != 0)
      {
        return NearestSize($"{SpeechNumberHelpers.FormatJsNumber(aw)}x{SpeechNumberHelpers.FormatJsNumber(ah)}", table);
      }
    }
    return null;
  }

  private static string? DefaultSizeFor(string model) =>
    IsMinimaxH3Image(model) ? MinimaxH3ImageDefaultSize : null;

  private static int? ReferenceCapFor(string model) =>
    IsQwenImage21(model) ? QwenImage21MaxReferenceImages
    : IsMinimaxH3Image(model) ? MinimaxH3ImageMaxReferenceImages
    : null;

  private static void AssertH3ImageControls(JsonObject input, string model)
  {
    if (input.TryGetPropertyValue("steps", out var stepsNode) && stepsNode is not null &&
        (!SpeechNumberHelpers.TryGetDouble(stepsNode, out var steps) || steps != MinimaxH3ImageSteps))
    {
      throw new InvalidOperationException(
        $"{model} accepts {MinimaxH3ImageSteps} inference steps or none (it is distilled to 6 NFEs) \u2014 got {stepsNode}.");
    }
    if (input.TryGetPropertyValue("guidanceScale", out var guidanceNode) && guidanceNode is not null &&
        (!SpeechNumberHelpers.TryGetDouble(guidanceNode, out var guidance) || guidance != MinimaxH3ImageGuidance))
    {
      throw new InvalidOperationException(
        $"{model} accepts a guidance scale of {MinimaxH3ImageGuidance} or none (no classifier-free guidance) \u2014 got {guidanceNode}.");
    }
    if (input.TryGetPropertyValue("negativePrompt", out var neg) && neg is not null)
    {
      throw new InvalidOperationException($"{model} has no negative-prompt support \u2014 the server rejects the field.");
    }
  }

  private static string MimeTypeFor(string? format) => format switch
  {
    "jpeg" => "image/jpeg",
    "webp" => "image/webp",
    _ => "image/png",
  };

  private static JsonArray MapImages(JsonObject data, string mimeType, JsonNode? seed = null)
  {
    var images = new JsonArray();
    if (data["data"] is not JsonArray arr) return images;
    foreach (var item in arr)
    {
      if (item is not JsonObject obj) continue;
      var mapped = new JsonObject { ["mimeType"] = mimeType };
      if (obj["b64_json"]?.GetValueKind() == JsonValueKind.String && obj["b64_json"]!.ToString() is { Length: > 0 } b64)
        mapped["base64"] = b64;
      if (obj["url"]?.GetValueKind() == JsonValueKind.String && obj["url"]!.ToString() is { Length: > 0 } url)
        mapped["url"] = url;
      if (obj["revised_prompt"]?.GetValueKind() == JsonValueKind.String && obj["revised_prompt"]!.ToString() is { Length: > 0 } rev)
        mapped["revisedPrompt"] = rev;
      if (seed is not null) mapped["seed"] = seed.DeepClone();
      images.Add(mapped);
    }
    return images;
  }

  private (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) ResolveConfig()
  {
    var rawBaseUrl = config.BaseUrl ?? getEnv("VLLM_OMNI_BASE_URL");
    if (string.IsNullOrWhiteSpace(rawBaseUrl))
      throw secrets.ConfigNotConfiguredError("VLLM_OMNI_BASE_URL", "vLLM-Omni image generation");
    var apiKey = config.ApiKey ?? MediaVendorHelpers.EmptyToNull(getEnv("VLLM_OMNI_API_KEY"));
    var defaultModel = config.DefaultModel ?? MediaVendorHelpers.EmptyToNull(getEnv("VLLM_OMNI_MODEL")) ?? QwenImage21Model;
    return (NormalizeBaseUrl(rawBaseUrl), apiKey, defaultModel, config.TimeoutMs ?? DefaultTimeoutMs);
  }

  public async Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default)
  {
    var input = new JsonObject { ["prompt"] = request.Prompt };
    if (!string.IsNullOrEmpty(request.Size)) input["size"] = request.Size;
    if (!string.IsNullOrEmpty(request.Model)) input["model"] = request.Model;
    var result = await Generate(input, cancel).ConfigureAwait(false);
    return result["images"]!.Deserialize<GeneratedImage[]>(JsonSerializerOptions.Web)!;
  }

  public async Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = input["model"]?.ToString() ?? cfg.DefaultModel;
    var body = new JsonObject
    {
      ["model"] = model,
      ["prompt"] = input["prompt"]!.ToString(),
      ["n"] = input["n"]?.DeepClone() ?? 1,
      ["response_format"] = "b64_json",
    };
    var size = ResolveSize(input["size"]?.ToString(), model) ?? DefaultSizeFor(model);
    if (!string.IsNullOrEmpty(size)) body["size"] = size;
    var data = await CallJsonAsync(cfg, "/v1/images/generations", body, cancel).ConfigureAwait(false);
    return new JsonObject { ["images"] = MapImages(data, "image/png"), ["model"] = model };
  }

  public async Task<JsonObject> GenerateImage(JsonObject input, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = input["model"]?.ToString() ?? cfg.DefaultModel;
    if (IsMinimaxH3Image(model)) AssertH3ImageControls(input, model);
    var body = new JsonObject
    {
      ["model"] = model,
      ["prompt"] = input["prompt"]!.ToString(),
      ["n"] = input["count"]?.DeepClone() ?? 1,
      ["response_format"] = "b64_json",
    };
    var size = SizeFromDimensions(input, model) ?? DefaultSizeFor(model);
    if (!string.IsNullOrEmpty(size)) body["size"] = size;
    if (!IsMinimaxH3Image(model))
    {
      if (input["negativePrompt"]?.ToString() is { Length: > 0 } neg) body["negative_prompt"] = neg;
      if (input["steps"] is { } steps) body["num_inference_steps"] = steps.DeepClone();
      if (input["guidanceScale"] is { } guidance) body["true_cfg_scale"] = guidance.DeepClone();
    }
    var seed = input["seed"];
    if (seed is not null) body["seed"] = seed.DeepClone();
    var data = await CallJsonAsync(cfg, "/v1/images/generations", body, cancel).ConfigureAwait(false);
    return new JsonObject { ["images"] = MapImages(data, "image/png", seed), ["model"] = model };
  }

  public async Task<JsonObject> Edit(JsonObject input, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = input["model"]?.ToString() ?? cfg.DefaultModel;
    var hasMask = input.TryGetPropertyValue("mask", out var maskNode) && maskNode is not null;
    if (IsMinimaxH3Image(model) && hasMask)
    {
      throw new InvalidOperationException(
        $"{model} has no masked editing \u2014 its edits API has no mask field. Describe the edit in the prompt and pass reference images instead.");
    }
    var references = new List<JsonNode> { input["image"]! };
    if (input["images"] is JsonArray extra) references.AddRange(extra.Select(item => item!));
    var cap = ReferenceCapFor(model);
    if (cap.HasValue && references.Count > cap.Value)
    {
      throw new InvalidOperationException(
        $"{model} accepts at most {cap.Value} reference images per edit; got {references.Count} (image + images).");
    }

    using var form = new MultipartFormDataContent();
    MediaVendorHelpers.AddFormField(form, "model", model);
    MediaVendorHelpers.AddFormField(form, "prompt", input["prompt"]!.ToString());
    MediaVendorHelpers.AddFormField(form, "response_format", "b64_json");
    if (input["n"] is { } nNode) MediaVendorHelpers.AddFormField(form, "n", nNode.ToString());
    var size = ResolveSize(input["size"]?.ToString(), model) ?? DefaultSizeFor(model);
    if (!string.IsNullOrEmpty(size)) MediaVendorHelpers.AddFormField(form, "size", size);
    for (int i = 0; i < references.Count; i++)
    {
      var (bytes, mime, ext) = MediaVendorHelpers.DecodeImageNode(references[i]);
      MediaVendorHelpers.AddFilePart(form, "image", bytes, $"image-{i}.{ext}", mime);
    }
    if (hasMask && (maskNode is JsonArray || maskNode!.ToString().Length > 0))
    {
      var (bytes, mime, ext) = MediaVendorHelpers.DecodeImageNode(maskNode!);
      MediaVendorHelpers.AddFilePart(form, "mask_image", bytes, $"mask.{ext}", mime);
    }

    var data = await CallFormAsync(cfg, "/v1/images/edits", form, cancel).ConfigureAwait(false);
    return new JsonObject { ["images"] = MapImages(data, "image/png"), ["model"] = model };
  }

  public async Task<JsonObject> ImageToImage(JsonObject input, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = input["model"]?.ToString() ?? cfg.DefaultModel;
    var outputFormat = input["outputFormat"]?.ToString();
    if (IsMinimaxH3Image(model))
    {
      AssertH3ImageControls(input, model);
      if (outputFormat is not null && outputFormat != "png")
      {
        throw new InvalidOperationException($"{model} always returns PNG \u2014 output_format is not supported.");
      }
    }

    using var form = new MultipartFormDataContent();
    MediaVendorHelpers.AddFormField(form, "model", model);
    MediaVendorHelpers.AddFormField(form, "prompt", input["prompt"]!.ToString());
    MediaVendorHelpers.AddFormField(form, "response_format", "b64_json");
    if (input["count"] is { } countNode) MediaVendorHelpers.AddFormField(form, "n", countNode.ToString());
    var size = SizeFromDimensions(input, model) ?? DefaultSizeFor(model);
    if (!string.IsNullOrEmpty(size)) MediaVendorHelpers.AddFormField(form, "size", size);
    if (!IsMinimaxH3Image(model))
    {
      if (!string.IsNullOrEmpty(outputFormat)) MediaVendorHelpers.AddFormField(form, "output_format", outputFormat);
      if (input["negativePrompt"]?.ToString() is { Length: > 0 } neg) MediaVendorHelpers.AddFormField(form, "negative_prompt", neg);
      if (input["steps"] is { } steps) MediaVendorHelpers.AddFormField(form, "num_inference_steps", steps.ToString());
      if (input["guidanceScale"] is { } guidance) MediaVendorHelpers.AddFormField(form, "guidance_scale", guidance.ToString());
    }
    var seed = input["seed"];
    if (seed is not null) MediaVendorHelpers.AddFormField(form, "seed", seed.ToString());
    var (bytes, mime, ext) = MediaVendorHelpers.DecodeImageNode(input["image"]!);
    MediaVendorHelpers.AddFilePart(form, "image", bytes, $"image.{ext}", mime);

    var data = await CallFormAsync(cfg, "/v1/images/edits", form, cancel).ConfigureAwait(false);
    return new JsonObject { ["images"] = MapImages(data, MimeTypeFor(outputFormat), seed), ["model"] = model };
  }

  private Task<JsonObject> CallJsonAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string path,
    JsonObject body,
    CancellationToken cancel)
  {
    var content = new StringContent(body.ToJsonString(WireFormat.Compact), Encoding.UTF8);
    content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    return CallAsync(cfg, path, content, cancel);
  }

  private Task<JsonObject> CallFormAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string path,
    MultipartFormDataContent form,
    CancellationToken cancel) =>
    CallAsync(cfg, path, form, cancel);

  private async Task<JsonObject> CallAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string path,
    HttpContent content,
    CancellationToken cancel)
  {
    var url = cfg.BaseUrl + path;
    using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = content };
    if (!string.IsNullOrEmpty(cfg.ApiKey))
      req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);

    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new VllmOmniImageError($"vLLM-Omni request to {url} failed: {ex.Message}", 0, null, ex);
    }

    using (response)
    {
      int status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode)
      {
        var text = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false);
        string detail = $"HTTP {status}";
        string? code = null;
        try
        {
          var parsed = JsonNode.Parse(text) as JsonObject;
          var errObj = parsed?["error"] as JsonObject;
          string? message = errObj?["message"]?.GetValueKind() == JsonValueKind.String ? errObj["message"]!.ToString()
            : parsed?["message"]?.GetValueKind() == JsonValueKind.String ? parsed["message"]!.ToString()
            : parsed?["detail"]?.GetValueKind() == JsonValueKind.String ? parsed["detail"]!.ToString()
            : null;
          if (!string.IsNullOrEmpty(message)) detail = message;
          var rawCode = errObj?["code"] ?? errObj?["type"];
          if (rawCode is not null) code = rawCode.ToString();
        }
        catch (JsonException)
        {
          if (text.Length is > 0 and < 300) detail = text;
        }
        throw new VllmOmniImageError($"vLLM-Omni Images API error ({status}): {detail}", status, code);
      }
      var bodyText = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false);
      return JsonNode.Parse(bodyText) as JsonObject ?? new JsonObject();
    }
  }
}

// ─── Shared AI Video Generation Contract ──────────────────────────────────────

public sealed record VideoGenerateRequest(
  string Prompt,
  string? NegativePrompt = null,
  byte[]? ImageBytes = null,
  string? ImageString = null,
  string? Model = null,
  double? Width = null,
  double? Height = null,
  string? Resolution = null,
  double? Fps = null,
  double? DurationSeconds = null,
  bool? GenerateAudio = null,
  double? Seed = null,
  double? Steps = null,
  double? GuidanceScale = null,
  string? CameraMotion = null)
{
  internal bool HasImage => ImageBytes is not null || ImageString is not null;

  public static VideoGenerateRequest FromJson(JsonObject input)
  {
    byte[]? imageBytes = null;
    string? imageString = null;
    if (input.TryGetPropertyValue("image", out var imageNode) && imageNode is not null)
    {
      if (imageNode is JsonArray arr) imageBytes = arr.Select(v => v!.GetValue<byte>()).ToArray();
      else imageString = imageNode.ToString();
    }
    return new VideoGenerateRequest(
      Prompt: input["prompt"]!.ToString(),
      NegativePrompt: input["negativePrompt"]?.ToString(),
      ImageBytes: imageBytes,
      ImageString: imageString,
      Model: input["model"]?.ToString(),
      Width: SpeechNumberHelpers.TryGetDouble(input["width"], out var w) ? w : null,
      Height: SpeechNumberHelpers.TryGetDouble(input["height"], out var h) ? h : null,
      Resolution: input["resolution"]?.ToString(),
      Fps: SpeechNumberHelpers.TryGetDouble(input["fps"], out var f) ? f : null,
      DurationSeconds: SpeechNumberHelpers.TryGetDouble(input["durationSeconds"], out var d) ? d : null,
      GenerateAudio: input["generateAudio"]?.GetValueKind() switch
      {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
      },
      Seed: SpeechNumberHelpers.TryGetDouble(input["seed"], out var s) ? s : null,
      Steps: SpeechNumberHelpers.TryGetDouble(input["steps"], out var st) ? st : null,
      GuidanceScale: SpeechNumberHelpers.TryGetDouble(input["guidanceScale"], out var g) ? g : null,
      CameraMotion: input["cameraMotion"]?.ToString());
  }
}

public interface IAiVideoGenerationProvider
{
  string Name { get; }
  Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default);
  Task<JsonObject> GetStatus(string jobId, CancellationToken cancel = default);
}

// ─── 6. @molecule/api-ai-video-generation-kandinsky ───────────────────────────

public sealed class KandinskyVideoError(string message, int status, string? code = null, Exception? cause = null)
  : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record KandinskyVideoOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  string? DefaultModel = null,
  int? TimeoutMs = null);

public sealed class KandinskyVideos(
  HttpClient client,
  KandinskyVideoOptions? options,
  Secrets secrets,
  Func<string, string?>? env = null) : IAiVideoGenerationProvider
{
  public const string DefaultModel = "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers";
  public const string DefaultSize = "864x480";
  public const int DefaultFps = 24;
  public const int DistillSteps = 10;
  public const double DistillGuidanceScale = 1.0;
  public const int DimensionMultiple = 16;
  public const int DefaultTimeoutMs = 300_000;
  private const int ContentCacheMax = 8;

  private static readonly Regex DistillRegex = new(@"-distill", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex SafeCodeRegex = new(@"^[a-zA-Z0-9_.:-]{1,50}$", RegexOptions.CultureInvariant);

  private readonly KandinskyVideoOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;
  private readonly Lock cacheGate = new();
  private readonly Dictionary<string, Task<byte[]>> contentCache = new(StringComparer.Ordinal);
  private readonly LinkedList<string> cacheOrder = new();

  public string Name => "kandinsky";

  public static bool IsKandinskyDistilled(string model) => DistillRegex.IsMatch(model);

  public static int KandinskyDimension(double value) =>
    Math.Max(DimensionMultiple, (int)SpeechNumberHelpers.JsRound(value / DimensionMultiple) * DimensionMultiple);

  public static long FramesForDuration(double durationSeconds, double fps)
  {
    double rate = fps > 0 ? fps : DefaultFps;
    double target = Math.Max(1.0, SpeechNumberHelpers.JsRound(durationSeconds * rate));
    if (!double.IsFinite(target))
    {
      throw new InvalidOperationException(
        $"Kandinsky clips need a finite frame count \u2014 {SpeechNumberHelpers.FormatJsNumber(durationSeconds)} s at {SpeechNumberHelpers.FormatJsNumber(rate)} fps overflows it.");
    }
    double k = Math.Max(0.0, SpeechNumberHelpers.JsRound((target - 1.0) / 4.0));
    return (long)(1.0 + 4.0 * k);
  }

  private static string? SafeCode(JsonNode? value, string? key)
  {
    if (value is null || value.GetValueKind() is not (JsonValueKind.String or JsonValueKind.Number)) return null;
    var code = value.ToString();
    return code == code.Trim() &&
           SafeCodeRegex.IsMatch(code) &&
           (string.IsNullOrEmpty(key) || !code.Contains(key, StringComparison.Ordinal))
      ? code
      : null;
  }

  private static string MapStatus(string raw) => raw switch
  {
    "queued" or "pending" => "pending",
    "in_progress" or "processing" => "processing",
    "completed" => "completed",
    "failed" => "failed",
    _ => throw new KandinskyVideoError("Kandinsky returned an unrecognized job status.", 502),
  };

  private static string? ToIso(JsonNode? value)
  {
    if (value is null) return null;
    if (SpeechNumberHelpers.TryGetDouble(value, out var n))
      return MediaVendorHelpers.ToIsoFromUnixSeconds(n);
    if (value.GetValueKind() == JsonValueKind.String && value.ToString().Trim().Length > 0)
      return value.ToString();
    return null;
  }

  private static string NormalizeBaseUrl(string raw) =>
    Regex.Replace(raw.Trim().TrimEnd('/'), "/v1$", "", RegexOptions.CultureInvariant);

  private static string ResolveSize(VideoGenerateRequest request)
  {
    if (!string.IsNullOrEmpty(request.Resolution)) return request.Resolution;
    if (request.Width.HasValue || request.Height.HasValue)
    {
      int w = KandinskyDimension(request.Width ?? 864);
      int h = KandinskyDimension(request.Height ?? 480);
      return $"{w}x{h}";
    }
    return DefaultSize;
  }

  private (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) ResolveConfig()
  {
    var rawBaseUrl = config.BaseUrl ?? getEnv("KANDINSKY_BASE_URL");
    if (string.IsNullOrWhiteSpace(rawBaseUrl))
      throw secrets.ConfigNotConfiguredError("KANDINSKY_BASE_URL", "Kandinsky video generation");
    var apiKey = config.ApiKey ?? MediaVendorHelpers.EmptyToNull(getEnv("KANDINSKY_API_KEY"));
    var defaultModel = config.DefaultModel ?? MediaVendorHelpers.EmptyToNull(getEnv("KANDINSKY_MODEL")) ?? DefaultModel;
    return (NormalizeBaseUrl(rawBaseUrl), apiKey, defaultModel, config.TimeoutMs ?? DefaultTimeoutMs);
  }

  public Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default) =>
    Generate(VideoGenerateRequest.FromJson(input), cancel);

  public async Task<JsonObject> Generate(VideoGenerateRequest request, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = request.Model ?? cfg.DefaultModel;

    foreach (var (field, value) in new (string, double?)[]
    {
      ("durationSeconds", request.DurationSeconds),
      ("fps", request.Fps),
      ("seed", request.Seed),
      ("steps", request.Steps),
      ("guidanceScale", request.GuidanceScale),
      ("width", request.Width),
      ("height", request.Height),
    })
    {
      if (value.HasValue && !double.IsFinite(value.Value))
      {
        throw new KandinskyVideoError($"\"{field}\" must be a finite number (got {SpeechNumberHelpers.FormatJsNumber(value.Value)}).", 400);
      }
    }

    var distilled = IsKandinskyDistilled(model);
    if (distilled && request.GuidanceScale.HasValue && request.GuidanceScale.Value != 1)
    {
      throw new KandinskyVideoError("Kandinsky distilled models require guidanceScale 1.", 400);
    }

    double fps = request.Fps ?? DefaultFps;
    using var form = new MultipartFormDataContent();
    MediaVendorHelpers.AddFormField(form, "model", model);
    MediaVendorHelpers.AddFormField(form, "prompt", request.Prompt);
    MediaVendorHelpers.AddFormField(form, "size", ResolveSize(request));
    if (!string.IsNullOrEmpty(request.NegativePrompt))
      MediaVendorHelpers.AddFormField(form, "negative_prompt", request.NegativePrompt);
    if (request.Fps.HasValue)
      MediaVendorHelpers.AddFormField(form, "fps", SpeechNumberHelpers.FormatJsNumber(request.Fps.Value));
    if (request.DurationSeconds.HasValue)
      MediaVendorHelpers.AddFormField(form, "num_frames", FramesForDuration(request.DurationSeconds.Value, fps).ToString(CultureInfo.InvariantCulture));
    double? steps = request.Steps ?? (distilled ? DistillSteps : null);
    if (steps.HasValue)
      MediaVendorHelpers.AddFormField(form, "num_inference_steps", SpeechNumberHelpers.FormatJsNumber(steps.Value));
    double? guidance = request.GuidanceScale ?? (distilled ? DistillGuidanceScale : null);
    if (guidance.HasValue)
      MediaVendorHelpers.AddFormField(form, "guidance_scale", SpeechNumberHelpers.FormatJsNumber(guidance.Value));
    if (request.Seed.HasValue)
      MediaVendorHelpers.AddFormField(form, "seed", SpeechNumberHelpers.FormatJsNumber(request.Seed.Value));
    if (request.GenerateAudio.HasValue)
      MediaVendorHelpers.AddFormField(form, "sample_audio", request.GenerateAudio.Value ? "true" : "false");
    if (request.HasImage)
    {
      var rawBytes = request.ImageBytes ?? MediaVendorHelpers.DecodeBase64Lenient(request.ImageString!);
      var (bytes, mime, ext) = MediaVendorHelpers.SniffImage(rawBytes);
      MediaVendorHelpers.AddFilePart(form, "input_reference", bytes, $"first-frame.{ext}", mime);
    }

    var data = await CallAsync(cfg, "/v1/videos", HttpMethod.Post, form, cancel).ConfigureAwait(false);
    var id = data["id"]?.GetValueKind() == JsonValueKind.String ? data["id"]!.ToString() : null;
    if (string.IsNullOrEmpty(id))
      throw new KandinskyVideoError("Kandinsky server returned no job id from POST /v1/videos.", 502);
    if (!MediaVendorHelpers.IsPollablePathTail(id))
      throw new KandinskyVideoError("Kandinsky server returned an invalid job id from POST /v1/videos.", 502);

    var output = new JsonObject { ["id"] = id, ["model"] = model };
    var createdAt = ToIso(data["created_at"]);
    if (createdAt is not null) output["createdAt"] = createdAt;
    return output;
  }

  public async Task<JsonObject> GetStatus(string jobId, CancellationToken cancel = default)
  {
    if (!MediaVendorHelpers.IsPollablePathTail(jobId))
      throw new KandinskyVideoError("Invalid Kandinsky job id.", 400);
    var cfg = ResolveConfig();
    var data = await CallAsync(cfg, $"/v1/videos/{WireFormat.Encode(jobId)}", HttpMethod.Get, null, cancel).ConfigureAwait(false);
    var rawStatus = data["status"]?.GetValueKind() == JsonValueKind.String ? data["status"]!.ToString() : "";
    var status = MapStatus(rawStatus);
    var result = new JsonObject
    {
      ["id"] = data["id"]?.GetValueKind() == JsonValueKind.String ? data["id"]!.ToString() : jobId,
      ["status"] = status,
    };
    if (data["model"] is { } modelNode && modelNode.GetValueKind() != JsonValueKind.Null)
      result["model"] = modelNode.DeepClone();
    if (ToIso(data["created_at"]) is { } createdAt) result["createdAt"] = createdAt;
    if (ToIso(data["completed_at"]) is { } completedAt) result["completedAt"] = completedAt;

    if (status == "completed")
    {
      var videoResult = new JsonObject();
      if (!string.IsNullOrEmpty(cfg.ApiKey))
      {
        var bytes = await DownloadContentOnceAsync(cfg, jobId, cancel).ConfigureAwait(false);
        videoResult["data"] = Convert.ToBase64String(bytes);
      }
      else
      {
        videoResult["url"] = $"{cfg.BaseUrl}/v1/videos/{WireFormat.Encode(jobId)}/content";
      }
      videoResult["mimeType"] = data["media_type"]?.GetValueKind() == JsonValueKind.String
        ? data["media_type"]!.ToString()
        : "video/mp4";
      if (ToIso(data["expires_at"]) is { } expiresAt) videoResult["expiresAt"] = expiresAt;
      if (data["duration_s"] is { } dur && dur.GetValueKind() != JsonValueKind.Null)
        videoResult["durationSeconds"] = dur.DeepClone();
      result["result"] = videoResult;
    }
    else if (status == "failed")
    {
      var errObj = new JsonObject();
      var code = SafeCode((data["error"] as JsonObject)?["code"], cfg.ApiKey);
      if (code is not null) errObj["type"] = code;
      errObj["message"] = "Kandinsky video generation failed.";
      result["error"] = errObj;
    }
    return result;
  }

  private async Task<HttpResponseMessage> SendAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string path,
    HttpMethod method,
    HttpContent? body,
    CancellationToken cancel)
  {
    using var req = new HttpRequestMessage(method, cfg.BaseUrl + path) { Content = body };
    if (!string.IsNullOrEmpty(cfg.ApiKey))
      req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new KandinskyVideoError("Kandinsky request failed.", 0);
    }

    if (!response.IsSuccessStatusCode)
    {
      using (response)
      {
        int status = (int)response.StatusCode;
        string text;
        try { text = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false); }
        catch (Exception) when (!cancel.IsCancellationRequested) { text = ""; }
        string? code = null;
        try
        {
          var parsed = JsonNode.Parse(text) as JsonObject;
          var errObj = parsed?["error"] as JsonObject;
          code = SafeCode(errObj?["code"] ?? errObj?["type"], cfg.ApiKey);
        }
        catch (JsonException) { }
        throw new KandinskyVideoError($"Kandinsky returned HTTP {status}.", status, code);
      }
    }
    return response;
  }

  private async Task<JsonObject> CallAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string path,
    HttpMethod method,
    HttpContent? body,
    CancellationToken cancel)
  {
    using var response = await SendAsync(cfg, path, method, body, cancel).ConfigureAwait(false);
    int status = (int)response.StatusCode;
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    try
    {
      var raw = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false);
      return JsonNode.Parse(raw) as JsonObject ?? throw new JsonException("Expected a JSON object");
    }
    catch (Exception) when (!cancel.IsCancellationRequested)
    {
      throw new KandinskyVideoError($"Kandinsky returned an invalid response body (HTTP {status}).", 502);
    }
  }

  private async Task<byte[]> DownloadContentAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string jobId,
    CancellationToken cancel)
  {
    using var response = await SendAsync(cfg, $"/v1/videos/{WireFormat.Encode(jobId)}/content", HttpMethod.Get, null, cancel).ConfigureAwait(false);
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    try
    {
      return await response.Content.ReadAsByteArrayAsync(timeout.Token).ConfigureAwait(false);
    }
    catch (Exception) when (!cancel.IsCancellationRequested)
    {
      throw new KandinskyVideoError("Kandinsky request failed.", 0);
    }
  }

  private Task<byte[]> DownloadContentOnceAsync(
    (string BaseUrl, string? ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string jobId,
    CancellationToken cancel)
  {
    var tokenHash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(cfg.ApiKey ?? "")));
    var cacheKey = JsonSerializer.Serialize(new[] { cfg.BaseUrl, jobId, tokenHash });
    Task<byte[]> download;
    lock (cacheGate)
    {
      if (contentCache.TryGetValue(cacheKey, out var cached)) return cached;
      download = DownloadContentAsync(cfg, jobId, cancel);
      if (contentCache.Count >= ContentCacheMax && cacheOrder.First is { } oldest)
      {
        cacheOrder.RemoveFirst();
        contentCache.Remove(oldest.Value);
      }
      contentCache[cacheKey] = download;
      cacheOrder.AddLast(cacheKey);
    }
    _ = download.ContinueWith(t =>
    {
      if (!t.IsFaulted && !t.IsCanceled) return;
      lock (cacheGate)
      {
        if (contentCache.TryGetValue(cacheKey, out var current) && ReferenceEquals(current, download))
        {
          contentCache.Remove(cacheKey);
          cacheOrder.Remove(cacheKey);
        }
      }
    }, TaskScheduler.Default);
    return download;
  }
}

// ─── 7. @molecule/api-ai-video-generation-ltx ─────────────────────────────────

public sealed class LtxVideoError(string message, int status, string? code = null, Exception? cause = null)
  : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record LtxVideoOptions(
  string? ApiKey = null,
  string? BaseUrl = null,
  string? DefaultModel = null,
  int? TimeoutMs = null);

public sealed class LtxVideos(
  HttpClient client,
  LtxVideoOptions? options,
  Secrets secrets,
  Func<string, string?>? env = null) : IAiVideoGenerationProvider
{
  public const string DefaultBaseUrl = "https://api.ltx.io";
  public const string DefaultModel = "ltx-2-5-fast";
  public const string DefaultResolution = "1280x720";
  public const int DefaultTimeoutMs = 120_000;
  public static readonly string[] Models = ["ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro"];
  public static readonly string[] CameraMotions =
  [
    "dolly_in",
    "dolly_out",
    "dolly_left",
    "dolly_right",
    "jib_up",
    "jib_down",
    "static",
    "focus_shift",
  ];

  private const string JobIdPrefix = "ltx";
  private static readonly string[] SubmitEndpoints = ["text-to-video", "image-to-video"];
  private static readonly Regex ResolutionRegex = new(@"^\d+x\d+$", RegexOptions.CultureInvariant);
  private static readonly Regex ImageUriRegex = new(@"^(https?://|ltx:)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private readonly LtxVideoOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public string Name => "ltx";

  private static bool IsLtx25(string model) => model.StartsWith("ltx-2-5", StringComparison.Ordinal);

  private static long? ResolveDuration(VideoGenerateRequest request, string model)
  {
    if (request.DurationSeconds.HasValue)
    {
      if (!double.IsFinite(request.DurationSeconds.Value))
      {
        throw new LtxVideoError(
          $"\"durationSeconds\" must be a finite number of seconds (got {SpeechNumberHelpers.FormatJsNumber(request.DurationSeconds.Value)}).",
          400);
      }
      return Math.Max(1L, (long)SpeechNumberHelpers.JsRound(request.DurationSeconds.Value));
    }
    if (IsLtx25(model)) return null;
    throw new LtxVideoError(
      $"\"durationSeconds\" is required for {model} \u2014 only the ltx-2-5 tiers support automatic duration (duration: null).",
      400);
  }

  private static string ResolveResolution(VideoGenerateRequest request)
  {
    var raw = request.Resolution
      ?? (request.Width.HasValue && request.Height.HasValue
        ? $"{SpeechNumberHelpers.FormatJsNumber(request.Width.Value)}x{SpeechNumberHelpers.FormatJsNumber(request.Height.Value)}"
        : DefaultResolution);
    if (!ResolutionRegex.IsMatch(raw))
      throw new LtxVideoError($"\"resolution\" must be a \"WxH\" string like \"1920x1080\" (got \"{raw}\").", 400);
    return raw;
  }

  private static (string Endpoint, string Model, string ApiId) ParseJobId(string jobId)
  {
    var parts = jobId.Split('/');
    var prefix = parts.Length > 0 ? parts[0] : "";
    var endpoint = parts.Length > 1 ? parts[1] : "";
    var model = parts.Length > 2 ? parts[2] : "";
    var apiId = parts.Length > 3 ? string.Join('/', parts[3..]) : "";
    if (prefix != JobIdPrefix ||
        !SubmitEndpoints.Contains(endpoint, StringComparer.Ordinal) ||
        !Models.Contains(model, StringComparer.Ordinal) ||
        string.IsNullOrEmpty(apiId))
    {
      throw new LtxVideoError($"\"{jobId}\" is not an LTX job id \u2014 pass the id exactly as generate() returned it.", 400);
    }
    if (!MediaVendorHelpers.IsPollablePathTail(apiId))
    {
      throw new LtxVideoError(
        $"\"{jobId}\" is not a valid LTX job id \u2014 the id tail must not contain dot segments (including \"%2e\" spellings), empty segments, \"?\" or \"#\".",
        400);
    }
    return (endpoint, model, apiId);
  }

  private (string BaseUrl, string ApiKey, string DefaultModel, int TimeoutMs) ResolveConfig()
  {
    var apiKey = config.ApiKey ?? getEnv("LTXV_API_KEY");
    if (string.IsNullOrWhiteSpace(apiKey))
      throw secrets.ConfigNotConfiguredError("LTXV_API_KEY", "LTX video generation");
    var baseUrl = (config.BaseUrl ?? getEnv("LTX_BASE_URL") ?? DefaultBaseUrl).Trim().TrimEnd('/');
    var defaultModel = config.DefaultModel ?? MediaVendorHelpers.EmptyToNull(getEnv("LTX_MODEL")) ?? DefaultModel;
    return (baseUrl, apiKey, defaultModel, config.TimeoutMs ?? DefaultTimeoutMs);
  }

  public Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default) =>
    Generate(VideoGenerateRequest.FromJson(input), cancel);

  public async Task<JsonObject> Generate(VideoGenerateRequest request, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = request.Model ?? cfg.DefaultModel;
    if (!Models.Contains(model, StringComparer.Ordinal))
      throw new LtxVideoError($"\"model\" must be one of: {string.Join(", ", Models)} (got \"{model}\").", 400);

    var endpoint = request.HasImage ? "image-to-video" : "text-to-video";
    var duration = ResolveDuration(request, model);
    var body = new JsonObject
    {
      ["prompt"] = request.Prompt,
      ["model"] = model,
      ["duration"] = duration.HasValue ? JsonValue.Create(duration.Value) : null,
      ["resolution"] = ResolveResolution(request),
    };
    if (request.Fps.HasValue)
    {
      if (!double.IsFinite(request.Fps.Value))
        throw new LtxVideoError($"\"fps\" must be a finite number (got {SpeechNumberHelpers.FormatJsNumber(request.Fps.Value)}).", 400);
      body["fps"] = (long)SpeechNumberHelpers.JsRound(request.Fps.Value);
    }
    if (request.GenerateAudio.HasValue) body["generate_audio"] = request.GenerateAudio.Value;
    if (request.CameraMotion is not null)
    {
      if (!CameraMotions.Contains(request.CameraMotion, StringComparer.Ordinal))
      {
        throw new LtxVideoError(
          $"\"cameraMotion\" must be one of: {string.Join(", ", CameraMotions)} (got \"{request.CameraMotion}\").",
          400);
      }
      body["camera_motion"] = request.CameraMotion;
    }
    if (request.HasImage)
      body["image_uri"] = await ResolveImageUriAsync(request, cfg, cancel).ConfigureAwait(false);

    var data = await CallJsonAsync(cfg, $"/v2/{endpoint}", HttpMethod.Post, body, true, cancel).ConfigureAwait(false);
    var id = data["id"]?.GetValueKind() == JsonValueKind.String ? data["id"]!.ToString() : null;
    if (string.IsNullOrEmpty(id))
      throw new LtxVideoError($"LTX API returned no job id from POST /v2/{endpoint}.", 502);
    if (!MediaVendorHelpers.IsPollablePathTail(id))
    {
      throw new LtxVideoError(
        $"LTX API returned a job id from POST /v2/{endpoint} that this bond cannot poll back (\"{id}\") \u2014 job ids must not contain dot segments (including \"%2e\" spellings), empty segments, \"?\" or \"#\".",
        502);
    }

    var output = new JsonObject
    {
      ["id"] = $"{JobIdPrefix}/{endpoint}/{model}/{id}",
      ["model"] = model,
    };
    if (data["created_at"]?.GetValueKind() == JsonValueKind.String && data["created_at"]!.ToString() is { Length: > 0 } createdAt)
      output["createdAt"] = createdAt;
    return output;
  }

  public async Task<JsonObject> GetStatus(string jobId, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var (endpoint, model, apiId) = ParseJobId(jobId);
    var data = await CallJsonAsync(
      cfg,
      $"/v2/{endpoint}/{MediaVendorHelpers.EncodePathSegments(apiId)}",
      HttpMethod.Get,
      null,
      false,
      cancel).ConfigureAwait(false);

    var rawStatus = data["status"]?.GetValueKind() == JsonValueKind.String ? data["status"]!.ToString() : "";
    var status = new JsonObject
    {
      ["id"] = jobId,
      ["status"] = rawStatus,
      ["model"] = model,
    };
    if (data["created_at"]?.GetValueKind() == JsonValueKind.String && data["created_at"]!.ToString() is { Length: > 0 } createdAt)
      status["createdAt"] = createdAt;
    if (data["completed_at"]?.GetValueKind() == JsonValueKind.String && data["completed_at"]!.ToString() is { Length: > 0 } completedAt)
      status["completedAt"] = completedAt;

    if (rawStatus == "completed")
    {
      var url = (data["result"] as JsonObject)?["video_url"]?.GetValueKind() == JsonValueKind.String
        ? data["result"]!["video_url"]!.ToString()
        : null;
      if (string.IsNullOrEmpty(url))
        throw new LtxVideoError("LTX API reported a completed job with no result.video_url.", 502);
      status["result"] = new JsonObject { ["url"] = url, ["mimeType"] = "video/mp4" };
    }
    else if (rawStatus == "failed")
    {
      var errObj = data["error"] as JsonObject;
      var mapped = new JsonObject();
      if (errObj?["type"]?.GetValueKind() == JsonValueKind.String && errObj["type"]!.ToString() is { Length: > 0 } t)
        mapped["type"] = t;
      mapped["message"] = errObj?["message"]?.GetValueKind() == JsonValueKind.String
        ? errObj["message"]!.ToString()
        : "LTX video generation failed.";
      status["error"] = mapped;
    }
    else if (rawStatus is not ("pending" or "processing"))
    {
      throw new InvalidOperationException(
        $"LTX API reported an unrecognized job status \"{rawStatus}\" \u2014 the API may have changed.");
    }
    return status;
  }

  private async Task<string> ResolveImageUriAsync(
    VideoGenerateRequest request,
    (string BaseUrl, string ApiKey, string DefaultModel, int TimeoutMs) cfg,
    CancellationToken cancel)
  {
    if (request.ImageString is not null && ImageUriRegex.IsMatch(request.ImageString.Trim()))
      return request.ImageString.Trim();
    var rawBytes = request.ImageBytes ?? MediaVendorHelpers.DecodeBase64Lenient(request.ImageString!);
    var (bytes, mimeType, _) = MediaVendorHelpers.SniffImage(rawBytes);

    var upload = await CallJsonAsync(cfg, "/v1/upload", HttpMethod.Post, null, false, cancel).ConfigureAwait(false);
    var uploadUrl = upload["upload_url"]?.GetValueKind() == JsonValueKind.String ? upload["upload_url"]!.ToString() : null;
    var storageUri = upload["storage_uri"]?.GetValueKind() == JsonValueKind.String ? upload["storage_uri"]!.ToString() : null;
    if (string.IsNullOrEmpty(uploadUrl) || string.IsNullOrEmpty(storageUri))
      throw new LtxVideoError("LTX upload endpoint returned no upload_url/storage_uri.", 502);

    using var putReq = new HttpRequestMessage(HttpMethod.Put, uploadUrl)
    {
      Content = new ByteArrayContent(bytes),
    };
    if (upload["required_headers"] is JsonObject requiredHeaders)
    {
      foreach (var (key, value) in requiredHeaders)
      {
        if (value is null) continue;
        if (!putReq.Headers.TryAddWithoutValidation(key, value.ToString()))
          putReq.Content.Headers.TryAddWithoutValidation(key, value.ToString());
      }
    }
    putReq.Content.Headers.ContentType = new MediaTypeHeaderValue(mimeType);

    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(putReq, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new LtxVideoError($"LTX file upload to {uploadUrl} failed: {ex.Message}", 0, null, ex);
    }
    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        int status = (int)response.StatusCode;
        string text;
        try { text = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false); }
        catch (Exception) when (!cancel.IsCancellationRequested) { text = ""; }
        throw new LtxVideoError(
          $"LTX file upload failed ({status}): {(text.Length < 300 ? text : "HTTP " + status)}",
          status);
      }
    }
    return storageUri;
  }

  private async Task<JsonObject> CallJsonAsync(
    (string BaseUrl, string ApiKey, string DefaultModel, int TimeoutMs) cfg,
    string path,
    HttpMethod method,
    JsonObject? body,
    bool hasBody,
    CancellationToken cancel)
  {
    var url = cfg.BaseUrl + path;
    using var req = new HttpRequestMessage(method, url);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);
    if (body is not null)
    {
      req.Content = new StringContent(body.ToJsonString(WireFormat.Compact), Encoding.UTF8);
      if (hasBody) req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    }
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new LtxVideoError($"LTX request to {url} failed: {ex.Message}", 0, null, ex);
    }
    using (response)
    {
      int status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode)
      {
        string text;
        try { text = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false); }
        catch (Exception) when (!cancel.IsCancellationRequested) { text = ""; }
        string detail = $"HTTP {status}";
        string? code = null;
        try
        {
          var parsed = JsonNode.Parse(text) as JsonObject;
          var errObj = parsed?["error"] as JsonObject;
          var message = errObj?["message"]?.GetValueKind() == JsonValueKind.String ? errObj["message"]!.ToString()
            : parsed?["message"]?.GetValueKind() == JsonValueKind.String ? parsed["message"]!.ToString()
            : null;
          if (!string.IsNullOrEmpty(message)) detail = message;
          if (errObj?["type"]?.GetValueKind() == JsonValueKind.String && errObj["type"]!.ToString() is { Length: > 0 } t)
            code = t;
        }
        catch (JsonException)
        {
          if (text.Length is > 0 and < 300) detail = text;
        }
        throw new LtxVideoError($"LTX API error ({status}): {detail}", status, code);
      }

      string bodyText;
      try { bodyText = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false); }
      catch (Exception ex) when (!cancel.IsCancellationRequested)
      {
        throw new LtxVideoError($"LTX API error (502): 2xx response with a non-JSON body (HTTP {status}): {ex.Message}", 502, null, ex);
      }
      try
      {
        return JsonNode.Parse(bodyText) as JsonObject ?? throw new JsonException("Response body was not a JSON object.");
      }
      catch (JsonException ex)
      {
        throw new LtxVideoError($"LTX API error (502): 2xx response with a non-JSON body (HTTP {status}): {ex.Message}", 502, null, ex);
      }
    }
  }
}

// ─── 8. @molecule/api-ai-video-generation-minimax ─────────────────────────────

public sealed class MinimaxVideoError(string message, int status, string? code = null, Exception? cause = null)
  : Exception(message, cause)
{
  public int Status => status;
  public string? Code => code;
}

public sealed record MinimaxVideoOptions(
  string? ApiKey = null,
  string? BaseUrl = null,
  string? DefaultModel = null,
  int? TimeoutMs = null,
  string? PromptExpansionMode = null);

public sealed class MinimaxVideos(
  HttpClient client,
  MinimaxVideoOptions? options,
  Secrets secrets,
  Func<string, string?>? env = null) : IAiVideoGenerationProvider
{
  public const string DefaultBaseUrl = "https://api.minimax.io";
  public const string DefaultModel = "MiniMax-H3";
  public const int DefaultDurationSeconds = 5;
  public const string DefaultResolution = "768P";
  public const string DefaultRatio = "16:9";
  public const int DefaultTimeoutMs = 120_000;
  public static readonly string[] Models = ["MiniMax-H3", "MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max"];
  public static readonly string[] Resolutions = ["480P", "768P", "2K"];
  public static readonly string[] Ratios = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];

  private const string SubmitPath = "/v2/video_generation";
  private static readonly Regex ImageUrlPassThrough = new(@"^(https?://|mm_file:|data:)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex DimensionsRegex = new(@"^(\d+)x(\d+)$", RegexOptions.CultureInvariant);

  private readonly MinimaxVideoOptions config = options ?? new();
  private readonly Func<string, string?> getEnv = env ?? Environment.GetEnvironmentVariable;

  public string Name => "minimax";

  private static string ToImageUrl(VideoGenerateRequest request)
  {
    if (request.ImageString is not null && ImageUrlPassThrough.IsMatch(request.ImageString.Trim()))
      return request.ImageString.Trim();
    var rawBytes = request.ImageBytes ?? MediaVendorHelpers.DecodeBase64Lenient(request.ImageString!);
    var (bytes, mimeType, _) = MediaVendorHelpers.SniffImage(rawBytes);
    return $"data:{mimeType};base64,{Convert.ToBase64String(bytes)}";
  }

  private static string ResolutionBucket(double width, double height)
  {
    double shortEdge = Math.Min(width, height);
    if (shortEdge <= 624) return "480P";
    if (shortEdge <= 1104) return "768P";
    return "2K";
  }

  private static string NearestRatio(double width, double height)
  {
    double target = Math.Log(width / height);
    string best = "16:9";
    double bestDistance = double.PositiveInfinity;
    foreach (var ratio in Ratios)
    {
      var parts = ratio.Split(':');
      double rw = double.Parse(parts[0], CultureInfo.InvariantCulture);
      double rh = double.Parse(parts[1], CultureInfo.InvariantCulture);
      double distance = Math.Abs(Math.Log(rw / rh) - target);
      if (distance < bestDistance)
      {
        best = ratio;
        bestDistance = distance;
      }
    }
    return best;
  }

  private static (double Width, double Height)? ParseDimensions(string raw)
  {
    var match = DimensionsRegex.Match(raw.Trim());
    if (!match.Success) return null;
    double w = double.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
    double h = double.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture);
    return w > 0 && h > 0 ? (w, h) : null;
  }

  private static string? IsoFromUnixSeconds(JsonNode? node)
  {
    if (!SpeechNumberHelpers.TryGetDouble(node, out var seconds) || seconds < 0) return null;
    return MediaVendorHelpers.ToIsoFromUnixSeconds(seconds);
  }

  private static string MapState(string raw) => raw switch
  {
    "queued" => "pending",
    "running" => "processing",
    "succeeded" => "completed",
    "failed" or "cancelled" => "failed",
    _ => throw new InvalidOperationException(
      $"MiniMax API reported an unrecognized task status \"{raw}\" \u2014 the API may have changed."),
  };

  private static long ResolveDuration(VideoGenerateRequest request, string model)
  {
    int minimum = model == "MiniMax-H3-Max" ? 5 : 4;
    if (!request.DurationSeconds.HasValue) return DefaultDurationSeconds;
    if (!double.IsFinite(request.DurationSeconds.Value))
    {
      throw new MinimaxVideoError(
        $"\"durationSeconds\" must be a finite number of seconds (got {SpeechNumberHelpers.FormatJsNumber(request.DurationSeconds.Value)}).",
        400);
    }
    long duration = (long)SpeechNumberHelpers.JsRound(request.DurationSeconds.Value);
    if (duration < minimum || duration > 15)
    {
      throw new MinimaxVideoError(
        $"\"durationSeconds\" must be {minimum}-15 for {model} (got {SpeechNumberHelpers.FormatJsNumber(request.DurationSeconds.Value)}).",
        400);
    }
    return duration;
  }

  private static string ResolveResolution(VideoGenerateRequest request, string model)
  {
    string bucket = DefaultResolution;
    if (request.Resolution is not null)
    {
      var dims = ParseDimensions(request.Resolution)
        ?? throw new MinimaxVideoError($"\"resolution\" must be a \"WxH\" string like \"1920x1080\" (got \"{request.Resolution}\").", 400);
      bucket = ResolutionBucket(dims.Width, dims.Height);
    }
    else if (request.Width.HasValue && request.Height.HasValue)
    {
      if (!double.IsFinite(request.Width.Value) || !double.IsFinite(request.Height.Value))
      {
        throw new MinimaxVideoError(
          $"\"width\"/\"height\" must be finite pixel counts (got {SpeechNumberHelpers.FormatJsNumber(request.Width.Value)}x{SpeechNumberHelpers.FormatJsNumber(request.Height.Value)}).",
          400);
      }
      bucket = ResolutionBucket(request.Width.Value, request.Height.Value);
    }
    if (bucket == "2K" && model != "MiniMax-H3")
      throw new MinimaxVideoError($"\"resolution\" 2K is only available on MiniMax-H3 (model is \"{model}\").", 400);
    if (bucket == "480P" && model == "MiniMax-H3")
      throw new MinimaxVideoError("\"resolution\" 480P is not available on MiniMax-H3 (768P or 2K only).", 400);
    return bucket;
  }

  private static string ResolveRatio(VideoGenerateRequest request, string model)
  {
    if (request.HasImage)
    {
      if (model == "MiniMax-H3-Lite")
      {
        throw new MinimaxVideoError(
          "MiniMax-H3-Lite does not support the adaptive ratio, and image-to-video is always adaptive \u2014 this model cannot do image-to-video.",
          400);
      }
      return "adaptive";
    }
    var dims = request.Resolution is not null
      ? ParseDimensions(request.Resolution)
      : request.Width.HasValue && request.Height.HasValue
        ? (request.Width.Value, request.Height.Value)
        : ((double Width, double Height)?)null;
    return dims.HasValue ? NearestRatio(dims.Value.Width, dims.Value.Height) : DefaultRatio;
  }

  private (string BaseUrl, string ApiKey, string DefaultModel, int TimeoutMs, string? PromptExpansionMode) ResolveConfig()
  {
    var apiKey = config.ApiKey ?? getEnv("MINIMAX_API_KEY");
    if (string.IsNullOrWhiteSpace(apiKey))
      throw secrets.ConfigNotConfiguredError("MINIMAX_API_KEY", "MiniMax video generation");
    var baseUrl = (config.BaseUrl ?? getEnv("MINIMAX_BASE_URL") ?? DefaultBaseUrl).Trim().TrimEnd('/');
    var defaultModel = config.DefaultModel ?? MediaVendorHelpers.EmptyToNull(getEnv("MINIMAX_VIDEO_MODEL")) ?? DefaultModel;
    return (baseUrl, apiKey, defaultModel, config.TimeoutMs ?? DefaultTimeoutMs, config.PromptExpansionMode);
  }

  public Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default) =>
    Generate(VideoGenerateRequest.FromJson(input), cancel);

  public async Task<JsonObject> Generate(VideoGenerateRequest request, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    var model = request.Model ?? cfg.DefaultModel;
    if (!Models.Contains(model, StringComparer.Ordinal))
      throw new MinimaxVideoError($"\"model\" must be one of: {string.Join(", ", Models)} (got \"{model}\").", 400);
    if (cfg.PromptExpansionMode is not null && model != "MiniMax-H3-Max")
    {
      throw new MinimaxVideoError(
        $"promptExpansionMode maps to extra.prompt_expansion_mode, which only MiniMax-H3-Max accepts (model is \"{model}\").",
        400);
    }

    var content = new JsonArray { new JsonObject { ["type"] = "text", ["text"] = request.Prompt } };
    if (request.HasImage)
    {
      content.Add(new JsonObject
      {
        ["type"] = "image_url",
        ["image_url"] = new JsonObject { ["url"] = ToImageUrl(request) },
        ["role"] = "first_frame",
      });
    }

    var body = new JsonObject
    {
      ["model"] = model,
      ["content"] = content,
      ["duration"] = ResolveDuration(request, model),
      ["resolution"] = ResolveResolution(request, model),
      ["ratio"] = ResolveRatio(request, model),
    };
    if (cfg.PromptExpansionMode is not null)
    {
      body["extra"] = new JsonObject { ["prompt_expansion_mode"] = cfg.PromptExpansionMode };
    }

    var data = await CallJsonAsync(cfg, SubmitPath, HttpMethod.Post, body, true, cancel).ConfigureAwait(false);
    var taskId = data["task_id"]?.GetValueKind() == JsonValueKind.String ? data["task_id"]!.ToString() : null;
    if (string.IsNullOrEmpty(taskId))
    {
      var statusMsg = (data["base_resp"] as JsonObject)?["status_msg"]?.ToString();
      throw new MinimaxVideoError(
        $"MiniMax API returned no task_id from POST {SubmitPath}.{(string.IsNullOrEmpty(statusMsg) ? "" : " " + statusMsg)}",
        502);
    }
    if (!MediaVendorHelpers.IsPollablePathTail(taskId))
    {
      throw new MinimaxVideoError(
        $"MiniMax API returned a task id from POST {SubmitPath} that this bond cannot poll back (\"{taskId}\") \u2014 task ids must not contain dot segments (including \"%2e\" spellings), empty segments, \"?\" or \"#\".",
        502);
    }
    return new JsonObject { ["id"] = taskId, ["model"] = model };
  }

  public async Task<JsonObject> GetStatus(string jobId, CancellationToken cancel = default)
  {
    var cfg = ResolveConfig();
    if (!MediaVendorHelpers.IsPollablePathTail(jobId))
    {
      throw new MinimaxVideoError(
        $"\"{jobId}\" is not a valid MiniMax task id \u2014 pass the id exactly as generate() returned it (it must not contain dot segments, empty segments, \"?\" or \"#\").",
        400);
    }
    var data = await CallJsonAsync(
      cfg,
      $"/v2/query/video_generation/{MediaVendorHelpers.EncodePathSegments(jobId)}",
      HttpMethod.Get,
      null,
      false,
      cancel).ConfigureAwait(false);

    var task = data["task"] as JsonObject;
    if (task is null || task["id"]?.GetValueKind() != JsonValueKind.String || task["id"]!.ToString().Length == 0)
    {
      throw new MinimaxVideoError(
        "MiniMax query endpoint returned no task object \u2014 the task id may be unknown, or older than the 7-day query window.",
        502);
    }
    var rawStatus = task["status"]?.GetValueKind() == JsonValueKind.String ? task["status"]!.ToString() : "";
    var state = MapState(rawStatus);
    var completedAt = IsoFromUnixSeconds(task["updated_at"]);
    var status = new JsonObject
    {
      ["id"] = jobId,
      ["status"] = state,
    };
    if (task["model"]?.GetValueKind() == JsonValueKind.String && task["model"]!.ToString() is { Length: > 0 } m)
      status["model"] = m;
    if (IsoFromUnixSeconds(task["created_at"]) is { } createdAt) status["createdAt"] = createdAt;
    if (state is "completed" or "failed" && completedAt is not null) status["completedAt"] = completedAt;

    if (state == "completed")
    {
      var url = (task["content"] as JsonObject)?["url"]?.GetValueKind() == JsonValueKind.String
        ? task["content"]!["url"]!.ToString()
        : null;
      if (string.IsNullOrEmpty(url))
        throw new MinimaxVideoError("MiniMax API reported a succeeded task with no content.url.", 502);
      var videoResult = new JsonObject { ["url"] = url, ["mimeType"] = "video/mp4" };
      if (task["duration"] is { } dur && dur.GetValueKind() == JsonValueKind.Number)
        videoResult["durationSeconds"] = dur.DeepClone();
      status["result"] = videoResult;
    }
    else if (state == "failed")
    {
      var errObj = task["error"] as JsonObject;
      var rawCode = errObj?["code"];
      string? code = rawCode is not null && rawCode.GetValueKind() != JsonValueKind.Null
        ? rawCode.ToString()
        : rawStatus == "cancelled" ? "cancelled" : null;
      var mapped = new JsonObject();
      if (!string.IsNullOrEmpty(code)) mapped["type"] = code;
      mapped["message"] = errObj?["message"]?.GetValueKind() == JsonValueKind.String
        ? errObj["message"]!.ToString()
        : rawStatus == "cancelled"
          ? "The MiniMax video task was cancelled."
          : "MiniMax video generation failed.";
      status["error"] = mapped;
    }
    return status;
  }

  private async Task<JsonObject> CallJsonAsync(
    (string BaseUrl, string ApiKey, string DefaultModel, int TimeoutMs, string? PromptExpansionMode) cfg,
    string path,
    HttpMethod method,
    JsonObject? body,
    bool hasBody,
    CancellationToken cancel)
  {
    var url = cfg.BaseUrl + path;
    using var req = new HttpRequestMessage(method, url);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);
    if (body is not null)
    {
      req.Content = new StringContent(body.ToJsonString(WireFormat.Compact), Encoding.UTF8);
      if (hasBody) req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
    }
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(cfg.TimeoutMs);
    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
    }
    catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
    {
      throw new MinimaxVideoError($"MiniMax request to {url} failed: {ex.Message}", 0, null, ex);
    }
    using (response)
    {
      int status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode)
      {
        string text;
        try { text = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false); }
        catch (Exception) when (!cancel.IsCancellationRequested) { text = ""; }
        string detail = $"HTTP {status}";
        string? code = null;
        try
        {
          var parsed = JsonNode.Parse(text) as JsonObject;
          var errObj = parsed?["error"] as JsonObject;
          var baseResp = parsed?["base_resp"] as JsonObject;
          var message = errObj?["message"]?.GetValueKind() == JsonValueKind.String ? errObj["message"]!.ToString()
            : baseResp?["status_msg"]?.GetValueKind() == JsonValueKind.String ? baseResp["status_msg"]!.ToString()
            : parsed?["message"]?.GetValueKind() == JsonValueKind.String ? parsed["message"]!.ToString()
            : null;
          if (!string.IsNullOrEmpty(message)) detail = message;
          var rawCode = errObj?["code"] ?? errObj?["type"];
          if (rawCode is not null && rawCode.GetValueKind() != JsonValueKind.Null) code = rawCode.ToString();
        }
        catch (JsonException)
        {
          if (text.Length is > 0 and < 300) detail = text;
        }
        throw new MinimaxVideoError($"MiniMax API error ({status}): {detail}", status, code);
      }

      string bodyText;
      try { bodyText = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false); }
      catch (Exception ex) when (!cancel.IsCancellationRequested)
      {
        throw new MinimaxVideoError($"MiniMax API error (502): 2xx response with a non-JSON body (HTTP {status}): {ex.Message}", 502, null, ex);
      }
      try
      {
        return JsonNode.Parse(bodyText) as JsonObject ?? throw new JsonException("Response body was not a JSON object.");
      }
      catch (JsonException ex)
      {
        throw new MinimaxVideoError($"MiniMax API error (502): 2xx response with a non-JSON body (HTTP {status}): {ex.Message}", 502, null, ex);
      }
    }
  }
}

// ─── 9. @molecule/api-ai-embeddings-local ─────────────────────────────────────

public sealed record LocalEmbeddingsOptions(
  string? Model = null,
  string? Pooling = null,
  bool? Normalize = null,
  string? CacheDir = null,
  string? LocalModelPath = null,
  bool? AllowRemoteModels = null,
  double? BatchSize = null,
  double? InferenceThreads = null,
  double? RequestTimeoutMs = null);

public sealed record ResolvedLocalEmbeddingsOptions(
  string Model,
  string Pooling,
  bool Normalize,
  int BatchSize,
  string? CacheDir,
  string? LocalModelPath,
  bool? AllowRemoteModels,
  int InferenceThreads,
  int RequestTimeoutMs);

public interface ILocalEmbeddingsWorker : IAsyncDisposable
{
  Task<JsonNode?> ExtractBatchAsync(string[] batch, ResolvedLocalEmbeddingsOptions config, CancellationToken cancel = default);
}

public delegate Task<ILocalEmbeddingsWorker> LocalEmbeddingsWorkerFactory(
  ResolvedLocalEmbeddingsOptions config,
  CancellationToken cancel);

public sealed class LocalEmbeddings : IModelEmbeddings, IAsyncDisposable
{
  public const string DefaultModel = "Xenova/bge-small-en-v1.5";
  public const int DefaultBatchSize = 32;
  public const int DefaultInferenceThreads = 1;
  public const int DefaultRequestTimeoutMs = 300_000;

  private readonly ResolvedLocalEmbeddingsOptions settings;
  private readonly LocalEmbeddingsWorkerFactory workerFactory;
  private readonly SemaphoreSlim serialGate = new(1, 1);
  private readonly Lock stateGate = new();
  private readonly CancellationTokenSource closeCts = new();
  private ILocalEmbeddingsWorker? activeWorker;
  private Task? stopping = Task.CompletedTask;
  private bool closed;

  public LocalEmbeddings(
    LocalEmbeddingsOptions? options = null,
    LocalEmbeddingsWorkerFactory? workerFactory = null,
    Func<string, string?>? env = null)
  {
    var config = options ?? new();
    var getEnv = env ?? Environment.GetEnvironmentVariable;
    var model = config.Model ?? getEnv("MOL_EMBEDDINGS_LOCAL_MODEL") ?? DefaultModel;
    var pooling = config.Pooling ?? "cls";
    var normalize = config.Normalize ?? true;
    var batchSize = PositiveInteger(config.BatchSize ?? SpeechNumberHelpers.ParseJsNumber(getEnv("MOL_EMBEDDINGS_LOCAL_BATCH_SIZE")), DefaultBatchSize);
    var localModelPath = config.LocalModelPath ?? getEnv("MOL_EMBEDDINGS_LOCAL_MODEL_PATH");
    var cacheDir = config.CacheDir ?? getEnv("MOL_EMBEDDINGS_LOCAL_CACHE_DIR");
    bool? allowRemote = !string.IsNullOrEmpty(localModelPath)
      ? config.AllowRemoteModels ?? false
      : config.AllowRemoteModels;
    var inferenceThreads = PositiveInteger(config.InferenceThreads ?? SpeechNumberHelpers.ParseJsNumber(getEnv("MOL_EMBEDDINGS_LOCAL_THREADS")), DefaultInferenceThreads);
    var requestTimeoutMs = PositiveInteger(config.RequestTimeoutMs ?? SpeechNumberHelpers.ParseJsNumber(getEnv("MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS")), DefaultRequestTimeoutMs);

    settings = new ResolvedLocalEmbeddingsOptions(
      model,
      pooling,
      normalize,
      batchSize,
      cacheDir,
      localModelPath,
      allowRemote,
      inferenceThreads,
      requestTimeoutMs);
    this.workerFactory = workerFactory ?? DefaultWorkerFactory;
  }

  public string Name => "local";
  public ResolvedLocalEmbeddingsOptions Settings => settings;

  private static int PositiveInteger(double value, int fallback) =>
    double.IsFinite(value) && value > 0
      ? (int)Math.Clamp(Math.Floor(value), 1.0, int.MaxValue)
      : fallback;

  private static Task<ILocalEmbeddingsWorker> DefaultWorkerFactory(ResolvedLocalEmbeddingsOptions config, CancellationToken cancel) =>
    Task.FromException<ILocalEmbeddingsWorker>(
      new InvalidOperationException($"No local ONNX embeddings worker runtime is configured for model '{config.Model}'."));

  public static double[][] ValidateBatchOutput(JsonNode? batch)
  {
    if (batch is not JsonArray rows)
      throw new InvalidOperationException("Embedding model output must be a batch of numeric vectors");
    var output = new double[rows.Count][];
    for (int i = 0; i < rows.Count; i++)
    {
      if (rows[i] is not JsonArray row)
        throw new InvalidOperationException("Embedding model output must be a batch of numeric vectors");
      var vec = new double[row.Count];
      for (int j = 0; j < row.Count; j++)
      {
        if (!SpeechNumberHelpers.TryGetDouble(row[j], out var val))
          throw new InvalidOperationException("Embedding model output must be a batch of numeric vectors");
        vec[j] = val;
      }
      output[i] = vec;
    }
    return output;
  }

  public Task<Hosted.EmbeddingResult> EmbedBatch(string input, CancellationToken cancel = default) =>
    EmbedBatch([input], cancel);

  public async Task<Hosted.EmbeddingResult> EmbedBatch(string[] input, CancellationToken cancel = default)
  {
    if (input.Length == 0) return new([], settings.Model, new(0, 0));
    var embeddings = await ExtractAsync(input, cancel).ConfigureAwait(false);
    return new(embeddings, settings.Model, new(0, 0));
  }

  public async Task<double[][]> EmbedDocuments(string[] documents)
  {
    if (documents.Length == 0) return [];
    return await ExtractAsync(documents, CancellationToken.None).ConfigureAwait(false);
  }

  public async Task<double[]> EmbedQuery(string query)
  {
    var vectors = await ExtractAsync([query], CancellationToken.None).ConfigureAwait(false);
    return vectors.Length > 0 ? vectors[0] : [];
  }

  public async Task<double[][]> Embed(string[] input, string model) => (await EmbedBatch(input)).Embeddings;

  public async Task<double[]> Embed(string input, string model) => (await EmbedBatch([input])).Embeddings[0];

  public async Task CloseAsync()
  {
    Task? pendingStop;
    lock (stateGate)
    {
      closed = true;
      if (activeWorker is not null)
      {
        var w = activeWorker;
        activeWorker = null;
        stopping = w.DisposeAsync().AsTask();
      }
      pendingStop = stopping;
    }
    try { closeCts.Cancel(); }
    catch (Exception) { }
    if (pendingStop is not null) await pendingStop.ConfigureAwait(false);
  }

  public ValueTask DisposeAsync() => new(CloseAsync());

  private async Task<double[][]> ExtractAsync(string[] texts, CancellationToken cancel)
  {
    Task? waitStop;
    lock (stateGate)
    {
      if (closed) throw new InvalidOperationException("Local embeddings provider is closed");
      waitStop = stopping;
    }
    if (waitStop is not null) await waitStop.ConfigureAwait(false);
    lock (stateGate)
    {
      if (closed) throw new InvalidOperationException("Local embeddings provider is closed");
    }

    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel, closeCts.Token);
    timeoutCts.CancelAfter(settings.RequestTimeoutMs);
    var token = timeoutCts.Token;

    bool entered = false;
    try
    {
      await serialGate.WaitAsync(token).ConfigureAwait(false);
      entered = true;

      lock (stateGate)
      {
        if (closed) throw new InvalidOperationException("Local embeddings provider is closed");
      }

      var worker = activeWorker;
      if (worker is null)
      {
        worker = await workerFactory(settings, token).ConfigureAwait(false);
        lock (stateGate)
        {
          if (closed)
          {
            _ = worker.DisposeAsync();
            throw new InvalidOperationException("Local embeddings provider is closed");
          }
          activeWorker = worker;
        }
      }

      var vectors = new List<double[]>(texts.Length);
      for (int start = 0; start < texts.Length; start += settings.BatchSize)
      {
        int len = Math.Min(settings.BatchSize, texts.Length - start);
        var slice = new string[len];
        Array.Copy(texts, start, slice, 0, len);
        var raw = await worker.ExtractBatchAsync(slice, settings, token).ConfigureAwait(false);
        vectors.AddRange(ValidateBatchOutput(raw));
      }
      return [.. vectors];
    }
    catch (OperationCanceledException) when (closeCts.IsCancellationRequested)
    {
      throw new InvalidOperationException("Local embeddings provider is closed");
    }
    catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
    {
      TerminateActiveWorker();
      throw new TimeoutException($"Local embeddings request timed out after {settings.RequestTimeoutMs}ms");
    }
    finally
    {
      if (entered) serialGate.Release();
    }
  }

  private void TerminateActiveWorker()
  {
    lock (stateGate)
    {
      if (activeWorker is null) return;
      var w = activeWorker;
      activeWorker = null;
      stopping = w.DisposeAsync().AsTask();
    }
  }
}

// ─── 10. @molecule/api-ai-embeddings-embeddinggemma ───────────────────────────

public sealed record EmbeddingGemmaOptions(
  string? Model = null,
  string? Dtype = null,
  string? Device = null,
  string[]? Modalities = null,
  double? Dimensions = null,
  string? Task = null,
  bool? ApplyPrefixes = null,
  string? CacheDir = null,
  string? LocalModelPath = null,
  bool? AllowRemoteModels = null,
  double? BatchSize = null);

public sealed record ResolvedEmbeddingGemmaOptions(
  string Model,
  string Dtype,
  string Device,
  string[] Modalities,
  int Dimensions,
  string Task,
  bool ApplyPrefixes,
  int BatchSize,
  string? CacheDir,
  string? LocalModelPath,
  bool? AllowRemoteModels);

public sealed record EmbeddingGemmaDecodedAudio(float[] Samples, int SampleRate);

public sealed record EmbeddingGemmaMediaSource(
  byte[]? Bytes = null,
  string? UriOrPath = null,
  string? MimeType = null);

public sealed record EmbeddingGemmaContentInput(
  string? Text = null,
  EmbeddingGemmaMediaSource? Image = null,
  EmbeddingGemmaMediaSource? Audio = null,
  EmbeddingGemmaMediaSource? Video = null);

public interface IEmbeddingGemmaBackend
{
  Task<JsonNode?> EmbedTextsAsync(string[] texts, CancellationToken cancel = default);
  Task<JsonNode?> EmbedMultimodalAsync(string? text, byte[]? imageBytes, float[]? audioSamples, CancellationToken cancel = default);
}

public delegate Task<IEmbeddingGemmaBackend> EmbeddingGemmaBackendFactory(
  ResolvedEmbeddingGemmaOptions settings,
  CancellationToken cancel);

public sealed class EmbeddingGemma : IModelEmbeddings
{
  public const string DefaultModel = "onnx-community/embeddinggemma-2-ONNX";
  public const int DefaultBatchSize = 16;
  public const int AudioSampleRate = 16_000;
  public static readonly int[] MatryoshkaDimensions = [768, 512, 256, 128];
  public static readonly string[] AllowedDtypes = ["fp32", "fp16", "q8", "q4", "q4f16"];
  public static readonly string[] AllowedDevices = ["cpu", "webgpu", "wasm"];
  public static readonly string[] AllowedModalities = ["text", "image", "audio"];

  private static readonly Dictionary<string, string> TaskNames = new(StringComparer.Ordinal)
  {
    ["search"] = "search result",
    ["question-answering"] = "question answering",
    ["fact-checking"] = "fact checking",
    ["code-retrieval"] = "code retrieval",
    ["classification"] = "classification",
    ["clustering"] = "clustering",
    ["similarity"] = "sentence similarity",
  };

  private static readonly HashSet<string> SymmetricTasks = new(StringComparer.Ordinal)
  {
    "classification",
    "clustering",
    "similarity",
  };

  private static readonly Regex HttpUrlRegex = new(@"^https?://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex WavMimeRegex = new(@"^audio/(wav|wave|x-wav|vnd\.wave)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private static readonly HttpClient SharedHttp = new();

  private readonly HttpClient http;
  private readonly ResolvedEmbeddingGemmaOptions settings;
  private readonly EmbeddingGemmaBackendFactory backendFactory;
  private readonly Lock loadGate = new();
  private Task<IEmbeddingGemmaBackend>? loadingTask;

  public EmbeddingGemma(
    HttpClient? client = null,
    EmbeddingGemmaOptions? options = null,
    EmbeddingGemmaBackendFactory? backendFactory = null,
    Func<string, string?>? env = null)
  {
    http = client ?? SharedHttp;
    settings = ResolveSettings(options ?? new(), env ?? Environment.GetEnvironmentVariable);
    this.backendFactory = backendFactory ?? DefaultBackendFactory;
  }

  public string Name => "embeddinggemma";
  public IReadOnlyList<string> Modalities => settings.Modalities;
  public ResolvedEmbeddingGemmaOptions Settings => settings;

  private static Task<IEmbeddingGemmaBackend> DefaultBackendFactory(ResolvedEmbeddingGemmaOptions settings, CancellationToken cancel) =>
    Task.FromException<IEmbeddingGemmaBackend>(
      new InvalidOperationException($"No EmbeddingGemma ONNX backend runtime is configured for model '{settings.Model}'."));

  public static bool IsEmbeddingTask(string value) => TaskNames.ContainsKey(value);

  public static string ApplyTaskPrefix(string text, string task, string inputType)
  {
    if (text.StartsWith("task: ", StringComparison.Ordinal) || text.StartsWith("title: ", StringComparison.Ordinal))
      return text;
    if (inputType == "query" || SymmetricTasks.Contains(task))
      return $"task: {TaskNames[task]} | query: {text}";
    return $"title: none | text: {text}";
  }

  public static double[] TruncateEmbedding(double[] vector, int dimensions)
  {
    if (vector.Length <= dimensions) return vector;
    var head = new double[dimensions];
    double sumSq = 0;
    for (int i = 0; i < dimensions; i++)
    {
      head[i] = vector[i];
      sumSq += head[i] * head[i];
    }
    double norm = Math.Sqrt(sumSq);
    if (norm > 0)
    {
      for (int i = 0; i < dimensions; i++) head[i] /= norm;
    }
    return head;
  }

  public static async Task<byte[]> ReadMediaBytesAsync(HttpClient client, EmbeddingGemmaMediaSource source, CancellationToken cancel = default)
  {
    if (source.Bytes is not null) return source.Bytes;
    var data = source.UriOrPath ?? throw new ArgumentException("Media source requires bytes or a URI/path.");
    if (HttpUrlRegex.IsMatch(data))
    {
      using var response = await client.GetAsync(data, cancel).ConfigureAwait(false);
      if (!response.IsSuccessStatusCode)
      {
        throw new InvalidOperationException(
          $"EmbeddingGemma: fetching media {data} failed with HTTP {(int)response.StatusCode}");
      }
      return await response.Content.ReadAsByteArrayAsync(cancel).ConfigureAwait(false);
    }
    return await File.ReadAllBytesAsync(data, cancel).ConfigureAwait(false);
  }

  public static EmbeddingGemmaDecodedAudio DecodeWav(ReadOnlySpan<byte> bytes)
  {
    if (bytes.Length < 12 ||
        !bytes.Slice(0, 4).SequenceEqual("RIFF"u8) ||
        !bytes.Slice(8, 4).SequenceEqual("WAVE"u8))
    {
      throw new InvalidDataException(
        "EmbeddingGemma: audio must be a WAV file (RIFF/WAVE) in Node \u2014 convert MP3/OGG/etc. to WAV first.");
    }
    ushort format = 0;
    ushort channels = 0;
    uint sampleRate = 0;
    ushort bits = 0;
    int dataStart = -1;
    int dataLength = 0;
    for (long offset = 12; offset + 8 <= bytes.Length;)
    {
      var id = Encoding.ASCII.GetString(bytes.Slice((int)offset, 4));
      uint size = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice((int)offset + 4, 4));
      if (id == "fmt " && offset + 24 <= bytes.Length)
      {
        format = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)offset + 8, 2));
        channels = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)offset + 10, 2));
        sampleRate = BinaryPrimitives.ReadUInt32LittleEndian(bytes.Slice((int)offset + 12, 4));
        bits = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)offset + 22, 2));
        if (format == 0xfffe && size >= 26 && offset + 34 <= bytes.Length)
          format = BinaryPrimitives.ReadUInt16LittleEndian(bytes.Slice((int)offset + 32, 2));
      }
      else if (id == "data")
      {
        dataStart = (int)offset + 8;
        dataLength = (int)Math.Min(size, (uint)(bytes.Length - dataStart));
        break;
      }
      offset += 8 + size + (size % 2);
    }

    bool supported = (format == 1 && bits is 8 or 16 or 24 or 32) || (format == 3 && bits is 32 or 64);
    if (!supported || channels < 1 || sampleRate < 1 || dataStart < 0)
    {
      throw new InvalidDataException(
        $"EmbeddingGemma: unsupported WAV encoding (format {format}, {bits}-bit, {channels} channel(s)) \u2014 use integer PCM or 32-bit float.");
    }

    int bytesPerSample = bits / 8;
    int frameSize = bytesPerSample * channels;
    int frames = dataLength / frameSize;
    var samples = new float[frames];
    for (int frame = 0; frame < frames; frame++)
    {
      double sum = 0;
      for (int ch = 0; ch < channels; ch++)
      {
        int pos = dataStart + frame * frameSize + ch * bytesPerSample;
        if (format == 3)
        {
          sum += bits == 64
            ? BinaryPrimitives.ReadDoubleLittleEndian(bytes.Slice(pos, 8))
            : BinaryPrimitives.ReadSingleLittleEndian(bytes.Slice(pos, 4));
        }
        else
        {
          sum += bits switch
          {
            8 => (bytes[pos] - 128) / 128.0,
            16 => BinaryPrimitives.ReadInt16LittleEndian(bytes.Slice(pos, 2)) / 32768.0,
            24 => (bytes[pos] | (bytes[pos + 1] << 8) | ((sbyte)bytes[pos + 2] << 16)) / 8388608.0,
            _ => BinaryPrimitives.ReadInt32LittleEndian(bytes.Slice(pos, 4)) / 2147483648.0,
          };
        }
      }
      samples[frame] = (float)(sum / channels);
    }
    return new(samples, (int)sampleRate);
  }

  public static float[] Resample(EmbeddingGemmaDecodedAudio audio, int targetRate)
  {
    if (audio.SampleRate == targetRate) return audio.Samples;
    double ratio = audio.SampleRate / (double)targetRate;
    int length = (int)Math.Floor(audio.Samples.Length / ratio);
    var output = new float[length];
    int last = audio.Samples.Length - 1;
    for (int i = 0; i < length; i++)
    {
      double position = i * ratio;
      int index = (int)Math.Floor(position);
      double fraction = position - index;
      float cur = index >= 0 && index < audio.Samples.Length ? audio.Samples[index] : 0f;
      int nextIdx = Math.Min(index + 1, last);
      float next = nextIdx >= 0 && nextIdx < audio.Samples.Length ? audio.Samples[nextIdx] : 0f;
      output[i] = (float)(cur * (1.0 - fraction) + next * fraction);
    }
    return output;
  }

  public static async Task<float[]> LoadAudioAsync(HttpClient client, EmbeddingGemmaMediaSource source, CancellationToken cancel = default)
  {
    if (!string.IsNullOrEmpty(source.MimeType) && !WavMimeRegex.IsMatch(source.MimeType))
    {
      throw new InvalidDataException(
        $"EmbeddingGemma: audio must be WAV in Node (got {source.MimeType}) \u2014 convert it to WAV first.");
    }
    var bytes = await ReadMediaBytesAsync(client, source, cancel).ConfigureAwait(false);
    return Resample(DecodeWav(bytes), AudioSampleRate);
  }

  public static double[][] ValidateOutput(JsonNode? output)
  {
    if (output is not JsonObject obj || !obj.ContainsKey("sentence_embedding"))
      throw new InvalidOperationException("EmbeddingGemma: model output is missing sentence_embedding");
    var tensor = obj["sentence_embedding"];
    if (tensor is not JsonArray rows)
      throw new InvalidOperationException("EmbeddingGemma: sentence_embedding must be a tensor");
    var vectors = new double[rows.Count][];
    for (int i = 0; i < rows.Count; i++)
    {
      if (rows[i] is not JsonArray row)
        throw new InvalidOperationException("EmbeddingGemma: sentence_embedding must contain numeric vectors");
      var vec = new double[row.Count];
      for (int j = 0; j < row.Count; j++)
      {
        if (!SpeechNumberHelpers.TryGetDouble(row[j], out var val))
          throw new InvalidOperationException("EmbeddingGemma: sentence_embedding must contain numeric vectors");
        vec[j] = val;
      }
      vectors[i] = vec;
    }
    return vectors;
  }

  private static string OneOf(string value, string[] allowed, string name)
  {
    if (!allowed.Contains(value, StringComparer.Ordinal))
      throw new ArgumentException($"EmbeddingGemma: {name} must be one of {string.Join(", ", allowed)} (got \"{value}\")");
    return value;
  }

  private static int CheckDimensions(double dimensions)
  {
    if (!double.IsFinite(dimensions) || !double.IsInteger(dimensions) ||
        dimensions < int.MinValue || dimensions > int.MaxValue ||
        !MatryoshkaDimensions.Contains((int)dimensions))
    {
      throw new ArgumentException(
        $"EmbeddingGemma: dimensions must be one of {string.Join(", ", MatryoshkaDimensions)} (got {SpeechNumberHelpers.FormatJsNumber(dimensions)}) \u2014 only these sizes are trained.");
    }
    return (int)dimensions;
  }

  private static ResolvedEmbeddingGemmaOptions ResolveSettings(EmbeddingGemmaOptions config, Func<string, string?> getEnv)
  {
    var modalityList = config.Modalities
      ?? (getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES") ?? "text")
        .Split(',')
        .Select(s => s.Trim())
        .Where(s => s.Length > 0)
        .ToArray();
    foreach (var modality in modalityList)
    {
      if (modality == "video")
      {
        throw new InvalidOperationException(
          "EmbeddingGemma: video is not supported in Node \u2014 Transformers.js decodes video only in a browser. Embed sampled frames as images, or use @molecule/api-ai-embeddings-gemini.");
      }
      OneOf(modality, AllowedModalities, "each modality");
    }
    var modalities = new List<string> { "text" };
    foreach (var m in modalityList)
    {
      if (!modalities.Contains(m, StringComparer.Ordinal)) modalities.Add(m);
    }

    var task = config.Task ?? getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_TASK") ?? "search";
    if (!IsEmbeddingTask(task)) throw new ArgumentException($"EmbeddingGemma: unknown task \"{task}\"");

    double configuredBatch = config.BatchSize ?? SpeechNumberHelpers.ParseJsNumber(getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_BATCH_SIZE"));
    int batchSize = double.IsFinite(configuredBatch) && configuredBatch >= 1
      ? (int)Math.Clamp(Math.Floor(configuredBatch), 1.0, int.MaxValue)
      : DefaultBatchSize;

    double dimRaw = config.Dimensions ?? SpeechNumberHelpers.ParseJsNumber(getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DIMENSIONS") ?? "768");
    var localModelPath = config.LocalModelPath ?? getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL_PATH");
    var cacheDir = config.CacheDir ?? getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_CACHE_DIR");
    bool? allowRemote = !string.IsNullOrEmpty(localModelPath)
      ? config.AllowRemoteModels ?? false
      : config.AllowRemoteModels;

    return new ResolvedEmbeddingGemmaOptions(
      Model: config.Model ?? getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODEL") ?? DefaultModel,
      Dtype: OneOf(config.Dtype ?? getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DTYPE") ?? "q8", AllowedDtypes, "dtype"),
      Device: OneOf(config.Device ?? getEnv("MOL_EMBEDDINGS_EMBEDDINGGEMMA_DEVICE") ?? "cpu", AllowedDevices, "device"),
      Modalities: [.. modalities],
      Dimensions: CheckDimensions(dimRaw),
      Task: task,
      ApplyPrefixes: config.ApplyPrefixes ?? true,
      BatchSize: batchSize,
      CacheDir: cacheDir,
      LocalModelPath: localModelPath,
      AllowRemoteModels: allowRemote);
  }

  private Task<IEmbeddingGemmaBackend> GetLoadedAsync(CancellationToken cancel)
  {
    lock (loadGate)
    {
      if (loadingTask is { IsFaulted: false, IsCanceled: false }) return loadingTask;
      var task = backendFactory(settings, cancel);
      loadingTask = task;
      _ = task.ContinueWith(t =>
      {
        if (!t.IsFaulted && !t.IsCanceled) return;
        lock (loadGate)
        {
          if (ReferenceEquals(loadingTask, task)) loadingTask = null;
        }
      }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
      return task;
    }
  }

  private string Prefix(string text, string task, string inputType) =>
    settings.ApplyPrefixes ? ApplyTaskPrefix(text, task, inputType) : text;

  private double[][] Finish(double[][] vectors, double? dimensions)
  {
    int size = CheckDimensions(dimensions ?? settings.Dimensions);
    return vectors.Select(v => TruncateEmbedding(v, size)).ToArray();
  }

  private async Task<double[][]> EmbedTextsAsync(string[] texts, CancellationToken cancel)
  {
    var backend = await GetLoadedAsync(cancel).ConfigureAwait(false);
    var vectors = new List<double[]>(texts.Length);
    for (int start = 0; start < texts.Length; start += settings.BatchSize)
    {
      int len = Math.Min(settings.BatchSize, texts.Length - start);
      var slice = new string[len];
      Array.Copy(texts, start, slice, 0, len);
      var raw = await backend.EmbedTextsAsync(slice, cancel).ConfigureAwait(false);
      vectors.AddRange(ValidateOutput(raw));
    }
    return [.. vectors];
  }

  private async Task<double[]> EmbedOneAsync(
    EmbeddingGemmaContentInput input,
    string task,
    string inputType,
    CancellationToken cancel)
  {
    if (input.Video is not null)
    {
      throw new InvalidOperationException(
        "EmbeddingGemma: video is not supported in Node (Transformers.js decodes video only in a browser) \u2014 embed sampled frames as images.");
    }
    bool hasImage = input.Image is not null;
    bool hasAudio = input.Audio is not null;
    if (input.Text is null && !hasImage && !hasAudio)
      throw new InvalidOperationException("EmbeddingGemma: an embedContent input needs text, image or audio");
    if (hasImage && !settings.Modalities.Contains("image", StringComparer.Ordinal))
    {
      throw new InvalidOperationException(
        "EmbeddingGemma: image input needs the image encoder \u2014 create the provider with modalities: ['text', 'image'] (or MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES=text,image).");
    }
    if (hasAudio && !settings.Modalities.Contains("audio", StringComparer.Ordinal))
    {
      throw new InvalidOperationException(
        "EmbeddingGemma: audio input needs the audio encoder \u2014 create the provider with modalities: ['text', 'audio'] (or MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES=text,audio).");
    }
    if (!hasImage && !hasAudio)
    {
      var list = await EmbedTextsAsync([Prefix(input.Text ?? "", task, inputType)], cancel).ConfigureAwait(false);
      return list.Length > 0 ? list[0] : [];
    }

    var backend = await GetLoadedAsync(cancel).ConfigureAwait(false);
    byte[]? imageBytes = hasImage ? await ReadMediaBytesAsync(http, input.Image!, cancel).ConfigureAwait(false) : null;
    float[]? audioSamples = hasAudio ? await LoadAudioAsync(http, input.Audio!, cancel).ConfigureAwait(false) : null;
    string? text = null;
    if (input.Text is not null)
    {
      text = input.Text;
      if (hasImage && !text.Contains("<|image|>", StringComparison.Ordinal)) text += " <|image|>";
      if (hasAudio && !text.Contains("<|audio|>", StringComparison.Ordinal)) text += " <|audio|>";
      text = Prefix(text, task, inputType);
    }
    var raw = await backend.EmbedMultimodalAsync(text, imageBytes, audioSamples, cancel).ConfigureAwait(false);
    var parsed = ValidateOutput(raw);
    return parsed.Length > 0 ? parsed[0] : [];
  }

  public Task<Hosted.EmbeddingResult> EmbedBatch(
    string input,
    double? dimensions = null,
    string? task = null,
    string inputType = "document",
    CancellationToken cancel = default) =>
    EmbedBatch([input], dimensions, task, inputType, cancel);

  public async Task<Hosted.EmbeddingResult> EmbedBatch(
    string[] input,
    double? dimensions = null,
    string? task = null,
    string inputType = "document",
    CancellationToken cancel = default)
  {
    if (input.Length == 0) return new([], settings.Model, new(0, 0));
    var resolvedTask = task ?? settings.Task;
    var prefixed = input.Select(t => Prefix(t, resolvedTask, inputType)).ToArray();
    var vectors = await EmbedTextsAsync(prefixed, cancel).ConfigureAwait(false);
    return new(Finish(vectors, dimensions), settings.Model, new(0, 0));
  }

  public async Task<double[]> EmbedQuery(string query)
  {
    var vectors = await EmbedTextsAsync([Prefix(query, settings.Task, "query")], CancellationToken.None).ConfigureAwait(false);
    var finished = Finish([vectors.Length > 0 ? vectors[0] : []], null);
    return finished.Length > 0 ? finished[0] : [];
  }

  public async Task<double[][]> EmbedDocuments(string[] documents)
  {
    if (documents.Length == 0) return [];
    var prefixed = documents.Select(t => Prefix(t, settings.Task, "document")).ToArray();
    var vectors = await EmbedTextsAsync(prefixed, CancellationToken.None).ConfigureAwait(false);
    return Finish(vectors, null);
  }

  public async Task<Hosted.EmbeddingResult> EmbedContent(
    EmbeddingGemmaContentInput[] inputs,
    double? dimensions = null,
    string? task = null,
    string inputType = "document",
    CancellationToken cancel = default)
  {
    var resolvedTask = task ?? settings.Task;
    var vectors = new List<double[]>(inputs.Length);
    foreach (var item in inputs)
    {
      vectors.Add(await EmbedOneAsync(item, resolvedTask, inputType, cancel).ConfigureAwait(false));
    }
    return new(Finish([.. vectors], dimensions), settings.Model, new(0, 0));
  }

  public async Task<double[][]> Embed(string[] input, string model) => (await EmbedBatch(input)).Embeddings;

  public async Task<double[]> Embed(string input, string model) => (await EmbedBatch([input])).Embeddings[0];
}
