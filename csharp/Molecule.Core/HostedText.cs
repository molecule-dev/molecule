using System.Net.Http.Json;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public interface IOcr
{
  string Name => "ocr";
  Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null);
}
public interface ISummarizer
{
  Task<JsonObject> Summarize(JsonObject input, CancellationToken cancel = default);
}

public sealed partial class Hosted : IDocumentTextProvider, IOcr, ISummarizer, IModelEmbeddings
{
  private static string? KnownError(string? value) => value is "hostedServices.error.invalidInput" or "hostedServices.error.inputTooLarge" or "hostedServices.error.tokenInvalid" or "hostedServices.error.invalidResponse" or "broker.error.capacityPaused" or "broker.error.budgetExceeded" or "broker.error.rateLimited" or "broker.error.disabled" or "broker.error.scopeInsufficient" ? value : null;
  private static double? RetryDelay(HttpResponseMessage response)
  {
    if (!response.Headers.TryGetValues("retry-after", out var values)) return null;
    var value = values.FirstOrDefault();
    if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds))
      return double.IsFinite(seconds) && seconds >= 0 ? Math.Ceiling(seconds) : null;
    return DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var then) ? Math.Ceiling(Math.Max(0, (then - DateTimeOffset.UtcNow).TotalSeconds)) : null;
  }
  private string Credential(string service)
  {
    var uri = new Uri(origin);
    if (uri.UserInfo != "" || uri.Query != "" || uri.Fragment != "") throw new ArgumentException("An HTTP(S) base URL without credentials or a query is required");
    if (config["MOLECULE_API_KEY"] is not { Length: > 0 } key) throw new HostedError($"Set MOLECULE_API_KEY to use hosted {service}.", 401, "hostedServices.error.tokenInvalid");
    return key;
  }
  private async Task<JsonObject> Bounded(string package, string service, string operation, JsonObject body, CancellationToken cancel = default)
  {
    using var request = new HttpRequestMessage(HttpMethod.Post, origin + "/" + service + "/" + operation) { Content = JsonContent.Create(body) };
    request.Headers.Authorization = new("Bearer", Credential(service));
    request.Content.Headers.ContentType = new("application/json");
    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    deadline.CancelAfter(timeoutMs ?? 60000);
    try
    {
      using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
      var limit = response.IsSuccessStatusCode ? (service == "embeddings" ? 64000000 : 8388608) : 8192;
      JsonNode? data = null;
      try
      {
        await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
        await using var memory = new MemoryStream();
        var buffer = new byte[8192];
        int read;
        while ((read = await stream.ReadAsync(buffer, deadline.Token)) > 0)
        {
          if (memory.Length + read > limit) throw new InvalidDataException();
          memory.Write(buffer, 0, read);
        }
        data = JsonNode.Parse(memory.GetBuffer().AsSpan(0, (int)memory.Length));
      }
      catch (Exception e) when (!response.IsSuccessStatusCode && e is JsonException or IOException or InvalidDataException) {/* Preserve upstream status without copying untrusted error text. */}
      if (!response.IsSuccessStatusCode)
      {
        int status = (int)response.StatusCode;
        var obj = data as JsonObject;
        var code = KnownError(obj?["errorKey"]?.ToString()) ?? KnownError(obj?["code"]?.ToString());
        throw new HostedError(Hint(package, status) ?? $"The hosted {service} service returned HTTP {status}.", status, code, RetryDelay(response));
      }
      return data as JsonObject ?? throw new HostedError($"The hosted {service} response must be an object.", 502, "hostedServices.error.upstreamFailed");
    }
    catch (Exception e) when (!cancel.IsCancellationRequested && e is HttpRequestException or OperationCanceledException or IOException or InvalidDataException or JsonException)
    {
      throw new HostedError($"The hosted {service} service returned HTTP 502.", 502);
    }
  }
  public async Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null)
  {
    if (data.Length > 8388608) throw Large($"The image is {data.Length} bytes. {Hint("ocr", 413)}");
    var body = new JsonObject { ["image"] = Convert.ToBase64String(data), ["mimeType"] = mimeType };
    if (!string.IsNullOrEmpty(language)) body["language"] = language;
    var result = await Bounded("ocr", "ocr", "recognize", body);
    if (result["text"]?.GetValueKind() != JsonValueKind.String || result["pages"] is not JsonArray) throw new HostedError("The service returned an invalid OCR result.", 502, "hostedServices.error.invalidResponse");
    return result;
  }
  private static bool Whole(JsonNode? n) => n?.GetValueKind() == JsonValueKind.Number && double.IsInteger(n.Deserialize<double>());
  async Task<JsonElement> IDocumentTextProvider.Extract(JsonElement input, JsonElement? options)
  {
    if (input.ValueKind != JsonValueKind.Object || !input.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.String || !data.TryGetBytesFromBase64(out var bytes) || bytes.Length == 0) throw Invalid("\"data\" must be non-empty PDF bytes.");
    if (bytes.Length > 8388608) throw Large($"The document is {bytes.Length} bytes; the limit is 8388608.");
    var body = new JsonObject { ["pdf"] = Convert.ToBase64String(bytes) };
    var opt = new JsonObject();
    if (input.TryGetProperty("password", out var password))
    {
      if (password.ValueKind != JsonValueKind.String || password.ToString() == "") throw Invalid("\"password\" must be non-empty text when given.");
      if (password.ToString().Length > 256) throw Invalid($"\"password\" is {password.ToString().Length} characters; the limit is 256.");
      opt["password"] = password.ToString();
    }
    if (options.HasValue)
    {
      if (options.Value.Deserialize<JsonNode>() is not JsonObject fields) throw Invalid("\"options\" must be an object.");
      if (fields.ContainsKey("maxPages") && (!Whole(fields["maxPages"]) || fields["maxPages"]!.Deserialize<double>() is < 1 or > 500)) throw Invalid("\"options.maxPages\" must be an integer from 1 to 500.");
      if (fields.ContainsKey("includePages") && fields["includePages"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid("\"options.includePages\" must be a boolean.");
      foreach (var pair in Pick(fields, "maxPages includePages")) opt[pair.Key] = pair.Value?.DeepClone();
    }
    if (opt.Count > 0) body["options"] = opt;
    var result = await Bounded("document-text", "pdf", "to-text", body);
    if (result["text"]?.GetValueKind() != JsonValueKind.String || !Whole(result["pageCount"])) throw new HostedError("The service returned no extracted text.", 502, "hostedServices.error.upstreamFailed");
    return JsonSerializer.SerializeToElement(result);
  }
  public async Task<JsonObject> Summarize(JsonObject input, CancellationToken cancel = default)
  {
    if (input["text"]?.GetValueKind() != JsonValueKind.String || input["text"]!.ToString() == "") throw Invalid("\"text\" must be non-empty text.");
    int length = input["text"]!.ToString().Length;
    if (length > 100000) throw Large($"The text is {length} characters; the limit is 100000. {Hint("ai-summarization", 413)}");
    foreach (var (key, max) in new[] { ("maxWords", 500), ("maxLength", 1000), ("sentences", 10), ("attempts", 5) })
    {
      if (!input.ContainsKey(key)) continue;
      if (!Whole(input[key])) throw Invalid($"\"{key}\" must be an integer.");
      var value = input[key]!.Deserialize<double>();
      if (value < 1 || value > max) throw Invalid($"\"{key}\" must be between 1 and {max}.");
    }
    if (input.ContainsKey("focus") && (input["focus"]?.GetValueKind() != JsonValueKind.String || input["focus"]!.ToString().Length > 2000)) throw Invalid("\"focus\" must be text of up to 2000 characters.");
    if (input.ContainsKey("format") && input["format"]?.ToString() is not ("paragraph" or "bullets" or "tldr")) throw Invalid("\"format\" must be one of: paragraph, bullets, tldr.");
    var result = await Bounded("ai-summarization", "summarization", "summarize", Pick(input, "text maxLength maxWords sentences attempts format focus"), cancel);
    if (result["summary"]?.GetValueKind() != JsonValueKind.String) throw new HostedError("The service returned no summary text.", 502, "hostedServices.error.invalidResponse");
    return result;
  }
  public sealed record Usage(double PromptTokens, double TotalTokens);
  public sealed record EmbeddingResult(double[][] Embeddings, string Model, Usage Usage);
  public async Task<EmbeddingResult> EmbedBatch(string[] input, string model = "text-embedding-3-small", int? dimensions = null)
  {
    Credential("embeddings");
    List<List<string>> batches = [];
    int chars = 0;
    foreach (var text in input)
    {
      if (text.Length > 32000) throw Large($"One input is {text.Length} characters; the hosted service accepts at most 32000 per input. Split long documents into chunks before embedding.");
      if (batches.Count == 0 || batches[^1].Count >= 256 || chars + text.Length > 400000) { batches.Add([]); chars = 0; }
      batches[^1].Add(text);
      chars += text.Length;
    }
    List<double[]> vectors = [];
    double prompt = 0, total = 0;
    string served = model;
    static double Tokens(JsonNode? n) => Whole(n) ? Math.Max(0, n!.Deserialize<double>()) : 0;
    foreach (var batch in batches)
    {
      var body = new JsonObject { ["input"] = JsonSerializer.SerializeToNode(batch), ["model"] = model };
      if (dimensions is not null and not 0) body["dimensions"] = dimensions;
      var part = await Bounded("ai-embeddings", "embeddings", "embed", body);
      if (part["embeddings"] is not JsonArray list || list.Count != batch.Count || list.Any(x => x is not JsonArray a || a.Count == 0 || a.Any(v => v?.GetValueKind() != JsonValueKind.Number || !double.IsFinite(v.Deserialize<double>()))))
        throw new HostedError("The hosted embeddings response contained invalid vectors.", 502, "hostedServices.error.invalidResponse");
      vectors.AddRange(list.Deserialize<double[][]>()!);
      served = part["model"]?.GetValueKind() == JsonValueKind.String ? part["model"]!.ToString() : model;
      if (part["usage"] is JsonObject usage) { prompt += Tokens(usage["promptTokens"]); total += Tokens(usage["totalTokens"]); }
    }
    return new(vectors.ToArray(), served, new(prompt, total));
  }
  public async Task<double[][]> Embed(string[] input, string model) => (await EmbedBatch(input, model)).Embeddings;
  public async Task<double[]> Embed(string input, string model) => (await EmbedBatch([input], model)).Embeddings[0];
  public async Task<double[][]> EmbedDocuments(string[] documents) => (await EmbedBatch(documents)).Embeddings;
  public async Task<double[]> EmbedQuery(string query) => (await EmbedBatch([query])).Embeddings[0];
}
