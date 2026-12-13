using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Globalization;
namespace Molecule.Core;

public interface IImageService : IImageGenerator
{
  Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default);
}

public sealed record ImageServiceOptions(string ApiKey, string? BaseUrl = null, string? DefaultModel = null, string DefaultSize = "1024x1024", string? DefaultQuality = null, int MaxRetries = 3);
public abstract class ImageService(HttpClient client, ImageServiceOptions config, bool stability, Func<int, CancellationToken, Task>? delay) : IImageService
{
  protected ImageServiceOptions Options => config;
  public abstract Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default);
  public async Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default)
  {
    var input = new JsonObject { ["prompt"] = request.Prompt, ["size"] = request.Size };
    if (request.Model != null) input["model"] = request.Model;
    var result = await Generate(input, cancel);
    return result["images"]!.AsArray().Select(i => new GeneratedImage(i!["url"]?.ToString(), i["base64"]?.ToString() ?? i["data"]?.ToString(), i["revisedPrompt"]?.ToString())).ToArray();
  }
  protected static void Add(MultipartFormDataContent form, string key, string text)
  {
    var part = new StringContent(text); part.Headers.ContentType = null;
    form.Add(part, key);
  }
  protected static void FilePart(MultipartFormDataContent form, string key, JsonNode input, bool png)
  {
    var part = new ByteArrayContent(input is JsonArray ? input.AsArray().Select(v => v!.GetValue<byte>()).ToArray() : Convert.FromBase64String(input.ToString()));
    part.Headers.ContentType = new(png ? "image/png" : "application/octet-stream"); form.Add(part, key, key + ".png");
  }
  protected async Task<JsonObject> Send(string url, Func<HttpContent> content, CancellationToken cancel)
  {
    int retries = stability ? config.MaxRetries : 3;
    for (int attempt = 0; attempt <= retries; attempt++)
    {
      using var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = content() };
      req.Headers.Authorization = new("Bearer", config.ApiKey);
      if (stability) req.Headers.Accept.ParseAdd("application/json");
      using var response = await client.SendAsync(req, cancel);
      int status = (int)response.StatusCode;
      if (response.IsSuccessStatusCode)
      {
        if (!stability || response.Content.Headers.ContentType?.MediaType == "application/json") return (await response.Content.ReadFromJsonAsync<JsonObject>(cancel))!;
        var binary = new JsonObject { ["data"] = Convert.ToBase64String(await response.Content.ReadAsByteArrayAsync(cancel)) };
        if (response.Headers.TryGetValues("x-seed", out var seeds) && double.TryParse(seeds.FirstOrDefault(), CultureInfo.InvariantCulture, out var seed)) binary["seed"] = seed;
        return binary;
      }
      if (attempt < retries && (status is 429 or 503 or 529 || stability && status is 500 or 502))
      {
        int ms = (int)Math.Min(1000 * Math.Pow(2, attempt), 30000);
        if (response.Headers.TryGetValues("retry-after", out var values) && values.FirstOrDefault() is { Length: > 0 } seconds)
        {
          if (stability && double.TryParse(seconds, CultureInfo.InvariantCulture, out double n)) ms = (int)Math.Clamp(n * 1000, 0, int.MaxValue);
          if (!stability) ms = int.TryParse(System.Text.RegularExpressions.Regex.Match(seconds, @"^\s*[+-]?\d+").Value, out int count) ? Math.Clamp(count, 0, 60) * 1000 : 0;
        }
        await (delay ?? Task.Delay)(ms, cancel);
        continue;
      }
      string text = await response.Content.ReadAsStringAsync(cancel);
      string detail = stability ? response.ReasonPhrase ?? "" : "HTTP " + status;
      try
      {
        var obj = JsonNode.Parse(text) as JsonObject;
        if (stability) detail = obj?["message"]?.ToString() ?? obj?["name"]?.ToString() ?? detail;
        else if ((obj?["error"] as JsonObject)?["message"]?.ToString() is { Length: > 0 } message) detail = message;
      }
      catch (JsonException) { if (!stability && text.Length is > 0 and < 200) detail = text; }
      throw new InvalidOperationException(stability ? $"Stability AI API error ({status}): {detail}" : "OpenAI Images API error: " + detail);
    }
    throw new InvalidOperationException("Stability AI API request failed after retries.");
  }
}

