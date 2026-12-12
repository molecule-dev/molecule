using Microsoft.Extensions.Configuration;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IContentClassifier
{
  string Name { get; }
  Task<JsonObject> Check(string content, JsonObject? options = null);
  Task<JsonObject> CheckImage(byte[] image, JsonObject? options = null);
}
public interface IContentModeration : IContentClassifier
{
  Task<JsonObject> Report(JsonObject input);
  Task<JsonObject> GetReports(JsonObject? options = null);
  Task ResolveReport(string reportId, JsonObject resolution);
}
public sealed class ContentModeration(Bonds bonds)
{
  private readonly ProviderAccess<IContentModeration> service = new(bonds, "content-moderation", "Content moderation provider not configured. Bond a content-moderation provider first.");
  private readonly ProviderAccess<IContentClassifier> classifier = new(bonds, "content-classifier", "Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai).", required: false);
  public void SetProvider(IContentModeration value) => service.SetProvider(value);
  public IContentModeration? GetProvider() => service.GetProvider();
  public bool HasProvider() => service.HasProvider();
  public IContentModeration RequireProvider() => service.RequireProvider();
  public void SetClassifier(IContentClassifier value) => classifier.SetProvider(value);
  public IContentClassifier? GetClassifier() => classifier.GetProvider();
  public bool HasClassifier() => classifier.HasProvider();
  public IContentClassifier RequireClassifier() => classifier.RequireProvider();
}
public sealed partial class Hosted : IContentClassifier
{
  public Task<JsonObject> Check(string content, JsonObject? options = null) => Moderate("check", new JsonObject { ["content"] = content }, options);
  public Task<JsonObject> CheckImage(byte[] image, JsonObject? options = null)
  {
    if (image.Length > 4194304) throw Large($"The image is {image.Length} bytes. {Hint("moderation", 413)}");
    return Moderate("check-image", new JsonObject { ["image"] = Convert.ToBase64String(image), ["mimeType"] = options?["mimeType"]?.ToString() ?? "image/jpeg" }, options);
  }
  private async Task<JsonObject> Moderate(string operation, JsonObject body, JsonObject? options)
  {
    if (config["MOLECULE_API_KEY"] is not { Length: > 0 } key) throw new HostedError("MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env.", 401, "hostedServices.error.tokenInvalid");
    if (options?["categories"] is JsonArray { Count: > 0 } wanted) body["categories"] = wanted.DeepClone();
    if (options?.ContainsKey("threshold") == true) body["threshold"] = options["threshold"]?.DeepClone();
    using var deadline = new CancellationTokenSource(timeoutMs ?? 30000);
    try
    {
      using var request = new HttpRequestMessage(HttpMethod.Post, origin + "/moderation/" + operation) { Content = JsonContent.Create(body) };
      request.Headers.Authorization = new("Bearer", key);
      request.Content.Headers.ContentType = new("application/json");
      using var response = await http.SendAsync(request, deadline.Token);
      JsonObject? data = null;
      try { data = JsonNode.Parse(await response.Content.ReadAsStringAsync(deadline.Token)) as JsonObject; } catch (JsonException) { }
      if (!response.IsSuccessStatusCode)
      {
        var status = (int)response.StatusCode;
        var code = KnownError((data?["errorKey"] ?? data?["code"])?.ToString());
        throw new HostedError(Hint("moderation", status) ?? $"The hosted moderation service returned HTTP {status}.", status, code == "broker.error.capacityPaused" ? null : code, RetryDelay(response));
      }
      if (data == null) throw new HostedError("The hosted moderation response must be an object.", 502);
      if (data["flagged"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False) || data["categories"] is not JsonArray) throw new HostedError("The service returned an invalid moderation result.", 502, "hostedServices.error.invalidResponse");
      return data;
    }
    catch (Exception e) when (e is HttpRequestException or OperationCanceledException) { throw new HostedError("The hosted moderation request failed.", 502); }
  }
}
public sealed class OpenAiClassifier(HttpClient http, IConfiguration config, string model = "omni-moderation-latest", int timeoutMs = 30000) : IContentClassifier
{
  public string Name => "openai";
  public Task<JsonObject> Check(string content, JsonObject? options = null) => Moderate(new { type = "text", text = content }, options);
  public Task<JsonObject> CheckImage(byte[] image, JsonObject? options = null) => Moderate(new { type = "image_url", image_url = new { url = $"data:{options?["mimeType"]?.ToString() ?? "image/jpeg"};base64,{Convert.ToBase64String(image)}" } }, options);
  public static JsonObject ToModerationResult(JsonObject entry, JsonObject? options = null)
  {
    var selected = options?["categories"]?.Deserialize<string[]>()?.ToHashSet();
    var threshold = options?["threshold"]?.Deserialize<double>();
    var scores = entry["category_scores"]!.AsObject();
    var flags = entry["categories"]!.AsObject();
    var categories = scores.Where(p => selected is not { Count: > 0 } || selected.Contains(p.Key)).Select(p =>
    {
      if (p.Value?.GetValueKind() != JsonValueKind.Number || p.Value.Deserialize<double>() is not (>= 0 and <= 1)) throw new HostedError("The moderation response has an invalid category score.", 200);
      var score = p.Value.Deserialize<double>();
      return new { category = p.Key, score, flagged = threshold.HasValue ? score >= threshold.Value : flags[p.Key]?.GetValueKind() == JsonValueKind.True };
    }).OrderByDescending(c => c.score).ToArray();
    return new JsonObject { ["flagged"] = categories.Any(c => c.flagged), ["categories"] = JsonSerializer.SerializeToNode(categories) };
  }
  private async Task<JsonObject> Moderate(object input, JsonObject? options)
  {
    if (config["OPENAI_API_KEY"] is not { Length: > 0 } key) throw new HostedError("OPENAI_API_KEY is not set.", 401);
    var root = (config["OPENAI_BASE_URL"] ?? "https://api.openai.com").TrimEnd('/');
    const string failure = "OpenAI moderation request failed.";
    try
    {
      var path = new Uri(root).AbsolutePath.EndsWith("/v1", StringComparison.Ordinal) ? "/moderations" : "/v1/moderations";
      using var request = new HttpRequestMessage(HttpMethod.Post, root + path) { Content = JsonContent.Create(new { model, input = new[] { input } }) };
      request.Headers.Authorization = new("Bearer", key);
      request.Content.Headers.ContentType = new("application/json");
      using var deadline = new CancellationTokenSource(timeoutMs);
      using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
      var status = (int)response.StatusCode;
      if (!response.IsSuccessStatusCode) throw new HostedError(failure, status);
      var data = JsonNode.Parse(await response.Content.ReadAsStringAsync(deadline.Token)) ?? throw new HostedError(failure, 0);
      if (data is not JsonObject obj || obj["results"] is not JsonArray { Count: > 0 } results || results[0] is not JsonObject entry) throw new HostedError("OpenAI moderation returned no result.", status);
      if (entry["category_scores"] is not JsonObject || entry["categories"] is not JsonObject) throw new HostedError("OpenAI moderation returned no scores.", status);
      return ToModerationResult(entry, options);
    }
    catch (Exception e) when (e is JsonException or HttpRequestException or OperationCanceledException or UriFormatException) { throw new HostedError(failure, 0); }
  }
}
