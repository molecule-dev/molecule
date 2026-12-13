using Microsoft.Extensions.Configuration;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class HostedError(string message, int status, string? errorKey = null, double? retryAfterSeconds = null) : Exception(message)
{
  public int Status => status;
  public string? ErrorKey => errorKey;
  public double? RetryAfterSeconds => retryAfterSeconds;
}
public interface IWebSearch
{
  Task<JsonObject> Search(string query, JsonObject? options = null, CancellationToken cancel = default);
}
public interface ISpeech
{
  Task<(byte[] Audio, string ContentType)> Synthesize(JsonObject input, CancellationToken cancel = default) => throw new NotSupportedException("The selected speech provider does not support synthesis.");
  Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default) => throw new NotSupportedException("The selected speech provider does not support transcription.");
}
public sealed partial class Hosted(HttpClient http, IConfiguration config, int? timeoutMs = null) : IDecisions, IGeolocationProvider, IWebSearch, ISpeech, IImageService
{
  public string Name => "molecule";
  public const string DefaultUrl = "https://api.molecule.dev/api/v1/services";
  private static readonly JsonObject Hints = JsonNode.Parse(typeof(Hosted).Assembly.GetManifestResourceStream("Molecule.HostedHints.json")!)!.AsObject();
  private static string? Hint(string service, int code) => Hints[service]?[code.ToString()]?.ToString();
  private static HostedError Invalid(string message) => new(message, 400, "hostedServices.error.invalidInput");
  private static HostedError Large(string message) => new(message, 413, "hostedServices.error.inputTooLarge");
  private readonly string origin = ResolveUrl(config["MOLECULE_SERVICES_URL"] ?? DefaultUrl);
  private static string ResolveUrl(string url)
  {
    var trimmed = url.TrimEnd('/');
    if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)) throw new ArgumentException($"Invalid MOLECULE_SERVICES_URL \"{url}\" — it must be an absolute https URL (default {DefaultUrl}).");
    if (uri.Scheme == "https") return trimmed;
    if (uri.Scheme == "http")
    {
      if (uri.IsLoopback || uri.Host.EndsWith(".docker.internal", StringComparison.OrdinalIgnoreCase)) return trimmed;
      if (IPAddress.TryParse(uri.Host, out var ip) && ip.GetAddressBytes() is [10, _, _, _] or [172, >= 16 and <= 31, _, _] or [192, 168, _, _]) return trimmed;
    }
    throw new ArgumentException($"MOLECULE_SERVICES_URL \"{url}\" must use https: the project API key is sent as a Bearer token on every request and must not cross the public internet in cleartext. Point it at {DefaultUrl} or a private https endpoint; only loopback and private-network (RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app reaching its own platform.");
  }
  private static JsonObject Pick(JsonObject? input, string keys, bool truthy = false)
  {
    var output = new JsonObject();
    foreach (var key in keys.Split(' ')) if (input != null && input.TryGetPropertyValue(key, out var value) && (!truthy || value != null && value.ToString().Length > 0 && value.GetValueKind() != JsonValueKind.False && !(value.GetValueKind() == JsonValueKind.Number && value.Deserialize<double>() == 0))) output[key] = value?.DeepClone();
    return output;
  }
  private async Task<JsonNode> Post(string service, string operation, JsonObject body, int timeout, CancellationToken cancel = default)
  {
    var key = config["MOLECULE_API_KEY"];
    if (string.IsNullOrEmpty(key)) throw new HostedError("MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env.", 401, "hostedServices.error.tokenInvalid");
    using var request = new HttpRequestMessage(HttpMethod.Post, origin + "/" + operation) { Content = JsonContent.Create(body) };
    request.Headers.Authorization = new("Bearer", key);
    request.Content.Headers.ContentType = new("application/json");
    using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timer.CancelAfter(timeoutMs ?? timeout);
    using var response = await http.SendAsync(request, timer.Token);
    int status = (int)response.StatusCode;
    var text = await response.Content.ReadAsStringAsync(timer.Token);
    JsonNode data;
    try { data = JsonNode.Parse(text == "" ? "{}" : text) ?? new JsonObject(); }
    catch (JsonException) { throw new HostedError($"molecule.dev returned {status} with a non-JSON body.", status); }
    if (!response.IsSuccessStatusCode)
    {
      var hint = Hint(service, status);
      var error = (data as JsonObject)?["error"]?.ToString() ?? "error";
      throw new HostedError($"molecule.dev {operation} failed ({status}): {error}" + (hint == null ? "" : " " + hint), status, (data as JsonObject)?["errorKey"]?.ToString());
    }
    return data;
  }
  public async Task<JsonObject> Decide(JsonObject input, CancellationToken cancel = default)
  {
    var count = (input["questions"] as JsonObject)?.Count ?? 0;
    if (count == 0) throw Invalid("\"questions\" must be a non-empty object keyed by question id.");
    if (count > 10) throw Large($"{count} questions is over the limit of 10. {Hint("ai-decisions", 413)}");
    if (input["state"]?.GetValueKind() == JsonValueKind.String && input["state"]!.ToString().Length is > 100000 and var length) throw Large($"The state is {length} characters; the limit is 100000.");
    return (await Post("ai-decisions", "ai-decisions/decide", Pick(input, "state questions images minConfidence"), 30000, cancel)).AsObject();
  }
  public async Task<JsonObject> Search(string query, JsonObject? options = null, CancellationToken cancel = default)
  {
    if (query.Length > 400) throw Large($"The query is {query.Length} characters. {Hint("web-search", 413)}");
    var body = Pick(options, "country searchLang", true);
    body["query"] = query;
    if (options?.ContainsKey("count") == true) body["count"] = options["count"]?.DeepClone();
    return (await Post("web-search", "web-search/search", body, 15000, cancel)).AsObject();
  }
  public async Task<JsonElement[]> Geocode(string address)
  {
    if (string.IsNullOrWhiteSpace(address)) throw Invalid("The address must be non-empty text.");
    if (address.Length > 300) throw Large($"The address is {address.Length} characters. {Hint("geolocation", 413)}");
    return (await Post("geolocation", "geocoding/geocode", new() { ["address"] = address }, 15000)).Deserialize<JsonElement[]>()!;
  }
  public async Task<JsonElement[]> ReverseGeocode(double lat, double lng)
  {
    if (!double.IsFinite(lat) || Math.Abs(lat) > 90) throw Invalid("\"lat\" must be a number between -90 and 90.");
    if (!double.IsFinite(lng) || Math.Abs(lng) > 180) throw Invalid("\"lng\" must be a number between -180 and 180.");
    return (await Post("geolocation", "geocoding/reverse", new() { ["lat"] = lat, ["lng"] = lng }, 15000)).Deserialize<JsonElement[]>()!;
  }
  public double Distance(JsonElement from, JsonElement to, JsonElement? unit = null) => GeoDistance(from, to, unit);
  internal static double GeoDistance(JsonElement from, JsonElement to, JsonElement? unit)
  {
    static double Rad(double degrees) => degrees * Math.PI / 180;
    double a = from.GetProperty("lat").GetDouble(), b = to.GetProperty("lat").GetDouble();
    double dy = Math.Sin(Rad(b - a) / 2), dx = Math.Sin(Rad(to.GetProperty("lng").GetDouble() - from.GetProperty("lng").GetDouble()) / 2);
    var h = dy * dy + Math.Cos(Rad(a)) * Math.Cos(Rad(b)) * dx * dx;
    return 6371 * 2 * Math.Atan2(Math.Sqrt(h), Math.Sqrt(1 - h)) * (unit?.ToString() == "mi" ? 0.621371 : 1);
  }
  public async Task<(byte[] Audio, string ContentType)> Synthesize(JsonObject input, CancellationToken cancel = default)
  {
    var body = Pick(input, "speed responseFormat", true);
    body["input"] = input["input"]?.DeepClone();
    body["voice"] = input["voice"]?.ToString() ?? "alloy";
    body["model"] = input["model"]?.ToString() ?? "tts-1";
    var result = await Post("ai-speech", "speech/synthesize", body, 120000, cancel);
    return (Convert.FromBase64String(result["audio"]!.ToString()), result["contentType"]!.ToString());
  }
  public async Task<JsonObject> Transcribe(byte[] audio, JsonObject? options = null, CancellationToken cancel = default)
  {
    if (audio.Length > 12582912) throw Large($"The audio is {audio.Length} bytes; the hosted service accepts at most 12582912. {Hint("ai-speech", 413)}");
    var body = Pick(options, "filename model language prompt", true);
    body["audio"] = Convert.ToBase64String(audio);
    return (await Post("ai-speech", "speech/transcribe", body, 120000, cancel)).AsObject();
  }
  public async Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default)
  {
    var body = new JsonObject { ["prompt"] = request.Prompt, ["size"] = request.Size };
    if (request.Model != null) body["model"] = request.Model;
    return (await Generate(body, cancel))["images"]!.Deserialize<GeneratedImage[]>(JsonSerializerOptions.Web)!;
  }
  public async Task<JsonObject> Generate(JsonObject input, CancellationToken cancel = default)
  {
    if (input["prompt"]?.GetValueKind() != JsonValueKind.String || string.IsNullOrWhiteSpace(input["prompt"]!.ToString())) throw new HostedError("The prompt must be non-empty text.", 400);
    if (input["prompt"]!.ToString().Length is > 2000 and var length) throw Large($"The prompt is {length} characters. {Hint("ai-image-generation", 413)}");
    if (input.ContainsKey("n") && (input["n"]?.GetValueKind() != JsonValueKind.Number || input["n"]!.Deserialize<double>() is < 1 or > 4 || !double.IsInteger(input["n"]!.Deserialize<double>()))) throw Invalid("\"n\" must be an integer from 1 to 4.");
    void Allowed(string field, string[] options)
    {
      if (input.ContainsKey(field) && !options.Contains(input[field]?.ToString())) throw Invalid($"\"{field}\" must be one of: {string.Join(", ", options)}" + (field == "quality" ? " — \"auto\" is not served because it has no published per-image price." : "."));
    }
    Allowed("model", ["gpt-image-1.5", "gpt-image-1", "gpt-image-1-mini"]);
    Allowed("size", ["1024x1024", "1024x1536", "1536x1024"]);
    Allowed("quality", ["low", "medium", "high"]);
    var result = (await Post("ai-image-generation", "image-generation/generate", Pick(input, "prompt n model size quality"), 120000, cancel)).AsObject();
    if (result["images"] is not JsonArray images) throw new HostedError("molecule.dev returned a malformed image-generation response.", 502);
    result["images"] = new JsonArray(images.Select(image => (JsonNode)Pick(image!.AsObject(), "base64 revisedPrompt seed")).ToArray());
    return result;
  }
}
