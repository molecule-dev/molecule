using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public interface IImageTransform
{
  Task<JsonObject> Transform(byte[] image, JsonArray ops);
  Task<byte[]> Resize(byte[] image, JsonObject options);
  Task<byte[]> Crop(byte[] image, JsonObject options);
  Task<byte[]> ConvertFormat(byte[] image, string format, int? quality = null);
  Task<byte[]> Thumbnail(byte[] image, int size);
  Task<byte[]> Optimize(byte[] image, JsonObject? options = null);
  Task<byte[]> Rotate(byte[] image, JsonObject options);
  Task<byte[]> Flip(byte[] image);
  Task<byte[]> Flop(byte[] image);
  Task<JsonObject> GetMetadata(byte[] image);
}

public sealed partial class Hosted : IScreenshotsProvider, IImageTransform, IWebContentProvider
{
  public async Task<byte[]> Capture(JsonElement source, JsonElement? options = null) => Convert.FromBase64String((await CaptureWithMeta(source, options))["data"]!.ToString());
  public async Task<JsonObject> CaptureWithMeta(JsonElement source, JsonElement? options = null)
  {
    var input = Source(source);
    var body = Pick(input, "html url");
    if (options.HasValue)
    {
      if (options.Value.Deserialize<JsonNode>() is not JsonObject fields) throw Invalid("\"options\" must be an object.");
      double Read(string key, double fallback, int min, int max, bool whole = true)
      {
        if (!fields.TryGetPropertyValue(key, out var value)) return fallback;
        if (value?.GetValueKind() != JsonValueKind.Number || !double.IsFinite(value.Deserialize<double>()) || value.Deserialize<double>() < min || value.Deserialize<double>() > max || whole && !double.IsInteger(value.Deserialize<double>()))
          throw Invalid($"\"options.{key}\" must be {(whole ? "an integer" : "a number")} from {min} to {max}.");
        return value.Deserialize<double>();
      }
      var width = Read("width", 1280, 16, 3840);
      var height = Read("height", 800, 16, 3840);
      var scale = Read("scale", 1, 1, 3, false);
      Read("quality", 100, 1, 100);
      Read("delayMs", 0, 0, 5000);
      if (fields.ContainsKey("fullPage") && fields["fullPage"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid("\"options.fullPage\" must be a boolean.");
      if (fields.ContainsKey("format") && fields["format"]?.ToString() is not ("png" or "jpeg")) throw Invalid("\"options.format\" must be \"png\" or \"jpeg\".");
      if (fields["fullPage"]?.GetValue<bool>() == true) height = 20000;
      if (width * height * scale * scale > 25000000) throw Invalid(FormattableString.Invariant($"The capture is {width}×{height} at scale {scale} — over the 25000000-pixel budget. Reduce the viewport or the scale."));
      body["options"] = fields;
    }
    return (await Post("screenshots", "screenshots/capture", body, 60000)).AsObject();
  }
  public async Task<JsonObject> Transform(byte[] image, JsonArray ops)
  {
    if (image.Length == 0) throw Invalid("The image is empty.");
    if (image.Length > 8388608) throw Large($"The image is {image.Length} bytes; the limit is 8388608.");
    if (ops.Count == 0) throw Invalid("\"ops\" must be a non-empty array of pipeline steps.");
    if (ops.Count > 6) throw Large($"{ops.Count} ops is over the limit of 6.");
    return (await Post("image", "image/transform", new() { ["image"] = Convert.ToBase64String(image), ["ops"] = ops.DeepClone() }, 30000)).AsObject();
  }
  private async Task<byte[]> Single(byte[] image, string op, JsonObject? options = null)
  {
    var item = new JsonObject { ["op"] = op };
    if (options != null) foreach (var (key, value) in options) item[key] = value?.DeepClone();
    var result = await Transform(image, new JsonArray(item));
    return Convert.FromBase64String(result["data"]!.ToString());
  }
  public Task<byte[]> Resize(byte[] image, JsonObject options) => Single(image, "resize", options);
  public Task<byte[]> Crop(byte[] image, JsonObject options) => Single(image, "crop", options);
  public Task<byte[]> ConvertFormat(byte[] image, string format, int? quality = null)
  {
    var options = new JsonObject { ["format"] = format };
    if (quality.HasValue) options["quality"] = quality;
    return Single(image, "convert", options);
  }
  public Task<byte[]> Thumbnail(byte[] image, int size) => Single(image, "thumbnail", new() { ["size"] = size });
  public Task<byte[]> Optimize(byte[] image, JsonObject? options = null) => Single(image, "optimize", options);
  public Task<byte[]> Rotate(byte[] image, JsonObject options) => Single(image, "rotate", options);
  public Task<byte[]> Flip(byte[] image) => Single(image, "flip");
  public Task<byte[]> Flop(byte[] image) => Single(image, "flop");
  Task<JsonObject> IImageTransform.GetMetadata(byte[] image) => throw Invalid("The hosted image service does not serve metadata-only reads — every transform() response carries the final image's width, height, format and bytes.");
  private static JsonObject Source(JsonElement source)
  {
    var input = source.Deserialize<JsonNode>() as JsonObject;
    var url = input?["url"]?.GetValueKind() == JsonValueKind.String ? input["url"]!.ToString() : null;
    var html = input?["html"]?.GetValueKind() == JsonValueKind.String ? input["html"]!.ToString() : null;
    if ((url == null) == (html == null)) throw Invalid("Pass exactly one of \"url\" or \"html\".");
    if (url != null)
    {
      if (url.Length is 0 or > 2048) throw Invalid("\"url\" must be 1-2048 characters.");
      if (!Uri.TryCreate(url, UriKind.Absolute, out var location) || location.Scheme is not ("http" or "https")) throw Invalid("\"url\" must be an absolute http(s) URL.");
    }
    if (html != null)
    {
      if (html == "") throw Invalid("\"html\" must be non-empty text.");
      if (html.Length > 2000000) throw Large($"\"html\" is {html.Length} characters; the limit is 2000000.");
    }
    return input!;
  }
  public Task<JsonElement> Fetch(JsonElement source, JsonElement? options = null) => Content(source, options, true);
  public Task<JsonElement> Extract(JsonElement source, JsonElement? options = null) => Content(source, options, false);
  private async Task<JsonElement> Content(JsonElement source, JsonElement? options, bool fetch)
  {
    var input = Source(source);
    if (input.ContainsKey("baseUrl") && (!Uri.TryCreate(input["baseUrl"]?.ToString(), UriKind.Absolute, out var location) || location.Scheme is not ("http" or "https"))) throw Invalid("\"baseUrl\" must be an absolute http(s) URL.");
    var body = Pick(input, fetch ? "url" : "html baseUrl");
    if (options.HasValue)
    {
      if (options.Value.Deserialize<JsonNode>() is not JsonObject fields) throw Invalid("\"options\" must be an object.");
      if (fields.ContainsKey("mode") && fields["mode"]?.ToString() is not ("raw" or "browser")) throw Invalid("\"options.mode\" must be \"raw\" or \"browser\".");
      if (fields.ContainsKey("format") && fields["format"]?.ToString() is not ("markdown" or "text")) throw Invalid("\"options.format\" must be \"markdown\" or \"text\".");
      if (fields.ContainsKey("includeLinks") && fields["includeLinks"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid("\"options.includeLinks\" must be a boolean.");
      if (fields.ContainsKey("settleMs") && (fields["settleMs"]?.GetValueKind() != JsonValueKind.Number || fields["settleMs"]!.Deserialize<double>() is < 0 or > 5000 || !double.IsInteger(fields["settleMs"]!.Deserialize<double>()))) throw Invalid("\"options.settleMs\" must be an integer from 0 to 5000.");
      body["options"] = Pick(fields, "mode format includeLinks settleMs");
    }
    if (!body.ContainsKey(fetch ? "url" : "html")) throw Invalid("Pass exactly one of \"url\" or \"html\".");
    var result = await Post("web-content", fetch ? "web-content/fetch" : "web-content/extract", body, 60000);
    if (result["content"]?.GetValueKind() != JsonValueKind.String) throw new HostedError("molecule.dev returned no content.", 502, "hostedServices.error.upstreamFailed");
    return JsonSerializer.SerializeToElement(result);
  }
}