public sealed class OpenAiImages(HttpClient client, ImageServiceOptions options, Func<int, CancellationToken, Task>? delay = null) : ImageService(client, options, false, delay)
{
  readonly string origin = options.BaseUrl ?? "https://api.openai.com";
  static string Normalize(string size, string model)
  {
    bool gpt = model.StartsWith("gpt-image", StringComparison.Ordinal);
    if (!gpt && !model.StartsWith("dall-e-3", StringComparison.Ordinal) || gpt && size == "auto") return size;
    var values = size.Split('x');
    if (values.Length < 2 || !double.TryParse(values[0], CultureInfo.InvariantCulture, out var w) || !double.TryParse(values[1], CultureInfo.InvariantCulture, out var h) || w == 0 || h == 0 || w == h) return "1024x1024";
    string side = gpt ? "1536" : "1792";
    return w > h ? side + "x1024" : "1024x" + side;
  }
  internal static JsonObject Map(JsonObject data, string model)
  {
    JsonArray images = [];
    foreach (var item in data["data"]!.AsArray())
    {
      var image = new JsonObject();
      foreach (var (src, dst) in new[] { ("url", "url"), ("b64_json", "base64"), ("revised_prompt", "revisedPrompt") }) if (item![src]?.ToString() is { Length: > 0 } value) image[dst] = value;
      images.Add(image);
    }
    return new JsonObject { ["model"] = model, ["images"] = images };
  }
  public override async Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default)
  {
    string model = input["model"]?.ToString() ?? Options.DefaultModel ?? "gpt-image-1";
    var body = new JsonObject { ["model"] = model, ["prompt"] = input["prompt"]!.ToString(), ["n"] = input["n"]?.DeepClone() ?? 1, ["size"] = Normalize(input["size"]?.ToString() ?? Options.DefaultSize, model) };
    if (model.StartsWith("gpt-image", StringComparison.Ordinal)) body["output_format"] = "png";
    else if (input["responseFormat"]?.ToString() == "base64") body["response_format"] = "b64_json";
    var quality = input["quality"]?.ToString() is { Length: > 0 } value ? value : Options.DefaultQuality;
    if (!string.IsNullOrEmpty(quality)) body["quality"] = quality;
    HttpContent Content() { var content = JsonContent.Create(body); content.Headers.ContentType = new("application/json"); return content; }
    return Map(await Send(origin + "/v1/images/generations", Content, cancel), model);
  }
  public async Task<JsonObject> Edit(JsonObject input, CancellationToken cancel = default)
  {
    string model = input["model"]?.ToString() ?? Options.DefaultModel ?? "gpt-image-1";
    HttpContent Content()
    {
      var form = new MultipartFormDataContent();
      Add(form, "model", model); Add(form, "prompt", input["prompt"]!.ToString());
      if (input["n"] != null) Add(form, "n", input["n"]!.ToString());
      if (input["size"]?.ToString() is { Length: > 0 } size) Add(form, "size", size);
      FilePart(form, "image", input["image"]!, true);
      if (input["mask"] is { } mask && mask.ToString().Length > 0) FilePart(form, "mask", mask, true);
      return form;
    }
    return Map(await Send(origin + "/v1/images/edits", Content, cancel), model);
  }
}

