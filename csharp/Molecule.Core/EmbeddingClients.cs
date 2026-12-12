using System.Globalization;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class EmbeddingError(string message, int? status = null, string? code = null) : Exception(message)
{
  public int? Status => status;
  public string? Code => code;
}
public sealed record EmbeddingOptions(string ApiKey = "", string? BaseUrl = null, string? DefaultModel = null, int? MaxBatchSize = null, int? Dimensions = null, string Task = "search", bool ApplyPrefixes = true);
public abstract class EmbeddingClient(HttpClient client, EmbeddingOptions options) : IModelEmbeddings
{
  protected readonly EmbeddingOptions Options = options;
  protected abstract bool Gemini { get; }
  protected static Uri Endpoint(string url)
  {
    if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https") || uri.UserInfo != "" || uri.Query != "" || uri.Fragment != "")
      throw new ArgumentException("An HTTP(S) base URL without credentials or a query is required");
    return uri;
  }
  static TimeSpan Delay(HttpResponseMessage response, int attempt, bool gemini)
  {
    var header = response.Headers.TryGetValues("retry-after", out var values) ? values.FirstOrDefault() : null;
    double seconds = 1 << attempt;
    if (double.TryParse(header, NumberStyles.Float, CultureInfo.InvariantCulture, out var number))
    {
      if (double.IsFinite(number) && number >= 0) seconds = gemini ? Math.Floor(number) : Math.Ceiling(number);
    }
    else if (DateTimeOffset.TryParse(header, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var then)) seconds = Math.Max(0, Math.Ceiling((then - DateTimeOffset.UtcNow).TotalSeconds));
    return TimeSpan.FromSeconds(Math.Min(60, seconds));
  }
  protected static EmbeddingError GoogleError(int status, string? code = null, string detail = "Gemini request failed.") => new($"Gemini Embeddings API error (HTTP {status}{(code == null ? "" : " " + code)}): {detail}", status, code);
  static string? KnownCode(JsonObject? value) => (value?["error"] as JsonObject)?["status"]?.ToString() switch
  {
    "INVALID_ARGUMENT" or "FAILED_PRECONDITION" or "RESOURCE_EXHAUSTED" or "PERMISSION_DENIED" or "UNAUTHENTICATED" or "NOT_FOUND" or "INTERNAL" or "UNAVAILABLE" or "DEADLINE_EXCEEDED" or "CANCELLED" or "DATA_LOSS" or "UNIMPLEMENTED" or "OUT_OF_RANGE" or "ALREADY_EXISTS" or "ABORTED" or "UNKNOWN" => value["error"]!["status"]!.ToString(),
    _ => null
  };
  async Task<JsonObject?> Read(HttpResponseMessage response, CancellationToken cancel)
  {
    int limit = Gemini ? (response.IsSuccessStatusCode ? 8388608 : 8192) : 170000000;
    try
    {
      await using var stream = await response.Content.ReadAsStreamAsync(cancel);
      using var buffer = new MemoryStream();
      byte[] chunk = new byte[32768];
      while (true)
      {
        int read = await stream.ReadAsync(chunk, cancel);
        if (read == 0) break;
        if (buffer.Length + read > limit)
        {
          if (Gemini) return null;
          throw new EmbeddingError("Vendor JSON response exceeded the size limit.");
        }
        buffer.Write(chunk, 0, read);
      }
      var text = new UTF8Encoding(false, !Gemini).GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
      return JsonNode.Parse(text.TrimStart('\uFEFF')) as JsonObject;
    }
    catch (Exception e) when (e is JsonException or DecoderFallbackException or IOException or OperationCanceledException or HttpRequestException)
    {
      if (Gemini) return null;
      throw new EmbeddingError("Vendor returned invalid JSON.");
    }
  }
  protected async Task<JsonObject> Post(string url, object body)
  {
    for (int attempt = 0; ; attempt++)
    {
      using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = JsonContent.Create(body) };
      request.Content.Headers.ContentType = new("application/json");
      if (Options.ApiKey != "") request.Headers.Add(Gemini ? "x-goog-api-key" : "Authorization", Gemini ? Options.ApiKey : "Bearer " + Options.ApiKey);
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
      HttpResponseMessage response;
      try { response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token); }
      catch (Exception e) when (e is HttpRequestException or OperationCanceledException or IOException) { throw Gemini ? GoogleError(502) : new EmbeddingError("Vendor connection failed."); }
      using (response)
      {
        int status = (int)response.StatusCode;
        if (attempt < 3 && (status is 429 or 503 || status == (Gemini ? 500 : 529)))
        {
          var delay = Delay(response, attempt, Gemini);
          response.Dispose();
          await Task.Delay(delay);
          continue;
        }
        if (!response.IsSuccessStatusCode && !Gemini) throw new EmbeddingError((status == 429 ? "Vendor rate limit" : "Vendor request failed") + $" (HTTP {status}).", status);
        var data = await Read(response, timeout.Token);
        if (!response.IsSuccessStatusCode) throw GoogleError(status, KnownCode(data));
        return data ?? throw (Gemini ? GoogleError(502) : new EmbeddingError("Embedding response was not a JSON object."));
      }
    }
  }
  protected static double Tokens(JsonNode? n) => n is JsonValue v && v.TryGetValue<double>(out var number) && double.IsInteger(number) && number >= 0 ? number : 0;
  protected double[] Vector(JsonNode? value)
  {
    const string error = "Embedding response contained an invalid dense vector.";
    if (value is not JsonArray { Count: > 0 } list || list.Any(x => x is not JsonValue v || !v.TryGetValue<double>(out var n) || !double.IsFinite(n))) throw Gemini ? GoogleError(200, detail: error) : new EmbeddingError(error);
    return list.Select(x => x!.GetValue<double>()).ToArray();
  }
  public abstract Task<Hosted.EmbeddingResult> EmbedBatch(string[] input, string? model = null, int? dimensions = null, string? task = null, string inputType = "document");
  public async Task<double[][]> Embed(string[] input, string model) => (await EmbedBatch(input, model)).Embeddings;
  public async Task<double[]> Embed(string input, string model) => (await EmbedBatch([input], model)).Embeddings[0];
  public async Task<double[][]> EmbedDocuments(string[] documents) => (await EmbedBatch(documents)).Embeddings;
  public async Task<double[]> EmbedQuery(string query) => (await EmbedBatch([query], inputType: "query")).Embeddings[0];
}

