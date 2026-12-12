using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed partial class Hosted : ILanguageTranslation
{
  long charactersSent;
  public Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default) => Task.FromResult(GetSupportedLanguages());
  public Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default) => Task.FromResult(GetUsage());
  public JsonArray GetSupportedLanguages() => LanguageTranslation.LanguagesCopy();
  public (long CharacterCount, double CharacterLimit) GetUsage() => (Interlocked.Read(ref charactersSent), double.PositiveInfinity);
  public async Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default)
  {
    string? key = config["MOLECULE_API_KEY"];
    if (string.IsNullOrEmpty(key)) throw new GenerationException("MOLECULE_API_KEY is not set — create a project key with `mlcl apikey create` and put it in .env.", "aiTranslationMolecule.error.missingKey");
    var body = Pick(input, "text targetLang");
    foreach (var field in new[] { "sourceLang", "context" }) if (input[field]?.ToString() is { Length: > 0 } value) body[field] = value;
    if (input["protect"] is JsonArray { Count: > 0 } protect) body["protect"] = protect.DeepClone();
    using var req = new HttpRequestMessage(HttpMethod.Post, origin + "/translation/translate") { Content = JsonContent.Create(body) };
    req.Headers.Authorization = new("Bearer", key);
    req.Content.Headers.ContentType = new("application/json");
    using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timer.CancelAfter(timeoutMs ?? 120000);
    using var response = await http.SendAsync(req, timer.Token);
    var content = await response.Content.ReadAsStringAsync(timer.Token);
    if (!response.IsSuccessStatusCode)
    {
      JsonObject? error = null;
      try { error = JsonNode.Parse(content) as JsonObject; } catch (JsonException) { }
      var detail = error?["error"]?.ToString() ?? (content == "" ? "no details" : content[..Math.Min(200, content.Length)]);
      int status = (int)response.StatusCode;
      throw new HostedError($"molecule.dev translation error ({status}): {detail}", status, error?["errorKey"]?.ToString());
    }
    var length = input["text"] is JsonArray texts ? texts.Sum(s => (long)s!.ToString().Length) : input["text"]!.ToString().Length;
    Interlocked.Add(ref charactersSent, length);
    return JsonNode.Parse(content)!.AsObject();
  }
}