public sealed class StabilityImages : ImageService
{
  readonly string origin, defaultModel;
  public StabilityImages(HttpClient client, ImageServiceOptions options, Func<int, CancellationToken, Task>? delay = null) : base(client, options, true, delay)
  {
    if (options.ApiKey.Length == 0) throw new InvalidOperationException("Stability AI API key is required. Set STABILITY_API_KEY or pass apiKey in config.");
    origin = (options.BaseUrl ?? "https://api.stability.ai") + "/v2beta/stable-image/";
    defaultModel = options.DefaultModel ?? "sd3.5-large";
  }
  static string Ratio(double width, double height)
  {
    (string Name, double Value)[] supported = [("1:1", 1), ("16:9", 16d / 9), ("9:16", 9d / 16), ("21:9", 21d / 9), ("9:21", 9d / 21), ("2:3", 2d / 3), ("3:2", 3d / 2), ("4:5", 4d / 5), ("5:4", 5d / 4)];
    return supported.MinBy(s => Math.Abs(s.Value - width / height)).Name;
  }
  public override Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default) => Run(input, "generate", cancel);
  public Task<JsonObject> ImageToImage(JsonObject input, CancellationToken cancel = default) => Run(input, "imageToImage", cancel);
  public Task<JsonObject> Upscale(JsonObject input, CancellationToken cancel = default) => Run(input, "upscale", cancel);
  async Task<JsonObject> Run(JsonObject input, string operation, CancellationToken cancel)
  {
    bool upscale = operation == "upscale", transform = operation == "imageToImage";
    var model = upscale ? "upscale-conservative" : input["model"]?.ToString() ?? defaultModel;
    var sd = model is "sd3.5-large" or "sd3.5-large-turbo" or "sd3.5-medium" or "sd3-large" or "sd3-large-turbo" or "sd3-medium";
    var endpoint = origin + (upscale ? "upscale/conservative" : "generate/" + (!transform && model is "ultra" or "core" ? model : "sd3"));
    var format = input["outputFormat"]?.ToString() ?? "png";
    int count = upscale ? 1 : input["count"]?.GetValue<int>() ?? 1;
    JsonArray images = [];
    for (int i = 0; i < count; i++)
    {
      HttpContent Content()
      {
        var form = new MultipartFormDataContent();
        void Optional(string key, string? name = null) { if (input[key]?.ToString() is { Length: > 0 } value) Add(form, name ?? key, value); }
        void Dimensions()
        {
          foreach (var key in new[] { "width", "height" }) if (input[key]?.Deserialize<double>() is { } n && n != 0) Optional(key);
        }
        if (upscale) { FilePart(form, "image", input["image"]!, false); Optional("prompt"); Dimensions(); }
        else
        {
          Add(form, "prompt", input["prompt"]!.ToString());
          if (transform)
          {
            Add(form, "mode", "image-to-image"); FilePart(form, "image", input["image"]!, false);
            if (sd) Add(form, "model", model);
            Optional("strength"); Optional("negativePrompt", "negative_prompt");
          }
          else
          {
            Optional("negativePrompt", "negative_prompt");
            if (sd) Add(form, "model", model);
            if (input["aspectRatio"]?.ToString() is { Length: > 0 } ratio) Add(form, "aspect_ratio", ratio);
            else if (input["width"] != null || input["height"] != null)
            {
              if (model is "core" or "ultra") Add(form, "aspect_ratio", Ratio(input["width"]?.Deserialize<double>() ?? 1024, input["height"]?.Deserialize<double>() ?? 1024));
              else Dimensions();
            }
          }
          if (input["seed"] != null) Add(form, "seed", (input["seed"]!.Deserialize<long>() + i).ToString(CultureInfo.InvariantCulture));
          if (!transform) { Optional("guidanceScale", "cfg_scale"); if (sd) Optional("steps"); else Optional("stylePreset", "style_preset"); }
        }
        Add(form, "output_format", format);
        return form;
      }
      var reply = await Send(endpoint, Content, cancel);
      var image = new JsonObject { ["mimeType"] = "image/" + format };
      if (reply["image"]?.ToString() is { Length: > 0 } encoded) { image["base64"] = encoded; image["data"] = encoded; }
      else if (reply["data"] != null) image["data"] = reply["data"]!.ToString();
      else throw new InvalidOperationException("Stability AI returned an unexpected response format.");
      if (reply.ContainsKey("seed")) image["seed"] = reply["seed"]?.DeepClone();
      images.Add(image);
    }
    return new JsonObject { ["images"] = images, ["model"] = model };
  }
}