public sealed class OpenAiEmbeddings : EmbeddingClient
{
  protected override bool Gemini => false;
  readonly bool official;
  readonly string url;
  readonly int batch;
  public OpenAiEmbeddings(HttpClient client, EmbeddingOptions options) : base(client, options)
  {
    var root = (string.IsNullOrEmpty(options.BaseUrl) ? "https://api.openai.com" : options.BaseUrl).TrimEnd('/');
    official = Endpoint(root).Host == "api.openai.com";
    url = root + (root.EndsWith("/v1", StringComparison.Ordinal) ? "" : "/v1") + "/embeddings";
    batch = options.MaxBatchSize ?? 2048;
    if (batch < 1) throw new ArgumentException("OpenAI embedding batch size must be a positive integer");
  }
  public override async Task<Hosted.EmbeddingResult> EmbedBatch(string[] input, string? model = null, int? dimensions = null, string? task = null, string inputType = "document")
  {
    model ??= Options.DefaultModel ?? "text-embedding-3-small";
    dimensions ??= Options.Dimensions;
    if (input.Length > 0 && Options.ApiKey == "" && official) throw new EmbeddingError("Set OPENAI_API_KEY to use OpenAI embeddings.");
    List<double[]> all = [];
    double prompt = 0, total = 0;
    var resultModel = model;
    foreach (var chunk in input.Chunk(batch))
    {
      var body = new JsonObject { ["model"] = model, ["input"] = JsonSerializer.SerializeToNode(chunk), ["encoding_format"] = "float" };
      if (dimensions != null) body["dimensions"] = dimensions;
      var data = await Post(url, body);
      var entries = new JsonNode?[chunk.Length];
      var seen = new HashSet<int>();
      if (data["data"] is JsonArray rows) foreach (var row in rows)
      {
        if (row is not JsonObject record || record["index"] is not JsonValue value || !value.TryGetValue<double>(out var index) || !double.IsInteger(index) || index < 0 || index >= entries.Length || !seen.Add((int)index)) throw new EmbeddingError("OpenAI returned an invalid embedding index.");
        entries[(int)index] = record["embedding"];
      }
      all.AddRange(entries.Select(Vector));
      var usage = data["usage"] as JsonObject;
      prompt += Tokens(usage?["prompt_tokens"]); total += Tokens(usage?["total_tokens"]);
      resultModel = data["model"]?.GetValueKind() == JsonValueKind.String ? data["model"]!.ToString() : model;
    }
    return new(all.ToArray(), resultModel, new(prompt, total));
  }
}

public sealed record EmbeddingMedia(string MimeType, string? Uri = null, byte[]? Data = null);
public sealed record EmbeddingContent(string? Text = null, EmbeddingMedia? Image = null, EmbeddingMedia? Audio = null, EmbeddingMedia? Video = null);
public sealed class GeminiEmbeddings(HttpClient client, EmbeddingOptions options, Secrets? secrets = null) : EmbeddingClient(client, options)
{
  protected override bool Gemini => true;
  public static IReadOnlyList<string> Modalities => ["text", "image", "audio", "video"];
  static readonly Dictionary<string, string> Names = new()
  {
    ["search"] = "search result",
    ["question-answering"] = "question answering",
    ["fact-checking"] = "fact checking",
    ["code-retrieval"] = "code retrieval",
    ["classification"] = "classification",
    ["clustering"] = "clustering",
    ["similarity"] = "sentence similarity"
  };
  public static bool IsEmbeddingTask(string task) => Names.ContainsKey(task);
  public static string ApplyTaskPrefix(string text, string task, string inputType)
  {
    if (text.StartsWith("task: ", StringComparison.Ordinal) || text.StartsWith("title: ", StringComparison.Ordinal)) return text;
    return inputType == "query" || task is "classification" or "clustering" or "similarity" ? $"task: {Names.GetValueOrDefault(task, "undefined")} | query: {text}" : "title: none | text: " + text;
  }
  string Prefix(string text, string? task, string inputType) => Options.ApplyPrefixes ? ApplyTaskPrefix(text, task ?? Options.Task, inputType) : text;
  public override Task<Hosted.EmbeddingResult> EmbedBatch(string[] input, string? model = null, int? dimensions = null, string? task = null, string inputType = "document") => Run(input.Select(text => new object[] { new { text = Prefix(text, task, inputType) } }).ToArray(), model, dimensions);
  public Task<Hosted.EmbeddingResult> EmbedContent(EmbeddingContent[] input, string? model = null, int? dimensions = null, string? task = null, string inputType = "document")
  {
    object[] Parts(EmbeddingContent value)
    {
      List<object> parts = [];
      if (value.Text != null)
      {
        var text = Regex.Replace(value.Text, @"\s*<\|(image|audio|video)\|>", "").Trim();
        if (text != "") parts.Add(new { text = Prefix(text, task, inputType) });
      }
      foreach (var media in new[] { value.Image, value.Audio, value.Video })
      {
        if (media == null) continue;
        if (media.Uri != null) parts.Add(new { file_data = new { mime_type = media.MimeType, file_uri = media.Uri } });
        else if (media.Data != null) parts.Add(new { inline_data = new { mime_type = media.MimeType, data = Convert.ToBase64String(media.Data) } });
        else throw new ArgumentException("Expected a file URI or inline media data.");
      }
      if (parts.Count == 0) throw new EmbeddingError("Gemini embeddings: an embedContent input needs text, image, audio or video");
      return parts.ToArray();
    }
    return Run(input.Select(Parts).ToArray(), model, dimensions);
  }
  async Task<Hosted.EmbeddingResult> Run(object[][] contents, string? model, int? dimensions)
  {
    model ??= Options.DefaultModel ?? "gemini-embedding-2";
    if (contents.Length == 0) return new([], model, new(0, 0));
    dimensions ??= Options.Dimensions;
    if (dimensions is < 128 or > 3072) throw new EmbeddingError($"Gemini embeddings: dimensions must be an integer from 128 to 3072 (got {dimensions})");
    var root = (string.IsNullOrEmpty(Options.BaseUrl) ? "https://generativelanguage.googleapis.com/v1beta" : Options.BaseUrl).TrimEnd('/');
    if (Endpoint(root).Host == "generativelanguage.googleapis.com" && Options.ApiKey == "")
      throw secrets?.ConfigNotConfiguredError("GOOGLE_AI_API_KEY", "Gemini embeddings") ?? new ConfigNotConfiguredException("GOOGLE_AI_API_KEY is not set — Gemini embeddings is disabled. Google AI (Gemini) API key — Create a Gemini API key in Google AI Studio. Get it at https://aistudio.google.com/apikey and add it to api/.env.");
    int batch = Options.MaxBatchSize is > 0 ? Options.MaxBatchSize.Value : 100;
    List<double[]> all = [];
    double prompt = 0;
    foreach (var chunk in contents.Chunk(batch))
    {
      var requests = chunk.Select(parts =>
      {
        var request = new JsonObject { ["model"] = "models/" + model, ["content"] = JsonSerializer.SerializeToNode(new { parts }) };
        if (dimensions != null) request["output_dimensionality"] = dimensions;
        return request;
      }).ToArray();
      var data = await Post(root + "/models/" + NativeHttpProvider.Encode(model) + ":batchEmbedContents", new { requests });
      if (data["embeddings"] is not JsonArray vectors || vectors.Count != chunk.Length) throw GoogleError(200, detail: "Embedding response count did not match the request.");
      all.AddRange(vectors.Select(v => Vector((v as JsonObject)?["values"])));
      prompt += Tokens((data["usageMetadata"] as JsonObject)?["promptTokenCount"]);
    }
    return new(all.ToArray(), model, new(prompt, prompt));
  }
}
