using Microsoft.Extensions.Configuration;
using System.Globalization;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

internal static class AiVendorSupport
{
  internal static readonly JsonSerializerOptions WireJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  private static readonly Regex LeadingInt = new(@"^\s*([+-]?\d+)", RegexOptions.CultureInvariant);
  private static readonly Regex Bcp47Shape = new(@"^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$", RegexOptions.CultureInvariant);

  private static readonly Lazy<IReadOnlyDictionary<string, string>> EmbeddedLanguageNames = new(() =>
  {
    var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    using var stream = typeof(LanguageTranslation).Assembly.GetManifestResourceStream("Molecule.model_translation_languages.json");
    if (stream != null && JsonNode.Parse(stream) is JsonArray list)
    {
      foreach (var item in list)
      {
        var code = item?["language"]?.GetValue<string>();
        var name = item?["name"]?.GetValue<string>();
        if (!string.IsNullOrEmpty(code) && !string.IsNullOrEmpty(name))
          map[code] = name;
      }
    }
    return map;
  });

  internal static string? GetString(JsonObject? obj, string key) =>
    obj is not null && obj[key] is { } node && node.GetValueKind() == JsonValueKind.String ? node.GetValue<string>() : null;

  internal static bool TryGetInt(JsonNode? node, out int value)
  {
    if (node is JsonValue v && v.GetValueKind() == JsonValueKind.Number)
    {
      if (v.TryGetValue<int>(out value)) return true;
      if (v.TryGetValue<long>(out var l)) { value = (int)l; return true; }
      if (v.TryGetValue<double>(out var d) && double.IsFinite(d)) { value = (int)d; return true; }
    }
    value = 0;
    return false;
  }

  internal static bool TryParseRetryAfterSeconds(HttpResponseMessage response, out int seconds)
  {
    seconds = 0;
    if (!response.Headers.TryGetValues("retry-after", out var values)) return false;
    var raw = values.FirstOrDefault();
    if (string.IsNullOrEmpty(raw)) return false;
    var match = LeadingInt.Match(raw);
    if (!match.Success) return false;
    if (!int.TryParse(match.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) || parsed < 0)
      return false;
    seconds = parsed;
    return true;
  }

  internal static bool IsNullBody(HttpResponseMessage response) =>
    response.Content is null || response.Content.GetType().Name == "EmptyContent";

  internal static JsonObject ErrorEvent(string message, string errorKey = "ai.error.apiError") =>
    new() { ["type"] = "error", ["message"] = message, ["errorKey"] = errorKey };

  internal static string DisplayLanguageName(string code, bool replaceUnderscore)
  {
    var tag = replaceUnderscore ? code.Replace('_', '-') : code;
    if (!Bcp47Shape.IsMatch(tag)) return code;
    if (string.Equals(tag, "zh-Hans", StringComparison.OrdinalIgnoreCase)) return "Simplified Chinese";
    if (string.Equals(tag, "zh-Hant", StringComparison.OrdinalIgnoreCase)) return "Traditional Chinese";
    if (string.Equals(tag, "no", StringComparison.OrdinalIgnoreCase)) return "Norwegian";
    if (EmbeddedLanguageNames.Value.TryGetValue(tag, out var embedded) && !string.Equals(tag, "zh-TW", StringComparison.OrdinalIgnoreCase))
      return embedded;
    try
    {
      var name = CultureInfo.GetCultureInfo(tag).EnglishName;
      if (!string.IsNullOrEmpty(name) && !name.StartsWith("Unknown Language", StringComparison.OrdinalIgnoreCase))
        return name;
      return code;
    }
    catch (CultureNotFoundException)
    {
      return code;
    }
  }
}

// ─── @molecule/api-ai-google ──────────────────────────────────────────────────

public sealed record GoogleAiOptions(
  string? ApiKey = null,
  string? BaseUrl = null,
  string? Model = null,
  Action<AiRateLimitEvent>? OnRateLimit = null,
  Func<int, CancellationToken, Task>? Delay = null,
  int? TimeoutMs = null,
  Func<int>? Jitter = null,
  ITranslator? Translator = null,
  ILogSink? Logger = null);

public sealed class GoogleAiProvider : IChatProvider
{
  public const string DefaultBaseUrl = "https://generativelanguage.googleapis.com/v1beta";
  public const string DefaultModel = "gemini-helium";
  private const string ForeignCallThoughtSignature = "skip_thought_signature_validator";
  private const int DefaultTimeoutMs = 5 * 60 * 1000;
  private const int MaxRetries = 3;

  private static readonly Regex GeminiSignaturePattern = new(@"^[A-Za-z0-9+/_-]+={0,2}$", RegexOptions.CultureInvariant);
  // An allow-list on purpose: an id it does not match only sends no thinking block, where a wrong match
  // would fail the whole request. It matches by version number, and gemini-helium (the successor of
  // gemini-4-hydrogen) has none, so it is named here — otherwise its effort levels were never sent.
  private static readonly Regex ThinkingModelPattern = new(@"gemini-2\.5|gemini-[3-9]|gemini-helium|thinking", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex ContextLengthPattern = new(@"token count|exceeds the maximum|context.*length|too many tokens|input token", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex StreamOverloadPattern = new(@"unavailable|overload|capacity|503|529", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex StreamRateLimitPattern = new(@"resource_exhausted|rate.?limit|429|quota", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private readonly HttpClient client;
  private readonly IConfiguration? config;
  private readonly GoogleAiOptions? options;

  public GoogleAiProvider(HttpClient client, IConfiguration? config = null, GoogleAiOptions? options = null)
  {
    this.client = client;
    this.config = config;
    this.options = options;
  }

  public static GoogleAiProvider Create(HttpClient client, GoogleAiOptions? options = null, IConfiguration? config = null)
  {
    var instance = new GoogleAiProvider(client, config, options);
    _ = instance.ResolveConfig();
    return instance;
  }

  public string Name => "google";

  private string T(string key, string defaultValue) =>
    options?.Translator?.T(key, (IReadOnlyDictionary<string, string>?)null, defaultValue) ?? defaultValue;

  private (string ApiKey, string BaseUrl, string DefaultModel) ResolveConfig()
  {
    var apiKey = options?.ApiKey ?? config?["GOOGLE_AI_API_KEY"] ?? "";
    var configuredBase = options?.BaseUrl ?? config?["GOOGLE_AI_BASE_URL"];
    var usingCustomEndpoint = !string.IsNullOrEmpty(configuredBase);
    if (string.IsNullOrEmpty(apiKey) && !usingCustomEndpoint)
    {
      throw new InvalidOperationException(
        "GOOGLE_AI_API_KEY is not set. Add it to your environment to use the Google Gemini AI provider.");
    }
    var baseUrl = (string.IsNullOrEmpty(configuredBase) ? DefaultBaseUrl : configuredBase).TrimEnd('/');
    var defaultModel = options?.Model ?? config?["GOOGLE_AI_MODEL"] ?? DefaultModel;
    return (apiKey, baseUrl, defaultModel);
  }

  private static bool IsGeminiSignature(string? signature) =>
    !string.IsNullOrEmpty(signature) && GeminiSignaturePattern.IsMatch(signature);

  private static bool SupportsThinking(string model) => ThinkingModelPattern.IsMatch(model);

  private static AiUpstreamError? ParseUpstreamError(string text)
  {
    try
    {
      var err = (JsonNode.Parse(text) as JsonObject)?["error"] as JsonObject;
      if (err == null) return null;
      string? type = AiVendorSupport.GetString(err, "type")
        ?? AiVendorSupport.GetString(err, "code")
        ?? AiVendorSupport.GetString(err, "status");
      string? message = AiVendorSupport.GetString(err, "message");
      if (message is { Length: > 500 }) message = message[..500];
      if (string.IsNullOrEmpty(type) && string.IsNullOrEmpty(message)) return null;
      return new AiUpstreamError(string.IsNullOrEmpty(type) ? null : type, string.IsNullOrEmpty(message) ? null : message);
    }
    catch (JsonException)
    {
      var trimmed = text.Trim();
      return trimmed.Length is > 0 and <= 500 ? new AiUpstreamError(null, trimmed) : null;
    }
  }

  private static Dictionary<string, string> BuildToolNameMap(JsonArray messages)
  {
    var map = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var m in messages)
    {
      if (m?["content"] is not JsonArray blocks) continue;
      foreach (var block in blocks)
      {
        if (block is JsonObject b &&
            AiVendorSupport.GetString(b, "type") == "tool_use" &&
            AiVendorSupport.GetString(b, "id") is { } id &&
            AiVendorSupport.GetString(b, "name") is { } name)
        {
          map[id] = name;
        }
      }
    }
    return map;
  }

  private static string? FormatSystemInstruction(JsonArray messages, string? system)
  {
    var parts = new List<string>();
    if (!string.IsNullOrEmpty(system)) parts.Add(system);
    foreach (var m in messages)
    {
      if (m is not JsonObject msg || AiVendorSupport.GetString(msg, "role") != "system") continue;
      if (msg["content"] is JsonValue scalar && scalar.TryGetValue<string>(out var text))
      {
        parts.Add(text);
      }
      else if (msg["content"] is JsonArray blocks)
      {
        foreach (var block in blocks)
        {
          if (block is JsonObject b &&
              AiVendorSupport.GetString(b, "type") == "text" &&
              b["text"] is JsonValue tv && tv.TryGetValue<string>(out var bt))
            parts.Add(bt);
        }
      }
    }
    return parts.Count > 0 ? string.Join("\n\n", parts) : null;
  }

  private static JsonObject NormalizeToolResponse(JsonNode? content)
  {
    if (content is JsonObject obj) return obj.DeepClone().AsObject();
    return new JsonObject { ["result"] = content?.DeepClone() };
  }

  private static JsonObject FormatBlock(JsonObject block, Dictionary<string, string> toolNameMap)
  {
    var type = block["type"]?.GetValue<string>() ?? "";
    switch (type)
    {
      case "text":
        return new JsonObject { ["text"] = block["text"]?.DeepClone() };
      case "image":
      case "document":
      case "audio":
      case "video":
        return new JsonObject
        {
          ["inlineData"] = new JsonObject
          {
            ["mimeType"] = block["mediaType"]?.DeepClone(),
            ["data"] = block["data"]?.DeepClone(),
          },
        };
      case "tool_use":
        {
          var sig = block["signature"]?.GetValueKind() == JsonValueKind.String ? block["signature"]!.GetValue<string>() : null;
          return new JsonObject
          {
            ["functionCall"] = new JsonObject
            {
              ["name"] = block["name"]?.DeepClone(),
              ["args"] = block["input"]?.DeepClone() ?? new JsonObject(),
            },
            ["thoughtSignature"] = IsGeminiSignature(sig) ? sig : ForeignCallThoughtSignature,
          };
        }
      case "tool_result":
        {
          var toolUseId = block["tool_use_id"]?.GetValue<string>() ?? "";
          return new JsonObject
          {
            ["functionResponse"] = new JsonObject
            {
              ["name"] = toolNameMap.GetValueOrDefault(toolUseId) ?? toolUseId,
              ["response"] = NormalizeToolResponse(block["content"]),
            },
          };
        }
      default:
        return block.DeepClone().AsObject();
    }
  }

  private static JsonArray FormatMessages(JsonArray messages, Dictionary<string, string> toolNameMap)
  {
    var contents = new JsonArray();
    foreach (var m in messages)
    {
      if (m is not JsonObject msg) continue;
      var role = msg["role"]?.GetValue<string>() ?? "user";
      if (role == "system") continue;

      var parts = new JsonArray();
      if (msg["content"] is JsonValue scalar && scalar.TryGetValue<string>(out var text))
      {
        parts.Add(new JsonObject { ["text"] = text });
      }
      else if (msg["content"] is JsonArray blocks)
      {
        foreach (var b in blocks)
          if (b is JsonObject bo) parts.Add(FormatBlock(bo, toolNameMap));
      }

      contents.Add(new JsonObject
      {
        ["role"] = role == "assistant" ? "model" : "user",
        ["parts"] = parts,
      });
    }
    return contents;
  }

  private static JsonObject BuildRequestBody(JsonObject requestOptions, string model)
  {
    var messages = requestOptions["messages"]!.AsArray();
    var toolNameMap = BuildToolNameMap(messages);

    var extraBody = requestOptions["extraBody"] as JsonObject;
    var extraGenConfig = extraBody?["generationConfig"] as JsonObject;
    var body = extraBody?.DeepClone().AsObject() ?? new JsonObject();
    body["contents"] = FormatMessages(messages, toolNameMap);

    var system = FormatSystemInstruction(messages, requestOptions["system"]?.GetValueKind() == JsonValueKind.String ? requestOptions["system"]!.GetValue<string>() : null);
    if (!string.IsNullOrEmpty(system))
    {
      body["systemInstruction"] = new JsonObject
      {
        ["parts"] = new JsonArray(new JsonObject { ["text"] = system }),
      };
    }

    var googleSearch = (requestOptions["serverTools"] as JsonArray)?
      .OfType<JsonObject>()
      .Any(st => st["type"]?.GetValue<string>() == "google_search") == true;

    var tools = requestOptions["tools"] as JsonArray;
    var hasTools = tools is { Count: > 0 };
    var toolEntries = new JsonArray();
    if (hasTools)
    {
      var declarations = new JsonArray();
      foreach (var tool in tools!)
      {
        declarations.Add(new JsonObject
        {
          ["name"] = tool!["name"]?.DeepClone(),
          ["description"] = tool["description"]?.DeepClone(),
          ["parameters"] = tool["parameters"]?.DeepClone(),
        });
      }
      toolEntries.Add(new JsonObject { ["functionDeclarations"] = declarations });
    }
    if (googleSearch)
      toolEntries.Add(new JsonObject { ["google_search"] = new JsonObject() });

    if (toolEntries.Count > 0)
    {
      body["tools"] = toolEntries;
      var toolConfig = new JsonObject();
      if (hasTools && requestOptions["toolChoice"] is { } tc)
      {
        var tcStr = tc is JsonValue tv && tv.TryGetValue<string>(out var s) ? s : null;
        var tcObj = tc as JsonObject;
        var forceOne = tcObj?["type"]?.GetValue<string>() == "tool";
        var fnConfig = new JsonObject
        {
          ["mode"] = tcStr == "auto" ? "AUTO" : "ANY",
        };
        if (forceOne)
          fnConfig["allowedFunctionNames"] = new JsonArray(tcObj!["name"]?.DeepClone());
        toolConfig["functionCallingConfig"] = fnConfig;
      }
      if (googleSearch && hasTools)
        toolConfig["includeServerSideToolInvocations"] = true;
      if (toolConfig.Count > 0)
        body["toolConfig"] = toolConfig;
    }

    var generationConfig = extraGenConfig?.DeepClone().AsObject() ?? new JsonObject();
    if (requestOptions["temperature"] is { } temp) generationConfig["temperature"] = temp.DeepClone();
    if (requestOptions["maxTokens"] is { } maxTok) generationConfig["maxOutputTokens"] = maxTok.DeepClone();
    if (requestOptions["thinking"] is JsonObject thinking && SupportsThinking(model))
    {
      var thinkingConfig = new JsonObject { ["includeThoughts"] = true };
      var effort = thinking["effort"]?.GetValueKind() == JsonValueKind.String ? thinking["effort"]!.GetValue<string>() : null;
      if (!string.IsNullOrEmpty(effort))
        thinkingConfig["thinkingLevel"] = effort;
      else if (AiVendorSupport.TryGetInt(thinking["budgetTokens"], out var budget))
        thinkingConfig["thinkingBudget"] = budget;
      generationConfig["thinkingConfig"] = thinkingConfig;
    }
    if (generationConfig.Count > 0)
      body["generationConfig"] = generationConfig;

    return body;
  }

  private sealed class StreamState
  {
    public int InputTokens;
    public int CandidateTokens;
    public int? ReasoningOutputTokens;
    public int CachedInputTokens;
    public int ToolCounter;
    public int SearchQueriesInvoked;
    public int SearchQueriesGrounded;

    public JsonObject SnapshotUsage()
    {
      var usage = new JsonObject
      {
        ["inputTokens"] = Math.Max(0, InputTokens - CachedInputTokens),
        ["outputTokens"] = CandidateTokens + (ReasoningOutputTokens ?? 0),
      };
      if (ReasoningOutputTokens is int r) usage["reasoningOutputTokens"] = r;
      if (ReasoningOutputTokens is > 0) usage["meteredOutputTokens"] = CandidateTokens;
      if (CachedInputTokens > 0) usage["cacheReadInputTokens"] = CachedInputTokens;
      var queries = Math.Max(SearchQueriesInvoked, SearchQueriesGrounded);
      if (queries > 0) usage["webSearchRequests"] = queries;
      return usage;
    }
  }

  private static void ApplyGrounding(JsonObject candidate, StreamState state)
  {
    if ((candidate["groundingMetadata"] as JsonObject)?["webSearchQueries"] is JsonArray queries)
      state.SearchQueriesGrounded = Math.Max(state.SearchQueriesGrounded, queries.Count);
  }

  private static void ApplyUsage(JsonNode? usageNode, StreamState state)
  {
    if (usageNode is not JsonObject usage) return;
    if (AiVendorSupport.TryGetInt(usage["promptTokenCount"], out var prompt)) state.InputTokens = prompt;
    if (AiVendorSupport.TryGetInt(usage["candidatesTokenCount"], out var cand)) state.CandidateTokens = cand;
    if (AiVendorSupport.TryGetInt(usage["thoughtsTokenCount"], out var thoughts)) state.ReasoningOutputTokens = thoughts;
    if (AiVendorSupport.TryGetInt(usage["cachedContentTokenCount"], out var cached)) state.CachedInputTokens = cached;
  }

  private static IEnumerable<JsonObject> EmitPart(JsonObject part, StreamState state)
  {
    if (part["text"]?.GetValueKind() == JsonValueKind.String && part["text"]!.GetValue<string>() is { Length: > 0 } text)
    {
      yield return new JsonObject
      {
        ["type"] = part["thought"]?.GetValueKind() == JsonValueKind.True ? "thinking" : "text",
        ["content"] = text,
      };
      yield break;
    }

    if (part["toolCall"] is JsonObject toolCall)
    {
      if (toolCall["toolType"]?.GetValue<string>() == "GOOGLE_SEARCH_WEB")
      {
        var queries = (toolCall["args"] as JsonObject)?["queries"] as JsonArray;
        state.SearchQueriesInvoked += queries != null ? queries.Count : 1;
      }
      yield break;
    }

    if (part["functionCall"] is JsonObject fnCall)
    {
      var id = $"call_{++state.ToolCounter}";
      var name = fnCall["name"]?.GetValueKind() == JsonValueKind.String ? fnCall["name"]!.GetValue<string>() : "";
      var signature = part["thoughtSignature"]?.GetValueKind() == JsonValueKind.String && part["thoughtSignature"]!.GetValue<string>().Length > 0
        ? part["thoughtSignature"]!.GetValue<string>()
        : null;
      yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = id, ["name"] = name };
      var useEvent = new JsonObject
      {
        ["type"] = "tool_use",
        ["id"] = id,
        ["name"] = name,
        ["input"] = fnCall["args"]?.DeepClone() ?? new JsonObject(),
      };
      if (signature != null) useEvent["signature"] = signature;
      yield return useEvent;
    }
  }

  public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject requestOptions, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var (apiKey, baseUrl, defaultModel) = ResolveConfig();
    var model = requestOptions["model"]?.GetValueKind() == JsonValueKind.String ? requestOptions["model"]!.GetValue<string>() : defaultModel;
    var streaming = requestOptions["stream"]?.GetValueKind() != JsonValueKind.False;
    var body = BuildRequestBody(requestOptions, model);
    var requestId = requestOptions["requestId"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["requestId"]!.GetValue<string>()
      : Guid.NewGuid().ToString();
    var endUserId = requestOptions["endUserId"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["endUserId"]!.GetValue<string>()
      : null;

    var method = streaming ? "streamGenerateContent" : "generateContent";
    var query = streaming ? "?alt=sse" : "";
    var url = $"{baseUrl}/models/{Uri.EscapeDataString(model)}:{method}{query}";
    var serializedBody = body.ToJsonString(AiVendorSupport.WireJson);

    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    if (!cancel.CanBeCanceled || options?.TimeoutMs is not null)
      timeoutCts.CancelAfter(options?.TimeoutMs ?? DefaultTimeoutMs);
    var effectiveToken = timeoutCts.Token;

    HttpResponseMessage? response = null;
    string? rejectedBody = null;
    try
    {
      for (int attempt = 0; attempt <= MaxRetries; attempt++)
      {
        response?.Dispose();
        response = null;
        rejectedBody = null;

        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
          Content = new StringContent(serializedBody, Encoding.UTF8),
        };
        request.Content.Headers.ContentType = new("application/json");
        request.Headers.TryAddWithoutValidation("X-Mol-Request-Id", requestId);
        if (!string.IsNullOrEmpty(apiKey)) request.Headers.TryAddWithoutValidation("X-Goog-Api-Key", apiKey);

        bool sendFailed = false;
        try
        {
          response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, effectiveToken);
        }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          options?.Logger?.Write(Severity.Error, "Google request failed before a response arrived");
          sendFailed = true;
        }
        if (sendFailed || response is null)
        {
          yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        int status = (int)response.StatusCode;
        if (status is 429 or 500 or 503)
        {
          try
          {
            rejectedBody = await response.Content.ReadAsStringAsync(effectiveToken);
          }
          catch (Exception)
          {
            if (cancel.IsCancellationRequested) throw;
            rejectedBody = "";
            if (effectiveToken.IsCancellationRequested) break;
          }

          var upstreamError = ParseUpstreamError(rejectedBody);
          var willRetry = attempt < MaxRetries;
          var hasRetryAfter = AiVendorSupport.TryParseRetryAfterSeconds(response, out var retryAfterSeconds);
          int delayMs = 0;
          if (willRetry)
          {
            int baseDelay = hasRetryAfter
              ? Math.Min(retryAfterSeconds * 1000, 60_000)
              : Math.Min(1000 * (1 << attempt), 30_000);
            int jitter = options?.Jitter?.Invoke() ?? Random.Shared.Next(500);
            delayMs = baseDelay + jitter;
          }

          if (status != 500)
          {
            try
            {
              options?.OnRateLimit?.Invoke(new AiRateLimitEvent(
                Name,
                model,
                status,
                attempt + 1,
                willRetry,
                delayMs,
                hasRetryAfter ? retryAfterSeconds : null,
                upstreamError));
            }
            catch (Exception) { options?.Logger?.Write(Severity.Warn, "onRateLimit callback threw"); }
          }

          if (willRetry)
          {
            try { await (options?.Delay ?? Task.Delay)(delayMs, effectiveToken); }
            catch (OperationCanceledException)
            {
              if (cancel.IsCancellationRequested) throw;
              break;
            }
            if (cancel.IsCancellationRequested) cancel.ThrowIfCancellationRequested();
            if (effectiveToken.IsCancellationRequested) break;
            continue;
          }
        }
        break;
      }

      if (!response!.IsSuccessStatusCode)
      {
        int status = (int)response.StatusCode;
        string errorBody = rejectedBody ?? "";
        if (rejectedBody == null)
        {
          try { errorBody = await response.Content.ReadAsStringAsync(effectiveToken); }
          catch (Exception) when (!cancel.IsCancellationRequested) { }
        }
        string detail = $"HTTP {status}";
        try
        {
          var parsed = JsonNode.Parse(errorBody) as JsonObject;
          if ((parsed?["error"] as JsonObject)?["message"]?.GetValueKind() == JsonValueKind.String &&
              parsed!["error"]!["message"]!.GetValue<string>() is { Length: > 0 } msg)
            detail = msg;
        }
        catch (JsonException)
        {
          if (errorBody.Length is > 0 and < 200) detail = errorBody;
        }

        string clientMessage = status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 or 403 => "AI service configuration error.",
          400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
          400 => "AI request was invalid — check the model and request parameters.",
          500 or 503 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again.",
        };
        yield return AiVendorSupport.ErrorEvent(clientMessage);
        yield break;
      }

      if (!streaming)
      {
        JsonObject? data = null;
        bool parseFailed = false;
        try
        {
          var text = await response.Content.ReadAsStringAsync(effectiveToken);
          data = JsonNode.Parse(text) as JsonObject;
          if (data == null) throw new JsonException("Not a JSON object.");
        }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          parseFailed = true;
        }
        if (parseFailed)
        {
          yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
          yield break;
        }
        foreach (var evt in ParseNonStreaming(data!)) yield return evt;
        yield break;
      }

      var meta = new JsonObject { ["requestId"] = requestId, ["endpoint"] = baseUrl };
      if (response.Headers.TryGetValues("x-request-id", out var xrids) && xrids.FirstOrDefault() is { Length: > 0 } xrid)
        meta["traceId"] = xrid;
      else if (response.Headers.TryGetValues("request-id", out var rids) && rids.FirstOrDefault() is { Length: > 0 } rid)
        meta["traceId"] = rid;

      await using var enumerator = ParseStreaming(response, meta, endUserId, effectiveToken).GetAsyncEnumerator(effectiveToken);
      bool midStreamFailed = false;
      while (true)
      {
        bool hasNext;
        try { hasNext = await enumerator.MoveNextAsync(); }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          midStreamFailed = true;
          break;
        }
        if (!hasNext) break;
        yield return enumerator.Current;
      }
      if (midStreamFailed)
        yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
    }
    finally
    {
      response?.Dispose();
    }
  }

  private static IEnumerable<JsonObject> ParseNonStreaming(JsonObject data)
  {
    var state = new StreamState();
    if (data["candidates"] is JsonArray candidates)
    {
      foreach (var candNode in candidates)
      {
        if (candNode is not JsonObject candidate) continue;
        ApplyGrounding(candidate, state);
        if ((candidate["content"] as JsonObject)?["parts"] is JsonArray parts)
        {
          foreach (var partNode in parts)
            if (partNode is JsonObject part)
              foreach (var evt in EmitPart(part, state)) yield return evt;
        }
      }
    }
    ApplyUsage(data["usageMetadata"], state);
    yield return new JsonObject { ["type"] = "done", ["usage"] = state.SnapshotUsage() };
  }

  private async IAsyncEnumerable<JsonObject> ParseStreaming(
    HttpResponseMessage response,
    JsonObject meta,
    string? endUserId,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    if (AiVendorSupport.IsNullBody(response))
    {
      yield return AiVendorSupport.ErrorEvent(T("ai.error.noResponseBody", "No response from AI service."), "ai.error.noResponseBody");
      yield break;
    }

    await using var bodyStream = await response.Content.ReadAsStreamAsync(cancel);
    var decoder = Encoding.UTF8.GetDecoder();
    var byteBuffer = new byte[8192];
    var charBuffer = new char[8192];
    var lineBuffer = "";
    var state = new StreamState();

    while (true)
    {
      int read = await bodyStream.ReadAsync(byteBuffer, cancel);
      if (read == 0) break;

      int chars = decoder.GetChars(byteBuffer, 0, read, charBuffer, 0, flush: false);
      lineBuffer += new string(charBuffer, 0, chars);
      var lines = lineBuffer.Split('\n');
      lineBuffer = lines[^1];

      bool yielded = false;
      for (int i = 0; i < lines.Length - 1; i++)
      {
        foreach (var evt in ProcessSseLine(lines[i], state, meta, endUserId))
        {
          yielded = true;
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
      if (!yielded) yield return new JsonObject { ["type"] = "keep_alive" };
    }

    int trailing = decoder.GetChars(byteBuffer, 0, 0, charBuffer, 0, flush: true);
    if (trailing > 0) lineBuffer += new string(charBuffer, 0, trailing);
    if (!string.IsNullOrWhiteSpace(lineBuffer))
    {
      foreach (var line in lineBuffer.Split('\n'))
      {
        foreach (var evt in ProcessSseLine(line, state, meta, endUserId))
        {
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
    }

    yield return new JsonObject
    {
      ["type"] = "done",
      ["usage"] = state.SnapshotUsage(),
      ["provider"] = meta,
    };
  }

  private IEnumerable<JsonObject> ProcessSseLine(string line, StreamState state, JsonObject meta, string? endUserId)
  {
    if (!line.StartsWith("data:", StringComparison.Ordinal)) yield break;
    var json = line[5..].Trim();
    if (json.Length == 0 || json == "[DONE]") yield break;

    JsonObject? chunk;
    try { chunk = JsonNode.Parse(json) as JsonObject; }
    catch (JsonException) { yield break; }
    if (chunk == null) yield break;

    if (chunk["modelVersion"]?.GetValueKind() == JsonValueKind.String) meta["model"] = chunk["modelVersion"]!.GetValue<string>();
    if (chunk["responseId"]?.GetValueKind() == JsonValueKind.String) meta["responseId"] = chunk["responseId"]!.GetValue<string>();
    var echoedUser = chunk["user"]?.GetValueKind() == JsonValueKind.String ? chunk["user"]!.GetValue<string>() : null;
    if (echoedUser != null && endUserId != null && echoedUser != endUserId)
    {
      yield return AiVendorSupport.ErrorEvent(T("ai.error.apiError", "AI service error. Please try again."));
      yield break;
    }

    if (chunk["error"] is JsonObject streamErr)
    {
      var detail = $"{streamErr["status"]} {streamErr["code"]} {streamErr["message"]}";
      var msg = StreamOverloadPattern.IsMatch(detail)
        ? "AI service is temporarily overloaded. Please try again in a moment."
        : StreamRateLimitPattern.IsMatch(detail)
          ? "AI rate limit exceeded. Please try again shortly."
          : "AI service error. Please try again.";
      yield return AiVendorSupport.ErrorEvent(msg);
      yield break;
    }

    var searchesBefore = Math.Max(state.SearchQueriesInvoked, state.SearchQueriesGrounded);
    if (chunk["candidates"] is JsonArray candidates)
    {
      foreach (var candNode in candidates)
      {
        if (candNode is not JsonObject candidate) continue;
        ApplyGrounding(candidate, state);
        if ((candidate["content"] as JsonObject)?["parts"] is JsonArray parts)
        {
          foreach (var partNode in parts)
            if (partNode is JsonObject part)
              foreach (var evt in EmitPart(part, state)) yield return evt;
        }
      }
    }

    var searchesRan = Math.Max(state.SearchQueriesInvoked, state.SearchQueriesGrounded) > searchesBefore;
    if (chunk.ContainsKey("usageMetadata") && chunk["usageMetadata"] != null || searchesRan)
    {
      ApplyUsage(chunk["usageMetadata"], state);
      yield return new JsonObject { ["type"] = "usage", ["usage"] = state.SnapshotUsage() };
    }
  }
}

// ─── @molecule/api-ai-local ───────────────────────────────────────────────────

public sealed record LocalAiOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  string? Model = null,
  Action<AiRateLimitEvent>? OnRateLimit = null,
  Func<int, CancellationToken, Task>? Delay = null,
  int? TimeoutMs = null,
  Func<int>? Jitter = null,
  ILogSink? Logger = null);

public sealed class LocalAiProvider : IChatProvider
{
  public const string DefaultBaseUrl = "http://localhost:11434/v1";
  public const string DefaultModel = "llama3.1";
  private const int DefaultMaxTokens = 4096;
  private const int DefaultTimeoutMs = 5 * 60 * 1000;
  private const int MaxRetries = 3;

  private static readonly Regex ContextLengthPattern = new(@"context.*length|maximum context|too many tokens|prompt is too long", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex StreamOverloadPattern = new(@"overload|capacity|503|529", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex StreamRateLimitPattern = new(@"rate.?limit|429|quota", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  private readonly HttpClient client;
  private readonly IConfiguration? config;
  private readonly LocalAiOptions? options;

  public LocalAiProvider(HttpClient client, IConfiguration? config = null, LocalAiOptions? options = null)
  {
    this.client = client;
    this.config = config;
    this.options = options;
  }

  public string Name => "local";

  private (string ApiKey, string BaseUrl, string DefaultModel) ResolveConfig()
  {
    var apiKey = options?.ApiKey ?? config?["LOCAL_AI_API_KEY"] ?? "";
    var defaultModel = options?.Model ?? config?["LOCAL_AI_MODEL"] ?? DefaultModel;
    var baseUrl = options?.BaseUrl ?? config?["LOCAL_AI_BASE_URL"] ?? config?["OLLAMA_BASE_URL"] ?? DefaultBaseUrl;
    return (apiKey, baseUrl, defaultModel);
  }

  private static JsonObject FormatBlock(JsonObject block)
  {
    var type = block["type"]?.GetValue<string>() ?? "";
    return type switch
    {
      "text" => new JsonObject { ["type"] = "text", ["text"] = block["text"]?.DeepClone() },
      "image" => new JsonObject
      {
        ["type"] = "image_url",
        ["image_url"] = new JsonObject
        {
          ["url"] = $"data:{block["mediaType"]?.ToString() ?? ""};base64,{block["data"]?.ToString() ?? ""}",
        },
      },
      "document" => new JsonObject { ["type"] = "text", ["text"] = $"[Document attachment ({block["mediaType"]?.ToString() ?? ""}) — not supported by this provider]" },
      "audio" => new JsonObject { ["type"] = "text", ["text"] = $"[Audio attachment ({block["mediaType"]?.ToString() ?? ""}) — not supported by this provider]" },
      "video" => new JsonObject { ["type"] = "text", ["text"] = $"[Video attachment ({block["mediaType"]?.ToString() ?? ""}) — not supported by this provider]" },
      _ => new JsonObject { ["type"] = "text", ["text"] = "" },
    };
  }

  private static JsonArray FormatMessages(JsonArray messages, string? systemPrompt)
  {
    var output = new JsonArray();
    if (!string.IsNullOrEmpty(systemPrompt))
      output.Add(new JsonObject { ["role"] = "system", ["content"] = systemPrompt });

    foreach (var node in messages)
    {
      if (node is not JsonObject msg) continue;
      var role = msg["role"]?.GetValue<string>() ?? "user";
      if (role == "system")
      {
        var sysText = msg["content"] is JsonValue sv && sv.TryGetValue<string>(out var st) ? st : "";
        output.Add(new JsonObject { ["role"] = "system", ["content"] = sysText });
        continue;
      }
      if (msg["content"] is JsonValue scalar && scalar.TryGetValue<string>(out var text))
      {
        output.Add(new JsonObject { ["role"] = role, ["content"] = text });
        continue;
      }

      var blocks = msg["content"] as JsonArray ?? new JsonArray();
      var parts = new JsonArray();
      var toolCalls = new JsonArray();
      var toolResults = new List<JsonObject>();

      foreach (var bNode in blocks)
      {
        if (bNode is not JsonObject block) continue;
        var type = block["type"]?.GetValue<string>() ?? "";
        if (type == "tool_use")
        {
          toolCalls.Add(new JsonObject
          {
            ["id"] = block["id"]?.DeepClone(),
            ["type"] = "function",
            ["function"] = new JsonObject
            {
              ["name"] = block["name"]?.DeepClone(),
              ["arguments"] = (block["input"] ?? new JsonObject()).ToJsonString(AiVendorSupport.WireJson),
            },
          });
        }
        else if (type == "tool_result")
        {
          var contentStr = block["content"] is JsonValue rv && rv.TryGetValue<string>(out var rs)
            ? rs
            : (block["content"]?.ToJsonString(AiVendorSupport.WireJson) ?? "null");
          toolResults.Add(new JsonObject
          {
            ["role"] = "tool",
            ["tool_call_id"] = block["tool_use_id"]?.DeepClone(),
            ["content"] = contentStr,
          });
        }
        else
        {
          parts.Add(FormatBlock(block));
        }
      }

      if (toolResults.Count > 0)
      {
        foreach (var tr in toolResults) output.Add(tr);
        if (parts.Count > 0) output.Add(new JsonObject { ["role"] = role, ["content"] = parts });
      }
      else if (toolCalls.Count > 0)
      {
        output.Add(new JsonObject
        {
          ["role"] = "assistant",
          ["content"] = parts.Count > 0 ? parts : null,
          ["tool_calls"] = toolCalls,
        });
      }
      else
      {
        JsonNode content = parts.Count == 1 && parts[0]?["type"]?.GetValue<string>() == "text"
          ? parts[0]!["text"]!.DeepClone()
          : parts;
        output.Add(new JsonObject { ["role"] = role, ["content"] = content });
      }
    }
    return output;
  }

  private static JsonObject BuildBody(JsonObject requestOptions, string model, int maxTokens, bool useStream)
  {
    var body = (requestOptions["extraBody"] as JsonObject)?.DeepClone().AsObject() ?? new JsonObject();
    if (requestOptions["endUserId"] is JsonValue eu && eu.TryGetValue<string>(out var endUserId) && !string.IsNullOrEmpty(endUserId))
      body["user"] = endUserId;
    body["model"] = model;
    body["messages"] = FormatMessages(
      requestOptions["messages"]!.AsArray(),
      requestOptions["system"]?.GetValueKind() == JsonValueKind.String ? requestOptions["system"]!.GetValue<string>() : null);
    body["max_tokens"] = maxTokens;
    body["stream"] = useStream;

    foreach (var key in new[] { "tools", "tool_choice", "stream_options", "max_completion_tokens" })
      body.Remove(key);

    if (requestOptions["temperature"] is { } temp) body["temperature"] = temp.DeepClone();
    if (requestOptions["stop"] is JsonArray rawStop && rawStop.Count > 0)
    {
      var stopArr = new JsonArray();
      for (int i = 0; i < Math.Min(4, rawStop.Count); i++) stopArr.Add(rawStop[i]?.DeepClone());
      body["stop"] = stopArr;
    }
    if ((requestOptions["thinking"] as JsonObject)?["effort"] is JsonValue eff && eff.TryGetValue<string>(out var effort) && !string.IsNullOrEmpty(effort))
      body["reasoning_effort"] = effort;

    if (requestOptions["tools"] is JsonArray rawTools && rawTools.Count > 0)
    {
      var formattedTools = new JsonArray();
      foreach (var tool in rawTools)
      {
        formattedTools.Add(new JsonObject
        {
          ["type"] = "function",
          ["function"] = new JsonObject
          {
            ["name"] = tool!["name"]?.DeepClone(),
            ["description"] = tool["description"]?.DeepClone(),
            ["parameters"] = tool["parameters"]?.DeepClone(),
          },
        });
      }
      body["tools"] = formattedTools;
      var tcStr = requestOptions["toolChoice"] is JsonValue tcv && tcv.TryGetValue<string>(out var ts) ? ts : null;
      var tcObj = requestOptions["toolChoice"] as JsonObject;
      if (tcStr == "required")
        body["tool_choice"] = "required";
      else if (tcObj?["type"]?.GetValue<string>() == "tool")
        body["tool_choice"] = new JsonObject
        {
          ["type"] = "function",
          ["function"] = new JsonObject { ["name"] = tcObj["name"]?.DeepClone() },
        };
    }

    if (useStream)
      body["stream_options"] = new JsonObject { ["include_usage"] = true };

    return body;
  }

  private sealed class PendingTool(string id)
  {
    public string Id { get; set; } = id;
    public string Name { get; set; } = "";
    public StringBuilder ArgsJson { get; } = new();
    public bool Started { get; set; }
  }

  private sealed class StreamState
  {
    public int InputTokens;
    public int OutputTokens;
    public int? ReasoningOutputTokens;
    public int CachedTokens;
    public Dictionary<int, PendingTool> PendingTools { get; } = new();
  }

  private static JsonNode ParseToolInputSafe(string? json)
  {
    if (string.IsNullOrEmpty(json)) return new JsonObject();
    try { return JsonNode.Parse(json) ?? new JsonObject(); }
    catch (JsonException) { return new JsonObject(); }
  }

  public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject requestOptions, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var (apiKey, baseUrl, defaultModel) = ResolveConfig();
    var model = requestOptions["model"]?.GetValueKind() == JsonValueKind.String ? requestOptions["model"]!.GetValue<string>() : defaultModel;
    var maxTokens = AiVendorSupport.TryGetInt(requestOptions["maxTokens"], out var mt) ? mt : DefaultMaxTokens;
    var useStream = requestOptions["stream"]?.GetValueKind() != JsonValueKind.False;
    var body = BuildBody(requestOptions, model, maxTokens, useStream);

    var requestId = requestOptions["requestId"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["requestId"]!.GetValue<string>()
      : Guid.NewGuid().ToString();
    var endUserId = requestOptions["endUserId"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["endUserId"]!.GetValue<string>()
      : null;

    var url = $"{baseUrl}/chat/completions";
    var serializedBody = body.ToJsonString(AiVendorSupport.WireJson);

    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    if (!cancel.CanBeCanceled || options?.TimeoutMs is not null)
      timeoutCts.CancelAfter(options?.TimeoutMs ?? DefaultTimeoutMs);
    var effectiveToken = timeoutCts.Token;

    HttpResponseMessage? response = null;
    try
    {
      for (int attempt = 0; attempt <= MaxRetries; attempt++)
      {
        response?.Dispose();
        response = null;

        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
          Content = new StringContent(serializedBody, Encoding.UTF8),
        };
        request.Content.Headers.ContentType = new("application/json");
        request.Headers.TryAddWithoutValidation("X-Mol-Request-Id", requestId);
        if (!string.IsNullOrEmpty(apiKey)) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);

        bool sendFailed = false;
        try
        {
          response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, effectiveToken);
        }
        catch (Exception) when (!effectiveToken.IsCancellationRequested)
        {
          options?.Logger?.Write(Severity.Error, "Local AI endpoint request failed");
          sendFailed = true;
        }
        if (sendFailed || response is null)
        {
          yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        int status = (int)response.StatusCode;
        if (status is 429 or 503)
        {
          var willRetry = attempt < MaxRetries;
          var hasRetryAfter = AiVendorSupport.TryParseRetryAfterSeconds(response, out var retryAfterSeconds);
          int delayMs = 0;
          if (willRetry)
          {
            int baseDelay = hasRetryAfter
              ? Math.Min(retryAfterSeconds * 1000, 60_000)
              : Math.Min(1000 * (1 << attempt), 30_000);
            int jitter = options?.Jitter?.Invoke() ?? Random.Shared.Next(500);
            delayMs = baseDelay + jitter;
          }

          try
          {
            options?.OnRateLimit?.Invoke(new AiRateLimitEvent(
              Name,
              model,
              status,
              attempt + 1,
              willRetry,
              delayMs,
              hasRetryAfter ? retryAfterSeconds : null));
          }
          catch (Exception) { options?.Logger?.Write(Severity.Warn, "onRateLimit callback threw"); }

          if (willRetry)
          {
            try { await (options?.Delay ?? Task.Delay)(delayMs, effectiveToken); }
            catch (OperationCanceledException) when (!cancel.IsCancellationRequested) { break; }
            if (effectiveToken.IsCancellationRequested) break;
            continue;
          }
        }
        break;
      }

      if (!response!.IsSuccessStatusCode)
      {
        int status = (int)response.StatusCode;
        string errorBody = "";
        try { errorBody = await response.Content.ReadAsStringAsync(effectiveToken); }
        catch (Exception) when (!effectiveToken.IsCancellationRequested) { }

        string detail = $"HTTP {status}";
        try
        {
          var parsed = JsonNode.Parse(errorBody) as JsonObject;
          if ((parsed?["error"] as JsonObject)?["message"]?.GetValueKind() == JsonValueKind.String &&
              parsed!["error"]!["message"]!.GetValue<string>() is { Length: > 0 } msg)
            detail = msg;
        }
        catch (JsonException)
        {
          if (errorBody.Length is > 0 and < 200) detail = errorBody;
        }

        string clientMessage = status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 or 403 => "AI service configuration error.",
          404 => "Local AI endpoint or model not found. Is the server running and the model pulled?",
          400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window.",
          400 => "AI request was invalid — check the model and request parameters.",
          503 or 502 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again.",
        };
        yield return AiVendorSupport.ErrorEvent(clientMessage);
        yield break;
      }

      var meta = new JsonObject { ["requestId"] = requestId, ["endpoint"] = baseUrl };
      if (response.Headers.TryGetValues("x-request-id", out var xrids) && xrids.FirstOrDefault() is { Length: > 0 } xrid)
        meta["traceId"] = xrid;
      else if (response.Headers.TryGetValues("request-id", out var rids) && rids.FirstOrDefault() is { Length: > 0 } rid)
        meta["traceId"] = rid;

      if (!useStream)
      {
        JsonObject? data = null;
        bool parseFailed = false;
        try
        {
          var text = await response.Content.ReadAsStringAsync(effectiveToken);
          data = JsonNode.Parse(text) as JsonObject ?? throw new JsonException("Not a JSON object.");
        }
        catch (Exception) when (!effectiveToken.IsCancellationRequested)
        {
          parseFailed = true;
        }
        if (parseFailed)
        {
          yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
          yield break;
        }
        foreach (var evt in ParseNonStreaming(data!, meta)) yield return evt;
        yield break;
      }

      await using var enumerator = ParseStreaming(response, meta, endUserId, effectiveToken).GetAsyncEnumerator(effectiveToken);
      bool midStreamFailed = false;
      while (true)
      {
        bool hasNext;
        try { hasNext = await enumerator.MoveNextAsync(); }
        catch (Exception) when (!effectiveToken.IsCancellationRequested)
        {
          midStreamFailed = true;
          break;
        }
        if (!hasNext) break;
        yield return enumerator.Current;
      }
      if (midStreamFailed)
        yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
    }
    finally
    {
      response?.Dispose();
    }
  }

  private static IEnumerable<JsonObject> ParseNonStreaming(JsonObject data, JsonObject meta)
  {
    if (data["id"]?.GetValueKind() == JsonValueKind.String && data["id"]!.GetValue<string>() is { Length: > 0 } id)
      meta["responseId"] = id;
    if (data["model"]?.GetValueKind() == JsonValueKind.String && data["model"]!.GetValue<string>() is { Length: > 0 } mdl)
      meta["model"] = mdl;

    var message = ((data["choices"] as JsonArray)?.FirstOrDefault() as JsonObject)?["message"] as JsonObject;
    var thinking = AiVendorSupport.GetString(message, "reasoning_content")
      ?? AiVendorSupport.GetString(message, "reasoning");
    if (!string.IsNullOrEmpty(thinking))
      yield return new JsonObject { ["type"] = "thinking", ["content"] = thinking };

    if (AiVendorSupport.GetString(message, "content") is { Length: > 0 } text)
      yield return new JsonObject { ["type"] = "text", ["content"] = text };

    if (message?["tool_calls"] is JsonArray toolCalls)
    {
      foreach (var item in toolCalls)
      {
        if (item is not JsonObject call) continue;
        var fn = call["function"] as JsonObject;
        yield return new JsonObject
        {
          ["type"] = "tool_use",
          ["id"] = call["id"]?.ToString() ?? "",
          ["name"] = fn?["name"]?.ToString() ?? "",
          ["input"] = ParseToolInputSafe(AiVendorSupport.GetString(fn, "arguments")),
        };
      }
    }

    var rawUsage = data["usage"] as JsonObject;
    var prompt = AiVendorSupport.TryGetInt(rawUsage?["prompt_tokens"], out var p) ? p : 0;
    var completion = AiVendorSupport.TryGetInt(rawUsage?["completion_tokens"], out var c) ? c : 0;
    var cached = AiVendorSupport.TryGetInt((rawUsage?["prompt_tokens_details"] as JsonObject)?["cached_tokens"], out var ca) ? ca : 0;
    var usage = new JsonObject
    {
      ["inputTokens"] = Math.Max(0, prompt - cached),
      ["outputTokens"] = completion,
      ["cacheReadInputTokens"] = cached,
    };
    if (AiVendorSupport.TryGetInt((rawUsage?["completion_tokens_details"] as JsonObject)?["reasoning_tokens"], out var r))
      usage["reasoningOutputTokens"] = r;

    yield return new JsonObject { ["type"] = "done", ["usage"] = usage, ["provider"] = meta };
  }

  private async IAsyncEnumerable<JsonObject> ParseStreaming(
    HttpResponseMessage response,
    JsonObject meta,
    string? endUserId,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    if (AiVendorSupport.IsNullBody(response))
    {
      yield return AiVendorSupport.ErrorEvent("No response body from the local AI endpoint.", "ai.error.noResponseBody");
      yield break;
    }

    await using var bodyStream = await response.Content.ReadAsStreamAsync(cancel);
    var decoder = Encoding.UTF8.GetDecoder();
    var byteBuffer = new byte[8192];
    var charBuffer = new char[8192];
    var lineBuffer = "";
    var state = new StreamState();

    while (true)
    {
      int read = await bodyStream.ReadAsync(byteBuffer, cancel);
      if (read == 0) break;

      int chars = decoder.GetChars(byteBuffer, 0, read, charBuffer, 0, flush: false);
      lineBuffer += new string(charBuffer, 0, chars);
      var lines = lineBuffer.Split('\n');
      lineBuffer = lines[^1];

      bool yielded = false;
      for (int i = 0; i < lines.Length - 1; i++)
      {
        foreach (var evt in ProcessSseLine(lines[i], state, meta, endUserId))
        {
          yielded = true;
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
      if (!yielded) yield return new JsonObject { ["type"] = "keep_alive" };
    }

    int trailing = decoder.GetChars(byteBuffer, 0, 0, charBuffer, 0, flush: true);
    if (trailing > 0) lineBuffer += new string(charBuffer, 0, trailing);
    if (!string.IsNullOrWhiteSpace(lineBuffer))
    {
      foreach (var line in lineBuffer.Split('\n'))
      {
        foreach (var evt in ProcessSseLine(line, state, meta, endUserId))
        {
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
    }

    foreach (var tool in state.PendingTools.Values)
    {
      yield return new JsonObject
      {
        ["type"] = "tool_use",
        ["id"] = tool.Id,
        ["name"] = tool.Name,
        ["input"] = ParseToolInputSafe(tool.ArgsJson.ToString()),
      };
    }
    state.PendingTools.Clear();

    var usage = new JsonObject
    {
      ["inputTokens"] = Math.Max(0, state.InputTokens - state.CachedTokens),
      ["outputTokens"] = state.OutputTokens,
      ["cacheReadInputTokens"] = state.CachedTokens,
    };
    if (state.ReasoningOutputTokens is int r) usage["reasoningOutputTokens"] = r;

    yield return new JsonObject { ["type"] = "done", ["usage"] = usage, ["provider"] = meta };
  }

  private static IEnumerable<JsonObject> ProcessSseLine(string line, StreamState state, JsonObject meta, string? endUserId)
  {
    if (!line.StartsWith("data: ", StringComparison.Ordinal)) yield break;
    var json = line[6..].Trim();
    if (json == "[DONE]") yield break;

    JsonObject? ev;
    try { ev = JsonNode.Parse(json) as JsonObject; }
    catch (JsonException) { yield break; }
    if (ev == null) yield break;

    if (ev["id"]?.GetValueKind() == JsonValueKind.String) meta["responseId"] = ev["id"]!.GetValue<string>();
    if (ev["model"]?.GetValueKind() == JsonValueKind.String) meta["model"] = ev["model"]!.GetValue<string>();

    var echoedUser = ev["user"]?.GetValueKind() == JsonValueKind.String ? ev["user"]!.GetValue<string>() : null;
    var echoedReq = ev["request_id"]?.GetValueKind() == JsonValueKind.String
      ? ev["request_id"]!.GetValue<string>()
      : ev["requestId"]?.GetValueKind() == JsonValueKind.String
        ? ev["requestId"]!.GetValue<string>()
        : null;
    if ((echoedUser != null && endUserId != null && echoedUser != endUserId) ||
        (echoedReq != null && echoedReq != meta["requestId"]?.GetValue<string>()))
    {
      yield return AiVendorSupport.ErrorEvent("AI service error. Please try again.");
      yield break;
    }

    if (ev["error"] is JsonObject streamErr)
    {
      var detail = $"{streamErr["code"] ?? streamErr["type"]} {streamErr["message"]}";
      var msg = StreamOverloadPattern.IsMatch(detail)
        ? "AI service is temporarily overloaded. Please try again in a moment."
        : StreamRateLimitPattern.IsMatch(detail)
          ? "AI rate limit exceeded. Please try again shortly."
          : "AI service error. Please try again.";
      yield return AiVendorSupport.ErrorEvent(msg);
      yield break;
    }

    if (ev["choices"] is JsonArray choices)
    {
      foreach (var cNode in choices)
      {
        if (cNode is not JsonObject choice || choice["delta"] is not JsonObject delta) continue;
        var thinking = delta["reasoning_content"]?.GetValueKind() == JsonValueKind.String
          ? delta["reasoning_content"]!.GetValue<string>()
          : delta["reasoning"]?.GetValueKind() == JsonValueKind.String
            ? delta["reasoning"]!.GetValue<string>()
            : null;
        if (!string.IsNullOrEmpty(thinking))
          yield return new JsonObject { ["type"] = "thinking", ["content"] = thinking };
        if (delta["content"]?.GetValueKind() == JsonValueKind.String && delta["content"]!.GetValue<string>() is { Length: > 0 } text)
          yield return new JsonObject { ["type"] = "text", ["content"] = text };

        if (delta["tool_calls"] is JsonArray toolCalls)
        {
          foreach (var tcNode in toolCalls)
          {
            if (tcNode is not JsonObject call) continue;
            var idx = AiVendorSupport.TryGetInt(call["index"], out var i) ? i : 0;
            var fn = call["function"] as JsonObject;
            if (!state.PendingTools.TryGetValue(idx, out var pending))
            {
              pending = new PendingTool(call["id"]?.ToString() ?? "");
              state.PendingTools[idx] = pending;
            }
            if (call["id"]?.ToString() is { Length: > 0 } cid) pending.Id = cid;
            if (fn?["name"]?.ToString() is { Length: > 0 } cname) pending.Name = cname;
            if (!pending.Started && pending.Id.Length > 0 && pending.Name.Length > 0)
            {
              pending.Started = true;
              yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = pending.Id, ["name"] = pending.Name };
            }
            if (AiVendorSupport.GetString(fn, "arguments") is { Length: > 0 } argsChunk)
            {
              pending.ArgsJson.Append(argsChunk);
              yield return new JsonObject
              {
                ["type"] = "tool_input_delta",
                ["id"] = pending.Id,
                ["chars"] = argsChunk.Length,
                ["text"] = argsChunk,
              };
            }
          }
        }
      }
    }

    if (ev["usage"] is JsonObject usage)
    {
      if (AiVendorSupport.TryGetInt((usage["completion_tokens_details"] as JsonObject)?["reasoning_tokens"], out var r))
        state.ReasoningOutputTokens = r;
      if (AiVendorSupport.TryGetInt(usage["prompt_tokens"], out var pt)) state.InputTokens = pt;
      if (AiVendorSupport.TryGetInt(usage["completion_tokens"], out var ct)) state.OutputTokens = ct;
      if (AiVendorSupport.TryGetInt((usage["prompt_tokens_details"] as JsonObject)?["cached_tokens"], out var cached))
        state.CachedTokens = cached;
    }
  }
}

// ─── @molecule/api-ai-agents-llm ──────────────────────────────────────────────

public sealed record AgentToolDefinition(
  string Name,
  string Description,
  JsonNode Parameters,
  Func<JsonNode?, Task<object?>> Execute);

public sealed record AgentToolCall(
  string Id,
  string Name,
  JsonNode? Input,
  object? Result,
  bool IsError = false);

public sealed record AgentStep(
  string? Text,
  AgentToolCall[] ToolCalls);

public sealed record AgentTokenUsage(
  int InputTokens,
  int OutputTokens,
  int? CacheCreationInputTokens = null,
  int? CacheReadInputTokens = null);

public sealed record AgentRunResult(
  string Output,
  AgentStep[] Steps,
  AgentTokenUsage Usage);

public sealed class AgentRunException(
  string message,
  AgentTokenUsage usage,
  AgentStep[] steps,
  Exception? innerException = null) : Exception(message, innerException)
{
  public AgentTokenUsage Usage => usage;
  public AgentStep[] Steps => steps;
}

public sealed record AgentRunInput(
  string? Task = null,
  JsonArray? Messages = null,
  string? System = null,
  AgentToolDefinition[]? Tools = null,
  double? MaxSteps = null,
  string? Model = null,
  int? MaxTokens = null,
  string? Provider = null,
  double? Temperature = null,
  JsonObject? Thinking = null,
  bool? Stream = null,
  JsonObject? CacheControl = null,
  double? MaxToolResultChars = null,
  bool? FinalSynthesisOnBudgetExhaustion = null,
  Action<JsonObject>? OnEvent = null,
  CancellationToken CancellationToken = default);

public interface IAiAgentsProvider
{
  string Name { get; }
  Task<AgentRunResult> RunAsync(AgentRunInput input);
}

public sealed class LlmAgentsProvider(ChatProviders chat, IChatProvider? direct = null, ITranslator? translator = null) : IAiAgentsProvider
{
  public string Name => "llm";

  private string T(string key, string defaultValue, IReadOnlyDictionary<string, string>? values = null) =>
    translator != null
      ? translator.T(key, values, defaultValue)
      : values == null ? defaultValue : SimpleTranslator.Interpolate(defaultValue, values);

  private sealed class MutableUsage
  {
    public int InputTokens;
    public int OutputTokens;
    public int? CacheCreationInputTokens;
    public int? CacheReadInputTokens;

    public void Add(JsonObject? delta)
    {
      if (delta == null) return;
      if (AiVendorSupport.TryGetInt(delta["inputTokens"], out var i)) InputTokens += i;
      if (AiVendorSupport.TryGetInt(delta["outputTokens"], out var o)) OutputTokens += o;
      if (delta["cacheCreationInputTokens"] != null && AiVendorSupport.TryGetInt(delta["cacheCreationInputTokens"], out var cw))
        CacheCreationInputTokens = (CacheCreationInputTokens ?? 0) + cw;
      if (delta["cacheReadInputTokens"] != null && AiVendorSupport.TryGetInt(delta["cacheReadInputTokens"], out var cr))
        CacheReadInputTokens = (CacheReadInputTokens ?? 0) + cr;
    }

    public AgentTokenUsage Snapshot() => new(InputTokens, OutputTokens, CacheCreationInputTokens, CacheReadInputTokens);
  }

  private sealed record DrainedTurn(string Text, string? Reasoning, List<(string Id, string Name, JsonNode? Input)> ToolUses, string? ErrorMessage);

  public static string StringifyResult(object? result)
  {
    if (result is string s) return s;
    if (result is null) return "null";
    if (result is JsonNode node) return node.ToJsonString(AiVendorSupport.WireJson);
    try { return JsonSerializer.Serialize(result, AiVendorSupport.WireJson); }
    catch (Exception) { return result.ToString() ?? ""; }
  }

  public string BoundToolResult(string serialized, int? maxChars)
  {
    if (maxChars == null || serialized.Length <= maxChars.Value) return serialized;
    int end = maxChars.Value;
    if (end > 0 && serialized[end - 1] is >= '\ud800' and <= '\udbff') end -= 1;
    var note = T(
      "ai-agents.toolResultTruncated",
      "\n\n[Truncated: {{shown}} of {{total}} characters shown. The complete result is retained outside this conversation; call the tool again with a narrower range or smaller scope to read the rest.]",
      new Dictionary<string, string>
      {
        ["shown"] = end.ToString(CultureInfo.InvariantCulture),
        ["total"] = serialized.Length.ToString(CultureInfo.InvariantCulture),
      });
    return serialized[..end] + note;
  }

  private async Task<DrainedTurn> DrainStreamAsync(IAsyncEnumerable<JsonObject> stream, MutableUsage usage, Action<JsonObject>? onEvent, CancellationToken cancel)
  {
    var text = new StringBuilder();
    StringBuilder? reasoning = null;
    var toolUses = new List<(string Id, string Name, JsonNode? Input)>();
    string? errorMessage = null;
    bool sawDone = false;
    JsonObject? lastSnapshot = null;

    try
    {
      await foreach (var evt in stream.WithCancellation(cancel))
      {
        switch (evt["type"]?.GetValue<string>())
        {
          case "text":
            if (evt["content"]?.GetValueKind() == JsonValueKind.String) text.Append(evt["content"]!.GetValue<string>());
            break;
          case "thinking":
            if (evt["content"]?.GetValueKind() == JsonValueKind.String)
            {
              reasoning ??= new StringBuilder();
              reasoning.Append(evt["content"]!.GetValue<string>());
            }
            break;
          case "tool_use":
            toolUses.Add((
              evt["id"]?.GetValue<string>() ?? "",
              evt["name"]?.GetValue<string>() ?? "",
              evt["input"]?.DeepClone()));
            break;
          case "usage":
            lastSnapshot = evt["usage"] as JsonObject;
            break;
          case "error":
            errorMessage ??= evt["message"]?.GetValue<string>() ?? "";
            break;
          case "done":
            sawDone = true;
            usage.Add(evt["usage"] as JsonObject);
            break;
        }
        onEvent?.Invoke(evt);
      }
    }
    finally
    {
      if (!sawDone && lastSnapshot != null) usage.Add(lastSnapshot);
    }

    return new DrainedTurn(text.ToString(), reasoning?.ToString(), toolUses, errorMessage);
  }

  public async Task<AgentRunResult> RunAsync(AgentRunInput input)
  {
    var hasTask = !string.IsNullOrEmpty(input.Task);
    var hasMessages = input.Messages is { Count: > 0 };
    if (!hasTask && !hasMessages)
      throw new ArgumentException(T("ai-agents.error.noTaskOrMessages", "AgentRunInput requires a `task` string or a non-empty `messages` array."));
    if (hasTask && hasMessages)
      throw new ArgumentException(T("ai-agents.error.bothTaskAndMessages", "AgentRunInput accepts either `task` or `messages`, not both. Put the task in the `messages` history (as the last user message) or drop one of the two."));

    int? toolResultLimit = null;
    if (input.MaxToolResultChars.HasValue)
    {
      var floored = Math.Floor(input.MaxToolResultChars.Value);
      if (!double.IsFinite(floored) || floored < 1)
      {
        throw new ArgumentException(T(
          "ai-agents.error.invalidMaxToolResultChars",
          "`maxToolResultChars` must be a finite number of at least 1 character (received {{value}}; fractional values are floored).",
          new Dictionary<string, string> { ["value"] = input.MaxToolResultChars.Value.ToString(CultureInfo.InvariantCulture) }));
      }
      toolResultLimit = (int)floored;
    }

    var maxSteps = input.MaxSteps ?? 10;
    if (!double.IsFinite(maxSteps)) throw new ArgumentException("maxSteps must be finite");

    IChatProvider? ai = !string.IsNullOrEmpty(input.Provider)
      ? chat.GetProviderByName(input.Provider)
      : (direct ?? chat.RequireProvider());
    if (ai == null)
    {
      throw new InvalidOperationException(T(
        "ai-agents.error.aiProviderNotFound",
        "AI provider \"{{name}}\" is not bonded.",
        new Dictionary<string, string> { ["name"] = input.Provider ?? "" }));
    }

    var messages = hasMessages
      ? input.Messages!.DeepClone().AsArray()
      : new JsonArray(new JsonObject { ["role"] = "user", ["content"] = input.Task });

    JsonArray? toolSchemas = null;
    if (input.Tools is { Length: > 0 })
    {
      toolSchemas = new JsonArray();
      foreach (var tool in input.Tools)
      {
        toolSchemas.Add(new JsonObject
        {
          ["name"] = tool.Name,
          ["description"] = tool.Description,
          ["parameters"] = tool.Parameters.DeepClone(),
        });
      }
    }

    var steps = new List<AgentStep>();
    var usage = new MutableUsage();
    var lastText = "";

    async Task<DrainedTurn> ModelTurnAsync(bool offerTools, JsonObject[]? trailingMessages = null)
    {
      var reqMessages = messages.DeepClone().AsArray();
      if (trailingMessages != null)
        foreach (var tm in trailingMessages) reqMessages.Add(tm.DeepClone());

      var chatOptions = new JsonObject
      {
        ["messages"] = reqMessages,
        ["stream"] = input.Stream ?? true,
      };
      if (input.System != null) chatOptions["system"] = input.System;
      if (offerTools && toolSchemas != null) chatOptions["tools"] = toolSchemas.DeepClone();
      if (input.Model != null) chatOptions["model"] = input.Model;
      if (input.MaxTokens.HasValue) chatOptions["maxTokens"] = input.MaxTokens.Value;
      if (input.Temperature.HasValue) chatOptions["temperature"] = input.Temperature.Value;
      if (input.Thinking != null) chatOptions["thinking"] = input.Thinking.DeepClone();
      if (input.CacheControl != null) chatOptions["cacheControl"] = input.CacheControl.DeepClone();

      var turn = await DrainStreamAsync(ai.ChatAsync(chatOptions, input.CancellationToken), usage, input.OnEvent, input.CancellationToken);
      if (turn.ErrorMessage != null)
      {
        throw new InvalidOperationException(T(
          "ai-agents.error.providerError",
          "AI provider error during agent run: {{message}}",
          new Dictionary<string, string> { ["message"] = turn.ErrorMessage }));
      }
      return turn;
    }

    try
    {
      for (int step = 0; step < maxSteps; step++)
      {
        var turn = await ModelTurnAsync(offerTools: true);
        if (turn.Text.Length > 0) lastText = turn.Text;

        var assistantContent = new JsonArray();
        if (turn.Text.Length > 0) assistantContent.Add(new JsonObject { ["type"] = "text", ["text"] = turn.Text });
        foreach (var tu in turn.ToolUses)
        {
          assistantContent.Add(new JsonObject
          {
            ["type"] = "tool_use",
            ["id"] = tu.Id,
            ["name"] = tu.Name,
            ["input"] = tu.Input?.DeepClone(),
          });
        }
        var assistantMsg = new JsonObject { ["role"] = "assistant", ["content"] = assistantContent };
        if (turn.Reasoning != null) assistantMsg["reasoning"] = turn.Reasoning;
        messages.Add(assistantMsg);

        if (turn.ToolUses.Count == 0)
          return new AgentRunResult(turn.Text, steps.ToArray(), usage.Snapshot());

        var resultBlocks = new JsonArray();
        var toolCalls = new List<AgentToolCall>(turn.ToolUses.Count);
        foreach (var tu in turn.ToolUses)
        {
          if (input.CancellationToken.IsCancellationRequested)
            throw new OperationCanceledException(T("ai-agents.error.aborted", "Agent run aborted before tool execution completed."));

          var tool = input.Tools?.FirstOrDefault(candidate => candidate.Name == tu.Name);
          object? result;
          bool isError = false;
          if (tool == null)
          {
            result = $"Error: unknown tool \"{tu.Name}\".";
            isError = true;
          }
          else
          {
            try { result = await tool.Execute(tu.Input); }
            catch (Exception ex)
            {
              result = $"Error: {ex.Message}";
              isError = true;
            }
          }

          toolCalls.Add(new AgentToolCall(tu.Id, tu.Name, tu.Input?.DeepClone(), result, isError));
          resultBlocks.Add(new JsonObject
          {
            ["type"] = "tool_result",
            ["tool_use_id"] = tu.Id,
            ["content"] = BoundToolResult(StringifyResult(result), toolResultLimit),
          });
        }

        messages.Add(new JsonObject { ["role"] = "user", ["content"] = resultBlocks });
        steps.Add(new AgentStep(turn.Text.Length > 0 ? turn.Text : null, toolCalls.ToArray()));
      }

      if (input.FinalSynthesisOnBudgetExhaustion == true)
      {
        var instruction = T(
          "ai-agents.finalSynthesisInstruction",
          "The step budget is exhausted and no further tool calls are allowed. Do not request more tools. Answer now, using only the evidence already gathered in this conversation, and briefly state anything you had to leave unchecked.");
        var finalTurn = await ModelTurnAsync(
          offerTools: false,
          trailingMessages: [new JsonObject { ["role"] = "user", ["content"] = instruction }]);

        if (finalTurn.ToolUses.Count > 0)
        {
          throw new InvalidOperationException(T(
            "ai-agents.error.finalSynthesisToolRequest",
            "Agent step budget exhausted and the final synthesis turn requested another tool instead of answering; no further tool calls are allowed."));
        }
        if (string.IsNullOrWhiteSpace(finalTurn.Text))
        {
          if (!string.IsNullOrWhiteSpace(finalTurn.Reasoning))
          {
            throw new InvalidOperationException(T(
              "ai-agents.error.finalSynthesisEmptyReasoningOnly",
              "Agent step budget exhausted and the final synthesis turn returned only reasoning text and no answer."));
          }
          throw new InvalidOperationException(T(
            "ai-agents.error.finalSynthesisEmpty",
            "Agent step budget exhausted and the final synthesis turn produced no answer."));
        }
        return new AgentRunResult(finalTurn.Text, steps.ToArray(), usage.Snapshot());
      }

      var output = lastText.Length > 0
        ? lastText
        : T("ai-agents.stepBudgetExhausted", "Agent stopped: step budget exhausted before a final answer.");
      return new AgentRunResult(output, steps.ToArray(), usage.Snapshot());
    }
    catch (Exception ex)
    {
      throw new AgentRunException(ex.Message, usage.Snapshot(), steps.ToArray(), ex);
    }
  }
}

// ─── @molecule/api-ocr-teleocr ────────────────────────────────────────────────

public sealed class TeleOcrTruncatedException(string partialText, int maxOutputTokens)
  : Exception($"TeleOCR output reached the {maxOutputTokens}-token limit; the transcription is truncated.")
{
  public string PartialText => partialText;
  public int MaxOutputTokens => maxOutputTokens;
}

public sealed record TeleOcrOptions(
  IChatProvider? Ai = null,
  string? Model = null,
  int? MaxOutputTokens = null);

public sealed class TeleOcrProvider : IOcr
{
  public const string DefaultModel = "StarDoc-AI/TeleOCR";
  public const int DefaultMaxOutputTokens = 4096;
  public const string SystemPrompt = "You are a helpful assistant.";
  public const int LayoutImageSize = 1036;

  public static readonly IReadOnlyDictionary<string, string> Prompts = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["text"] = "Please output the text content from the image.",
    ["table"] = "This is the image of a table. Please output the table in OTSL format.",
    ["formula"] = "Please write out the expression of the formula in the image using LaTeX format.",
    ["code"] = "The image contains a code snippet, please output the parsing result.",
    ["layout"] = "Analyze the image layout.",
    ["distortedLayout"] = "\nMulti-point Layout Segmentation Analysis.",
    ["scientificFigure"] = "This is a scientific figure. Please extract the table implied by this figure.",
  };

  private const string Nl = "<nl>";
  private const string Fcel = "<fcel>";
  private const string Ecel = "<ecel>";
  private const string Lcel = "<lcel>";
  private const string Ucel = "<ucel>";
  private const string Xcel = "<xcel>";

  public static readonly string[] OtslTokens = [Nl, Fcel, Ecel, Lcel, Ucel, Xcel];
  private static readonly HashSet<string> TokenSet = new(OtslTokens, StringComparer.Ordinal);
  private static readonly Regex TokenPattern = new("(<nl>|<fcel>|<ecel>|<lcel>|<ucel>|<xcel>)", RegexOptions.CultureInvariant);

  private readonly ChatProviders? chat;
  private readonly IConfiguration? config;
  private readonly TeleOcrOptions options;

  public TeleOcrProvider(ChatProviders? chat = null, IConfiguration? config = null, TeleOcrOptions? options = null)
  {
    this.chat = chat;
    this.config = config;
    this.options = options ?? new TeleOcrOptions();
  }

  public string Name => "teleocr";

  private sealed record TableCell(string Text, int StartRow, int EndRow, int StartCol, int EndCol, int RowSpan, int ColSpan);

  private static int CountRight(List<List<string>> rows, int rowIdx, int colIdx)
  {
    if (rowIdx < 0 || rowIdx >= rows.Count) return 0;
    var row = rows[rowIdx];
    int span = 0;
    while (colIdx < row.Count && (row[colIdx] == Lcel || row[colIdx] == Xcel))
    {
      span++;
      colIdx++;
    }
    return span;
  }

  private static int CountDown(List<List<string>> rows, int rowIdx, int colIdx)
  {
    int span = 0;
    while (rowIdx < rows.Count && colIdx < rows[rowIdx].Count && (rows[rowIdx][colIdx] == Ucel || rows[rowIdx][colIdx] == Xcel))
    {
      span++;
      rowIdx++;
    }
    return span;
  }

  private static string EscapeHtml(string text) => text
    .Replace("&", "&amp;", StringComparison.Ordinal)
    .Replace("<", "&lt;", StringComparison.Ordinal)
    .Replace(">", "&gt;", StringComparison.Ordinal)
    .Replace("\"", "&quot;", StringComparison.Ordinal)
    .Replace("'", "&#x27;", StringComparison.Ordinal);

  public static string ConvertOtslToHtml(string otsl)
  {
    if (otsl.StartsWith("<table", StringComparison.Ordinal) && otsl.EndsWith("</table>", StringComparison.Ordinal))
      return otsl;

    var tokens = TokenPattern.Matches(otsl).Select(m => m.Value).ToList();
    var parts = TokenPattern.Split(otsl).Where(p => !string.IsNullOrWhiteSpace(p)).ToList();

    var rows = new List<List<string>>();
    var current = new List<string>();
    foreach (var token in tokens)
    {
      if (token == Nl)
      {
        if (current.Count > 0) rows.Add(current);
        current = [];
      }
      else
      {
        current.Add(token);
      }
    }
    if (current.Count > 0) rows.Add(current);
    if (rows.Count == 0) return "";

    var maxCols = rows.Max(r => r.Count);
    foreach (var row in rows)
      while (row.Count < maxCols) row.Add(Ecel);

    var cells = new List<TableCell>();
    int rowIdx = 0;
    int colIdx = 0;
    for (int idx = 0; idx < parts.Count; idx++)
    {
      var part = parts[idx];
      if (part is Fcel or Ecel)
      {
        var text = "";
        var rightOffset = 1;
        if (part != Ecel && idx + 1 < parts.Count && !TokenSet.Contains(parts[idx + 1]))
        {
          text = parts[idx + 1].Trim();
          rightOffset = 2;
        }
        var nextRight = idx + rightOffset < parts.Count ? parts[idx + rightOffset] : "";
        var below = rowIdx + 1 < rows.Count ? rows[rowIdx + 1] : null;
        var nextBottom = below != null && colIdx < below.Count ? below[colIdx] : "";
        var colSpan = 1 + (nextRight is Lcel or Xcel ? CountRight(rows, rowIdx, colIdx + 1) : 0);
        var rowSpan = 1 + (nextBottom is Ucel or Xcel ? CountDown(rows, rowIdx + 1, colIdx) : 0);
        cells.Add(new TableCell(text, rowIdx, rowIdx + rowSpan, colIdx, colIdx + colSpan, rowSpan, colSpan));
      }
      if (part is Fcel or Ecel or Lcel or Ucel or Xcel)
      {
        colIdx++;
      }
      else if (part == Nl)
      {
        rowIdx++;
        colIdx = 0;
      }
    }

    if (cells.Count == 0) return "";

    var width = rows[0].Count;
    var grid = new TableCell?[rows.Count, width];
    foreach (var cell in cells)
    {
      for (int r = cell.StartRow; r < Math.Min(cell.EndRow, rows.Count); r++)
        for (int c = cell.StartCol; c < Math.Min(cell.EndCol, width); c++)
          grid[r, c] = cell;
    }

    var sb = new StringBuilder("<table>");
    for (int r = 0; r < rows.Count; r++)
    {
      sb.Append("<tr>");
      for (int c = 0; c < width; c++)
      {
        var cell = grid[r, c];
        if (cell == null || cell.StartRow != r || cell.StartCol != c) continue;
        sb.Append("<td");
        if (cell.RowSpan > 1) sb.Append(" rowspan=\"").Append(cell.RowSpan.ToString(CultureInfo.InvariantCulture)).Append('"');
        if (cell.ColSpan > 1) sb.Append(" colspan=\"").Append(cell.ColSpan.ToString(CultureInfo.InvariantCulture)).Append('"');
        sb.Append('>').Append(EscapeHtml(cell.Text.Trim())).Append("</td>");
      }
      sb.Append("</tr>");
    }
    sb.Append("</table>");
    return sb.ToString();
  }

  public static string FormatFormula(string latex)
  {
    var content = latex.Trim();
    if (content.StartsWith(@"\[", StringComparison.Ordinal)) content = content[2..];
    if (content.EndsWith(@"\]", StringComparison.Ordinal)) content = content[..^2];
    content = content.Trim();
    if (!(content.StartsWith('$') && content.EndsWith('$'))) content = $"$${content}$$";
    return content;
  }

  public async Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null)
  {
    _ = language;
    var ai = options.Ai ?? chat?.RequireProvider()
      ?? throw new InvalidOperationException("AI provider not configured. Bond an AI provider first.");
    var envModel = config?["TELEOCR_MODEL"];
    var model = options.Model ?? (string.IsNullOrEmpty(envModel) ? DefaultModel : envModel);
    var maxTokens = options.MaxOutputTokens ?? DefaultMaxOutputTokens;

    var request = new JsonObject
    {
      ["system"] = SystemPrompt,
      ["messages"] = new JsonArray(new JsonObject
      {
        ["role"] = "user",
        ["content"] = new JsonArray(
          new JsonObject { ["type"] = "image", ["mediaType"] = mimeType, ["data"] = Convert.ToBase64String(data) },
          new JsonObject { ["type"] = "text", ["text"] = Prompts["text"] }),
      }),
      ["model"] = model,
      ["temperature"] = 0,
      ["maxTokens"] = maxTokens,
    };

    var answer = new StringBuilder();
    int outputTokens = 0;
    await foreach (var evt in ai.ChatAsync(request))
    {
      var type = evt["type"]?.GetValue<string>();
      if (type == "text" && evt["content"]?.GetValueKind() == JsonValueKind.String)
      {
        answer.Append(evt["content"]!.GetValue<string>());
      }
      else if (type is "usage" or "done" && AiVendorSupport.TryGetInt((evt["usage"] as JsonObject)?["outputTokens"], out var ot))
      {
        outputTokens = Math.Max(outputTokens, ot);
      }
      else if (type == "error")
      {
        throw new GenerationException($"TeleOCR model error: {evt["message"]}", evt["errorKey"]?.ToString());
      }
    }

    var text = answer.ToString().Trim();
    if (outputTokens >= maxTokens) throw new TeleOcrTruncatedException(text, maxTokens);
    return new JsonObject
    {
      ["text"] = text,
      ["pages"] = new JsonArray(new JsonObject { ["pageNumber"] = 1, ["text"] = text }),
    };
  }
}

// ─── Shared exception for MADLAD & Bergamot ───────────────────────────────────

public sealed class TranslationCodeException(
  string message,
  string? code = null,
  int? status = null,
  string? sourceLang = null,
  string? targetLang = null,
  Exception? innerException = null) : Exception(message, innerException)
{
  public string? Code => code;
  public int? Status => status;
  public string? SourceLang => sourceLang;
  public string? TargetLang => targetLang;
}

// ─── @molecule/api-ai-translation-madlad ──────────────────────────────────────

public sealed record MadladOptions(
  string? BaseUrl = null,
  string? ApiKey = null,
  int BatchSize = 32,
  int BeamSize = 1,
  int MaxLength = 256,
  int TimeoutMs = 10 * 60 * 1000,
  Func<int, CancellationToken, Task>? Delay = null);

public sealed record MadladMarkerForm(string Name, Func<int, string> Write, Regex Find);

public sealed class MadladTranslationProvider : ILanguageTranslation
{
  public const string DefaultBaseUrl = "http://127.0.0.1:8765";
  private const int MaxRetries = 3;

  private static readonly Regex ChineseTraditional = new(@"-(hant|tw|hk|mo)(-|$)", RegexOptions.CultureInvariant);
  private static readonly Regex TranslatablePattern = new(@"[\p{L}\p{N}]", RegexOptions.CultureInvariant);
  private static readonly Regex LeadingSpaces = new(@"^\s*", RegexOptions.CultureInvariant);
  private static readonly Regex TrailingSpaces = new(@"\s*$", RegexOptions.CultureInvariant);

  public static readonly MadladMarkerForm[] MarkerForms =
  [
    new("brackets", i => $"[{i}]", new Regex(@"\[\s*(\d+)\s*\]", RegexOptions.CultureInvariant)),
    new("xml", i => $"<x{i}/>", new Regex(@"<\s*x\s*(\d+)\s*/?\s*>", RegexOptions.CultureInvariant)),
    new("tokens", i => $"⟦{i}⟧", new Regex(@"⟦\s*(\d+)\s*⟧", RegexOptions.CultureInvariant)),
  ];

  private readonly HttpClient http;
  private readonly string baseUrl;
  private readonly string apiKey;
  private readonly MadladOptions options;
  private readonly Lock langGate = new();
  private Task<string[]>? languagesTask;
  private long charactersTranslated;

  public MadladTranslationProvider(HttpClient http, IConfiguration? config = null, MadladOptions? options = null)
  {
    this.http = http;
    this.options = options ?? new MadladOptions();
    baseUrl = (this.options.BaseUrl ?? config?["MADLAD_BASE_URL"] ?? DefaultBaseUrl).TrimEnd('/');
    apiKey = this.options.ApiKey ?? config?["MADLAD_API_KEY"] ?? "";
  }

  public string Name => "madlad";

  public static string ToMadladLanguage(string code, IReadOnlySet<string>? known = null)
  {
    var trimmed = code.Trim();
    if (known?.Contains(trimmed) == true) return trimmed;
    var lower = trimmed.ToLowerInvariant().Replace('_', '-');
    var chinese = lower switch
    {
      "zh" or "zh-cn" or "zh-sg" or "zh-hans" => "zh",
      "zh-tw" or "zh-hk" or "zh-mo" or "zh-hant" => "zh_Hant",
      _ when lower.StartsWith("zh-", StringComparison.Ordinal) => ChineseTraditional.IsMatch(lower) ? "zh_Hant" : "zh",
      _ => null,
    };
    if (chinese != null) return chinese;
    var baseCode = lower.Split('-')[0];
    return baseCode switch
    {
      "nb" => "no",
      "iw" => "he",
      "in" => "id",
      "tl" => "fil",
      _ => baseCode,
    };
  }

  public static string LanguageName(string code) => AiVendorSupport.DisplayLanguageName(code, replaceUnderscore: true);

  private static Regex? ProtectPattern(string[] protect)
  {
    var tokens = protect.Where(t => t.Length > 0).Distinct(StringComparer.Ordinal).OrderByDescending(t => t.Length).Select(Regex.Escape).ToArray();
    return tokens.Length > 0 ? new Regex(string.Join("|", tokens), RegexOptions.CultureInvariant) : null;
  }

  public static (string[] Pieces, string[] Originals) SplitProtected(string text, string[] protect)
  {
    var pattern = ProtectPattern(protect);
    var pieces = new List<string>();
    var originals = new List<string>();
    int last = 0;
    if (pattern != null)
    {
      foreach (Match match in pattern.Matches(text))
      {
        pieces.Add(text[last..match.Index]);
        originals.Add(match.Value);
        last = match.Index + match.Length;
      }
    }
    pieces.Add(text[last..]);
    return (pieces.ToArray(), originals.ToArray());
  }

  public static string MaskWith(string[] pieces, MadladMarkerForm form)
  {
    var sb = new StringBuilder();
    for (int i = 0; i < pieces.Length; i++)
    {
      if (i > 0) sb.Append(form.Write(i - 1));
      sb.Append(pieces[i]);
    }
    return sb.ToString();
  }

  public static bool MarkersIntact(string translated, int count, MadladMarkerForm form)
  {
    var found = form.Find.Matches(translated)
      .Select(m => int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : -1)
      .Order()
      .ToArray();
    if (found.Length != count) return false;
    for (int i = 0; i < count; i++)
      if (found[i] != i) return false;
    return true;
  }

  public static string UnmaskWith(string translated, string[] originals, MadladMarkerForm form) =>
    form.Find.Replace(translated, m =>
      int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var idx) && idx < originals.Length
        ? originals[idx]
        : m.Value);

  public static bool IsTranslatable(string piece) => TranslatablePattern.IsMatch(piece);

  public static string AssemblePieces(string[] pieces, string[] translatedPieces, string[] originals)
  {
    var sb = new StringBuilder();
    for (int i = 0; i < pieces.Length; i++)
    {
      if (i > 0) sb.Append(originals[i - 1]);
      var piece = pieces[i];
      if (!IsTranslatable(piece))
      {
        sb.Append(piece);
      }
      else
      {
        var lead = LeadingSpaces.Match(piece).Value;
        var trail = TrailingSpaces.Match(piece).Value;
        sb.Append(lead).Append(translatedPieces[i].Trim()).Append(trail);
      }
    }
    return sb.ToString();
  }

  private async Task<JsonObject> RequestAsync(HttpMethod method, string path, JsonObject? body, CancellationToken cancel)
  {
    var url = $"{baseUrl}{path}";
    Exception? lastError = null;
    for (int attempt = 0; attempt <= MaxRetries; attempt++)
    {
      if (attempt > 0)
        await (options.Delay ?? Task.Delay)(500 * (1 << attempt), cancel);

      HttpResponseMessage response;
      try
      {
        using var req = new HttpRequestMessage(method, url);
        if (!string.IsNullOrEmpty(apiKey)) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        if (body != null)
          req.Content = new StringContent(body.ToJsonString(AiVendorSupport.WireJson), Encoding.UTF8, "application/json");
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        timeoutCts.CancelAfter(options.TimeoutMs);
        response = await http.SendAsync(req, timeoutCts.Token);
      }
      catch (Exception ex) when (!cancel.IsCancellationRequested)
      {
        lastError = ex;
        continue;
      }

      using (response)
      {
        var text = await response.Content.ReadAsStringAsync(cancel);
        if (response.IsSuccessStatusCode)
          return JsonNode.Parse(text)?.AsObject() ?? new JsonObject();

        int status = (int)response.StatusCode;
        var detail = text.Length > 0 ? text[..Math.Min(200, text.Length)] : $"HTTP {status}";
        try
        {
          if (JsonNode.Parse(text) is JsonObject errObj && AiVendorSupport.GetString(errObj, "error") is { } errMsg)
            detail = errMsg;
        }
        catch (JsonException) { }

        var err = new TranslationCodeException($"MADLAD sidecar {path} error ({status}): {detail}", status: status);
        if (status is not (502 or 503 or 504)) throw err;
        lastError = err;
      }
    }

    throw new TranslationCodeException($"MADLAD sidecar at {baseUrl} did not answer {path}", innerException: lastError);
  }

  private Task<string[]> LanguagesAsync(CancellationToken cancel)
  {
    lock (langGate)
    {
      languagesTask ??= FetchLanguagesAsync(cancel);
      return languagesTask;
    }
  }

  private async Task<string[]> FetchLanguagesAsync(CancellationToken cancel)
  {
    try
    {
      var body = await RequestAsync(HttpMethod.Get, "/languages", null, cancel);
      return (body["languages"] as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [];
    }
    catch
    {
      lock (langGate) languagesTask = null;
      throw;
    }
  }

  private async Task<string[]> SendAsync(string[] texts, string target, CancellationToken cancel)
  {
    var size = Math.Max(1, options.BatchSize);
    var output = new List<string>(texts.Length);
    for (int i = 0; i < texts.Length; i += size)
    {
      var slice = texts[i..Math.Min(texts.Length, i + size)];
      var body = await RequestAsync(
        HttpMethod.Post,
        "/translate",
        new JsonObject
        {
          ["texts"] = JsonSerializer.SerializeToNode(slice),
          ["target"] = target,
          ["beamSize"] = options.BeamSize,
          ["maxLength"] = options.MaxLength,
        },
        cancel);
      foreach (var item in (body["translations"] as JsonArray) ?? new JsonArray())
        output.Add(item!.GetValue<string>());
    }
    return output.ToArray();
  }

  public async Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default)
  {
    string[] texts = input["text"] is JsonArray arr ? arr.Deserialize<string[]>()! : [input["text"]!.ToString()];
    var detectedSourceLang = input["sourceLang"]?.ToString() ?? "";
    if (texts.Length == 0) return new JsonObject { ["translations"] = new JsonArray() };

    var known = new HashSet<string>(await LanguagesAsync(cancel), StringComparer.Ordinal);
    var targetLang = input["targetLang"]!.ToString();
    var target = ToMadladLanguage(targetLang, known);
    if (!known.Contains(target))
    {
      throw new TranslationCodeException(
        $"MADLAD-400 has no target language \"{targetLang}\" (looked for <2{target}>).",
        code: "UNSUPPORTED_LANGUAGE",
        targetLang: targetLang);
    }

    Interlocked.Add(ref charactersTranslated, texts.Sum(t => (long)t.Length));
    var protect = input["protect"]?.Deserialize<string[]>() ?? Array.Empty<string>();
    var split = texts.Select(t => SplitProtected(t, protect)).ToArray();
    var output = new string?[texts.Length];
    var todo = Enumerable.Range(0, texts.Length).ToList();

    foreach (var form in MarkerForms)
    {
      if (todo.Count == 0) break;
      var translated = await SendAsync(todo.Select(i => MaskWith(split[i].Pieces, form)).ToArray(), target, cancel);
      var failed = new List<int>();
      for (int k = 0; k < todo.Count; k++)
      {
        int index = todo[k];
        var originals = split[index].Originals;
        if (MarkersIntact(translated[k], originals.Length, form))
          output[index] = UnmaskWith(translated[k], originals, form);
        else
          failed.Add(index);
      }
      todo = failed;
    }

    if (todo.Count > 0)
    {
      var jobs = new List<(int Index, int PieceIdx, string Piece)>();
      foreach (var index in todo)
      {
        var pieces = split[index].Pieces;
        for (int p = 0; p < pieces.Length; p++)
          if (IsTranslatable(pieces[p])) jobs.Add((index, p, pieces[p]));
      }
      var translated = jobs.Count > 0
        ? await SendAsync(jobs.Select(j => j.Piece.Trim()).ToArray(), target, cancel)
        : Array.Empty<string>();
      var pieceMap = todo.ToDictionary(index => index, index => (string[])split[index].Pieces.Clone());
      for (int k = 0; k < jobs.Count; k++)
        pieceMap[jobs[k].Index][jobs[k].PieceIdx] = translated[k];
      foreach (var index in todo)
        output[index] = AssemblePieces(split[index].Pieces, pieceMap[index], split[index].Originals);
    }

    var resultArr = new JsonArray();
    foreach (var text in output)
      resultArr.Add(new JsonObject { ["text"] = text ?? "", ["detectedSourceLang"] = detectedSourceLang });
    return new JsonObject { ["translations"] = resultArr };
  }

  public async Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default)
  {
    _ = type;
    var langs = await LanguagesAsync(cancel);
    var arr = new JsonArray();
    foreach (var lang in langs)
      arr.Add(new JsonObject { ["language"] = lang, ["name"] = LanguageName(lang) });
    return arr;
  }

  public Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default)
  {
    _ = cancel;
    return Task.FromResult((Interlocked.Read(ref charactersTranslated), double.PositiveInfinity));
  }
}

// ─── @molecule/api-ai-translation-bergamot ────────────────────────────────────

public sealed record BergamotAttachment(string Hash, long Size, string Location);

public sealed record BergamotModelRecord(
  string Name,
  string FromLang,
  string ToLang,
  string Version,
  string FileType,
  BergamotAttachment Attachment,
  string? FilterExpression = null);

public sealed record BergamotModelFiles(
  string Model,
  string Lex,
  string? Vocab = null,
  string? SrcVocab = null,
  string? TrgVocab = null);

public sealed record BergamotModelSpec(
  string Key,
  string From,
  string To,
  BergamotModelFiles Files);

public sealed record BergamotModelSet(
  string From,
  string To,
  string Version,
  IReadOnlyDictionary<string, BergamotModelRecord> Files);

public sealed record BergamotRequest(
  BergamotModelSpec[] Models,
  string[] Texts,
  bool Html);

public interface IBergamotEngine
{
  Task<string[]> TranslateAsync(BergamotRequest request, CancellationToken cancel = default);
  Task CloseAsync() => Task.CompletedTask;
}

public sealed record BergamotProtectedSpan(string Text, bool SpaceBefore, bool SpaceAfter);

public sealed record BergamotOptions(
  string? CacheDir = null,
  int? Workers = null,
  int MaxLoadedPairs = 4,
  string? RecordsUrl = null,
  string? AttachmentsUrl = null,
  long RecordsMaxAgeMs = 24 * 60 * 60 * 1000L,
  string? WasmPath = null,
  string? GluePath = null,
  IBergamotEngine? Engine = null);

public sealed class BergamotModelStore
{
  public const string DefaultRecordsUrl = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records";
  public const string DefaultAttachmentsUrl = "https://firefox-settings-attachments.cdn.mozilla.net/";
  public const int MaxModelMajorVersion = 2;
  public const string RuntimeRelease = "v0.6.0";
  public const string RuntimeWasmPath = "main-workspace/translations-wasm/05082c31-aee8-4249-9e01-c1865afd7520.wasm";
  public const string RuntimeWasmSha256 = "a3a89d9ad0a4ed8f27bf3e403701b23f5709816f6376438503f2fa5b0182c2dc";
  public const string RuntimeWasmFilename = "bergamot-translator-v0.6.0.wasm";
  public const string RuntimeGlueUrl = "https://raw.githubusercontent.com/mozilla-firefox/firefox/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js";
  public const string RuntimeGlueSha256 = "faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d";
  public const string RuntimeGlueFilename = "bergamot-translator-v0.6.0.js";

  private static readonly Dictionary<string, string> ServerEnv = new(StringComparer.Ordinal)
  {
    ["appinfo.OS"] = "Linux",
    ["channel"] = "release",
  };
  private static readonly HashSet<string> Roles = new(StringComparer.Ordinal) { "model", "lex", "vocab", "srcvocab", "trgvocab" };
  private static readonly Regex FilterAtom = new(@"^\s*env\.([\w.]+)\s*(==|!=)\s*'([^']*)'\s*$", RegexOptions.CultureInvariant);
  private static readonly Regex ReleaseVersion = new(@"^(\d+)\.(\d+)$", RegexOptions.CultureInvariant);

  private readonly HttpClient http;
  private readonly string cacheDir;
  private readonly string recordsUrl;
  private readonly string attachmentsUrl;
  private readonly long recordsMaxAgeMs;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private Task<BergamotModelRecord[]>? recordsTask;
  private long recordsLoadedAt;
  private readonly Dictionary<string, Task<string>> inFlight = new(StringComparer.Ordinal);

  public BergamotModelStore(
    HttpClient http,
    string cacheDir,
    string? recordsUrl = null,
    string? attachmentsUrl = null,
    long recordsMaxAgeMs = 24 * 60 * 60 * 1000L,
    TimeProvider? clock = null)
  {
    this.http = http;
    this.cacheDir = cacheDir;
    this.recordsUrl = recordsUrl ?? DefaultRecordsUrl;
    this.attachmentsUrl = attachmentsUrl ?? DefaultAttachmentsUrl;
    this.recordsMaxAgeMs = recordsMaxAgeMs;
    this.clock = clock ?? TimeProvider.System;
  }

  public static bool MatchesServer(string? expression)
  {
    if (string.IsNullOrWhiteSpace(expression)) return true;
    foreach (var clause in expression.Split("||"))
    {
      bool allTrue = true;
      foreach (var atom in clause.Split("&&"))
      {
        var match = FilterAtom.Match(atom);
        if (!match.Success || !ServerEnv.TryGetValue(match.Groups[1].Value, out var actual))
        {
          allTrue = false;
          break;
        }
        var expected = match.Groups[3].Value;
        var ok = match.Groups[2].Value == "==" ? actual == expected : actual != expected;
        if (!ok) { allTrue = false; break; }
      }
      if (allTrue) return true;
    }
    return false;
  }

  private static (int Major, int Minor)? ParseVersion(string version)
  {
    var m = ReleaseVersion.Match(version);
    return m.Success
      ? (int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture), int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture))
      : null;
  }

  public static BergamotModelSet? SelectModelSet(IEnumerable<BergamotModelRecord> records, string from, string to)
  {
    var byVersion = new Dictionary<string, Dictionary<string, BergamotModelRecord>>(StringComparer.Ordinal);
    foreach (var record in records)
    {
      if (record.FromLang != from || record.ToLang != to || !MatchesServer(record.FilterExpression)) continue;
      var parsed = ParseVersion(record.Version);
      if (parsed == null || parsed.Value.Major > MaxModelMajorVersion) continue;
      if (!Roles.Contains(record.FileType)) continue;
      if (!byVersion.TryGetValue(record.Version, out var files))
      {
        files = new Dictionary<string, BergamotModelRecord>(StringComparer.Ordinal);
        byVersion[record.Version] = files;
      }
      files[record.FileType] = record;
    }

    BergamotModelSet? best = null;
    (int Major, int Minor) bestVer = (-1, -1);
    foreach (var (version, files) in byVersion)
    {
      if (!files.ContainsKey("model") || !files.ContainsKey("lex")) continue;
      if (!files.ContainsKey("vocab") && !(files.ContainsKey("srcvocab") && files.ContainsKey("trgvocab"))) continue;
      var ver = ParseVersion(version)!.Value;
      if (best == null || ver.Major > bestVer.Major || (ver.Major == bestVer.Major && ver.Minor > bestVer.Minor))
      {
        best = new BergamotModelSet(from, to, version, files);
        bestVer = ver;
      }
    }
    return best;
  }

  public static (string From, string To)[] AvailablePairs(IEnumerable<BergamotModelRecord> records)
  {
    var list = records as BergamotModelRecord[] ?? records.ToArray();
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var pairs = new List<(string From, string To)>();
    foreach (var rec in list)
    {
      var key = $"{rec.FromLang}\0{rec.ToLang}";
      if (!seen.Add(key)) continue;
      if (SelectModelSet(list, rec.FromLang, rec.ToLang) != null)
        pairs.Add((rec.FromLang, rec.ToLang));
    }
    return pairs.ToArray();
  }

  public static async Task<string> DownloadVerifiedAsync(HttpClient http, string url, string sha256, string dest, CancellationToken cancel = default)
  {
    var existing = new FileInfo(dest);
    if (existing.Exists && existing.Length > 0) return dest;

    using var response = await http.GetAsync(url, cancel);
    if (!response.IsSuccessStatusCode)
      throw new TranslationCodeException($"Bergamot download failed ({(int)response.StatusCode}): {url}", status: (int)response.StatusCode);

    var bytes = await response.Content.ReadAsByteArrayAsync(cancel);
    var actual = Convert.ToHexStringLower(SHA256.HashData(bytes));
    if (!string.Equals(actual, sha256, StringComparison.Ordinal))
      throw new InvalidDataException($"Bergamot download hash mismatch for {url}: expected {sha256}, got {actual}");

    var dir = Path.GetDirectoryName(dest);
    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
    var partial = $"{dest}.{Environment.ProcessId}.{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}.partial";
    await File.WriteAllBytesAsync(partial, bytes, cancel);
    File.Move(partial, dest, overwrite: true);
    return dest;
  }

  private Task<string> DownloadAsync(string url, string sha256, string dest, CancellationToken cancel)
  {
    lock (gate)
    {
      if (inFlight.TryGetValue(dest, out var pending)) return pending;
      var task = RunDownloadAsync(url, sha256, dest, cancel);
      inFlight[dest] = task;
      return task;
    }
  }

  private async Task<string> RunDownloadAsync(string url, string sha256, string dest, CancellationToken cancel)
  {
    try { return await DownloadVerifiedAsync(http, url, sha256, dest, cancel); }
    finally { lock (gate) inFlight.Remove(dest); }
  }

  private static BergamotModelRecord[] ParseRecords(JsonArray data)
  {
    var list = new List<BergamotModelRecord>(data.Count);
    foreach (var node in data)
    {
      if (node is not JsonObject obj || obj["attachment"] is not JsonObject att) continue;
      var hash = att["hash"]?.GetValue<string>() ?? "";
      var size = att["size"]?.GetValue<long>() ?? 0L;
      var location = att["location"]?.GetValue<string>() ?? "";
      list.Add(new BergamotModelRecord(
        obj["name"]?.GetValue<string>() ?? "",
        obj["fromLang"]?.GetValue<string>() ?? "",
        obj["toLang"]?.GetValue<string>() ?? "",
        obj["version"]?.GetValue<string>() ?? "",
        obj["fileType"]?.GetValue<string>() ?? "",
        new BergamotAttachment(hash, size, location),
        obj["filter_expression"]?.GetValueKind() == JsonValueKind.String ? obj["filter_expression"]!.GetValue<string>() : null));
    }
    return list.ToArray();
  }

  private static JsonArray SerializeRecords(BergamotModelRecord[] records)
  {
    var arr = new JsonArray();
    foreach (var r in records)
    {
      var item = new JsonObject
      {
        ["name"] = r.Name,
        ["fromLang"] = r.FromLang,
        ["toLang"] = r.ToLang,
        ["version"] = r.Version,
        ["fileType"] = r.FileType,
        ["attachment"] = new JsonObject
        {
          ["hash"] = r.Attachment.Hash,
          ["size"] = r.Attachment.Size,
          ["location"] = r.Attachment.Location,
        },
      };
      if (r.FilterExpression != null) item["filter_expression"] = r.FilterExpression;
      arr.Add(item);
    }
    return arr;
  }

  public Task<BergamotModelRecord[]> RecordsAsync(CancellationToken cancel = default)
  {
    var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
    lock (gate)
    {
      if (recordsTask != null && now - recordsLoadedAt < recordsMaxAgeMs) return recordsTask;
      recordsTask = LoadRecordsAsync(cancel);
      return recordsTask;
    }
  }

  private async Task<BergamotModelRecord[]> LoadRecordsAsync(CancellationToken cancel)
  {
    var file = Path.Combine(cacheDir, "records.json");
    (long FetchedAt, BergamotModelRecord[] Data)? cached = null;
    if (File.Exists(file))
    {
      try
      {
        var parsed = JsonNode.Parse(await File.ReadAllTextAsync(file, cancel)) as JsonObject;
        if (parsed != null && parsed["fetchedAt"] is { } fetchedNode && fetchedNode.GetValueKind() == JsonValueKind.Number && parsed["data"] is JsonArray arr)
          cached = (fetchedNode.GetValue<long>(), ParseRecords(arr));
      }
      catch (Exception) { }
    }

    var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
    if (cached is { } c && now - c.FetchedAt < recordsMaxAgeMs)
    {
      lock (gate) recordsLoadedAt = c.FetchedAt;
      return c.Data;
    }

    try
    {
      using var response = await http.GetAsync(recordsUrl, cancel);
      if (!response.IsSuccessStatusCode) throw new HttpRequestException($"HTTP {(int)response.StatusCode}");
      var parsed = JsonNode.Parse(await response.Content.ReadAsStringAsync(cancel)) as JsonObject;
      var data = ParseRecords(parsed?["data"] as JsonArray ?? new JsonArray());
      Directory.CreateDirectory(cacheDir);
      var fetchedAt = clock.GetUtcNow().ToUnixTimeMilliseconds();
      await File.WriteAllTextAsync(
        file,
        new JsonObject { ["fetchedAt"] = fetchedAt, ["data"] = SerializeRecords(data) }.ToJsonString(AiVendorSupport.WireJson),
        cancel);
      lock (gate) recordsLoadedAt = fetchedAt;
      return data;
    }
    catch (Exception ex)
    {
      if (cached is { } stale)
      {
        lock (gate) recordsLoadedAt = clock.GetUtcNow().ToUnixTimeMilliseconds();
        return stale.Data;
      }
      lock (gate) recordsTask = null;
      throw new InvalidOperationException($"Bergamot could not load the model list from {recordsUrl}", ex);
    }
  }

  public async Task<BergamotModelSpec> EnsureModelAsync(BergamotModelSet set, CancellationToken cancel = default)
  {
    var resolved = new Dictionary<string, string>(StringComparer.Ordinal);
    var baseUri = new Uri(attachmentsUrl);
    var tasks = set.Files.Select(async pair =>
    {
      var (role, record) = pair;
      var prefix = record.Attachment.Hash.Length >= 16 ? record.Attachment.Hash[..16] : record.Attachment.Hash;
      var dest = Path.Combine(cacheDir, "models", $"{set.From}-{set.To}", set.Version, $"{prefix}-{record.Name}");
      var url = new Uri(baseUri, record.Attachment.Location).AbsoluteUri;
      var path = await DownloadAsync(url, record.Attachment.Hash, dest, cancel);
      return (role, path);
    });
    foreach (var (role, path) in await Task.WhenAll(tasks))
      resolved[role] = path;

    return new BergamotModelSpec(
      $"{set.From}-{set.To}@{set.Version}",
      set.From,
      set.To,
      new BergamotModelFiles(
        resolved["model"],
        resolved["lex"],
        resolved.GetValueOrDefault("vocab"),
        resolved.GetValueOrDefault("srcvocab"),
        resolved.GetValueOrDefault("trgvocab")));
  }

  public async Task<(string WasmPath, string GluePath)> EnsureRuntimeAsync(CancellationToken cancel = default)
  {
    var dir = Path.Combine(cacheDir, "runtime");
    var wasmUrl = new Uri(new Uri(attachmentsUrl), RuntimeWasmPath).AbsoluteUri;
    var results = await Task.WhenAll(
      DownloadAsync(wasmUrl, RuntimeWasmSha256, Path.Combine(dir, RuntimeWasmFilename), cancel),
      DownloadAsync(RuntimeGlueUrl, RuntimeGlueSha256, Path.Combine(dir, RuntimeGlueFilename), cancel));
    return (results[0], results[1]);
  }
}

public sealed class BergamotTranslationProvider : ILanguageTranslation
{
  private const string Pivot = "en";
  private static readonly Regex ChineseTraditional = new(@"-(hant|tw|hk|mo)(-|$)", RegexOptions.CultureInvariant);
  private static readonly Regex TokenRegex = new(@"⟦\s*(\d+)\s*⟧", RegexOptions.CultureInvariant);
  private static readonly Regex EntityRegex = new(@"&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  private static readonly Regex HtmlPlaceholderTag = new(@"([^\S\n]*)<x id=""(\d+)""></x>([^\S\n]*)", RegexOptions.CultureInvariant);
  private static readonly Regex LetterOrNum = new(@"[\p{L}\p{N}]", RegexOptions.CultureInvariant);
  private static readonly Regex LeadingWs = new(@"^\s+", RegexOptions.CultureInvariant);
  private static readonly Regex TrailingWs = new(@"\s+$", RegexOptions.CultureInvariant);

  private readonly BergamotModelStore store;
  private readonly IBergamotEngine? engine;
  private long charactersTranslated;

  public BergamotTranslationProvider(HttpClient http, IConfiguration? config = null, BergamotOptions? options = null, TimeProvider? clock = null)
  {
    var cfg = options ?? new BergamotOptions();
    var cacheDir = cfg.CacheDir
      ?? config?["BERGAMOT_CACHE_DIR"]
      ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache", "molecule", "bergamot");
    store = new BergamotModelStore(http, cacheDir, cfg.RecordsUrl, cfg.AttachmentsUrl, cfg.RecordsMaxAgeMs, clock);
    engine = cfg.Engine;
  }

  public string Name => "bergamot";
  public BergamotModelStore Store => store;

  public static string ToBergamotLanguage(string code)
  {
    var lower = code.Trim().ToLowerInvariant().Replace('_', '-');
    var chinese = lower switch
    {
      "zh" or "zh-cn" or "zh-sg" or "zh-hans" => "zh-Hans",
      "zh-tw" or "zh-hk" or "zh-mo" or "zh-hant" => "zh-Hant",
      _ when lower.StartsWith("zh-", StringComparison.Ordinal) => ChineseTraditional.IsMatch(lower) ? "zh-Hant" : "zh-Hans",
      _ => null,
    };
    if (chinese != null) return chinese;
    var baseCode = lower.Split('-')[0];
    return baseCode switch
    {
      "no" => "nb",
      "iw" => "he",
      "in" => "id",
      "tl" => "fil",
      _ => baseCode,
    };
  }

  public static string LanguageName(string code) => AiVendorSupport.DisplayLanguageName(code, replaceUnderscore: false);

  public static string EscapeHtml(string text) => text
    .Replace("&", "&amp;", StringComparison.Ordinal)
    .Replace("<", "&lt;", StringComparison.Ordinal)
    .Replace(">", "&gt;", StringComparison.Ordinal);

  public static string DecodeEntities(string text) => EntityRegex.Replace(text, m =>
  {
    var entity = m.Groups[1].Value;
    if (entity[0] != '#')
    {
      return entity.ToLowerInvariant() switch
      {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => "\u00a0",
        _ => m.Value,
      };
    }
    var hex = entity[1] is 'x' or 'X';
    var cp = Convert.ToInt32(entity[(hex ? 2 : 1)..], hex ? 16 : 10);
    return char.ConvertFromUtf32(cp);
  });

  private static Regex? ProtectPattern(string[] protect)
  {
    var tokens = protect.Where(t => t.Length > 0).Distinct(StringComparer.Ordinal).OrderByDescending(t => t.Length).Select(Regex.Escape).ToArray();
    return tokens.Length > 0 ? new Regex(string.Join("|", tokens), RegexOptions.CultureInvariant) : null;
  }

  public static BergamotProtectedSpan[] FindProtected(string text, string[] protect)
  {
    var pattern = ProtectPattern(protect);
    if (pattern == null) return [];
    var result = new List<BergamotProtectedSpan>();
    foreach (Match match in pattern.Matches(text))
    {
      var start = match.Index;
      var end = start + match.Length;
      result.Add(new BergamotProtectedSpan(
        match.Value,
        start > 0 && char.IsWhiteSpace(text[start - 1]),
        end < text.Length && char.IsWhiteSpace(text[end])));
    }
    return result.ToArray();
  }

  public static string MaskTokens(string text, string[] protect)
  {
    var pattern = ProtectPattern(protect);
    if (pattern == null) return text;
    int index = 0;
    return pattern.Replace(text, _ => $"⟦{index++}⟧");
  }

  public static bool TokensIntact(string translated, int count)
  {
    var found = TokenRegex.Matches(translated)
      .Select(m => int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : -1)
      .Order()
      .ToArray();
    if (found.Length != count) return false;
    for (int i = 0; i < count; i++)
      if (found[i] != i) return false;
    return true;
  }

  public static string UnmaskTokens(string translated, BergamotProtectedSpan[] spans) =>
    TokenRegex.Replace(translated, m =>
      int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var idx) && idx < spans.Length
        ? spans[idx].Text
        : m.Value);

  public static string MaskHtml(string text, string[] protect, bool callerMarkup)
  {
    var pattern = ProtectPattern(protect);
    if (pattern == null) return callerMarkup ? text : EscapeHtml(text);
    var sb = new StringBuilder();
    int last = 0;
    int index = 0;
    foreach (Match match in pattern.Matches(text))
    {
      var between = text[last..match.Index];
      sb.Append(callerMarkup ? between : EscapeHtml(between));
      sb.Append("<x id=\"").Append((index++).ToString(CultureInfo.InvariantCulture)).Append("\"></x>");
      last = match.Index + match.Length;
    }
    var rest = text[last..];
    sb.Append(callerMarkup ? rest : EscapeHtml(rest));
    return sb.ToString();
  }

  private static bool IsNoSpaceCodePoint(int cp) =>
    cp is (>= 0x0E00 and <= 0x0E7F) // Thai
      or (>= 0x0E80 and <= 0x0EFF) // Lao
      or (>= 0x1000 and <= 0x109F) // Myanmar
      or (>= 0x1780 and <= 0x17FF) // Khmer
      or (>= 0x19E0 and <= 0x19FF) // Khmer Symbols
      or (>= 0x2E80 and <= 0x2EFF) // CJK Radicals
      or (>= 0x2F00 and <= 0x2FDF) // Kangxi Radicals
      or (>= 0x3000 and <= 0x303F) // CJK Symbols & Punctuation
      or (>= 0x3040 and <= 0x309F) // Hiragana
      or (>= 0x30A0 and <= 0x30FF) // Katakana
      or (>= 0x31F0 and <= 0x31FF) // Katakana Phonetic Extensions
      or (>= 0x3400 and <= 0x4DBF) // CJK Ext A
      or (>= 0x4E00 and <= 0x9FFF) // CJK Unified Ideographs
      or (>= 0xA9E0 and <= 0xA9FF) // Myanmar Ext-B
      or (>= 0xAA60 and <= 0xAA7F) // Myanmar Ext-A
      or (>= 0xF900 and <= 0xFAFF) // CJK Compatibility Ideographs
      or (>= 0xFF00 and <= 0xFFEF) // Halfwidth and Fullwidth Forms
      or (>= 0x20000 and <= 0x3FFFF); // CJK Ext B..I

  public static string UnmaskHtml(string translated, BergamotProtectedSpan[] spans, string source, bool callerMarkup)
  {
    var decoded = callerMarkup ? translated : DecodeEntities(translated);
    var restored = HtmlPlaceholderTag.Replace(decoded, m =>
    {
      if (!int.TryParse(m.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var idx) || idx >= spans.Length)
        return m.Value;
      var span = spans[idx];
      var before = m.Groups[1].Value;
      var after = m.Groups[3].Value;
      var hasPrev = m.Index > 0;
      var hasNext = m.Index + m.Length < decoded.Length;
      int prevCp = 0;
      if (hasPrev)
      {
        prevCp = m.Index >= 2 && char.IsLowSurrogate(decoded[m.Index - 1]) && char.IsHighSurrogate(decoded[m.Index - 2])
          ? char.ConvertToUtf32(decoded[m.Index - 2], decoded[m.Index - 1])
          : decoded[m.Index - 1];
      }
      int nextCp = 0;
      string nextChar = "";
      if (hasNext)
      {
        var nextIdx = m.Index + m.Length;
        if (nextIdx + 1 < decoded.Length && char.IsHighSurrogate(decoded[nextIdx]) && char.IsLowSurrogate(decoded[nextIdx + 1]))
        {
          nextCp = char.ConvertToUtf32(decoded[nextIdx], decoded[nextIdx + 1]);
          nextChar = decoded.Substring(nextIdx, 2);
        }
        else
        {
          nextCp = decoded[nextIdx];
          nextChar = decoded.Substring(nextIdx, 1);
        }
      }
      var prevNoSpace = hasPrev && IsNoSpaceCodePoint(prevCp);
      var nextNoSpace = hasNext && IsNoSpaceCodePoint(nextCp);
      var spaceBefore = hasPrev && !prevNoSpace && (before.Length > 0 || span.SpaceBefore);
      var spaceAfter = hasNext && !nextNoSpace && (after.Length > 0 || (span.SpaceAfter && LetterOrNum.IsMatch(nextChar)));
      return $"{(spaceBefore ? " " : "")}{span.Text}{(spaceAfter ? " " : "")}";
    });

    if (source.Length == 0 || !char.IsWhiteSpace(source[0])) restored = LeadingWs.Replace(restored, "");
    if (source.Length == 0 || !char.IsWhiteSpace(source[^1])) restored = TrailingWs.Replace(restored, "");
    return restored;
  }

  private async Task<BergamotModelSpec[]> RouteAsync(string source, string target, CancellationToken cancel)
  {
    var records = await store.RecordsAsync(cancel);
    var direct = BergamotModelStore.SelectModelSet(records, source, target);
    if (direct != null) return [await store.EnsureModelAsync(direct, cancel)];

    var first = source == Pivot ? null : BergamotModelStore.SelectModelSet(records, source, Pivot);
    var second = target == Pivot ? null : BergamotModelStore.SelectModelSet(records, Pivot, target);
    var missing = new List<string>();
    if (source != Pivot && first == null) missing.Add($"{source}→{Pivot}");
    if (target != Pivot && second == null) missing.Add($"{Pivot}→{target}");

    if (missing.Count > 0 || (first == null && second == null))
    {
      var missingLabel = missing.Count > 0 ? string.Join(", ", missing) : $"{source}→{target}";
      throw new TranslationCodeException(
        $"Bergamot has no model for {source}→{target} (missing: {missingLabel}). Use another translation provider for this language.",
        code: "UNSUPPORTED_LANGUAGE_PAIR",
        sourceLang: source,
        targetLang: target);
    }

    var sets = new[] { first, second }.Where(s => s != null).Select(s => s!).ToArray();
    return await Task.WhenAll(sets.Select(s => store.EnsureModelAsync(s, cancel)));
  }

  public async Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default)
  {
    string[] texts = input["text"] is JsonArray arr ? arr.Deserialize<string[]>()! : [input["text"]!.ToString()];
    var source = ToBergamotLanguage(input["sourceLang"]?.ToString() ?? Pivot);
    var target = ToBergamotLanguage(input["targetLang"]!.ToString());
    var detectedSourceLang = source;
    if (texts.Length == 0) return new JsonObject { ["translations"] = new JsonArray() };

    Interlocked.Add(ref charactersTranslated, texts.Sum(t => (long)t.Length));
    if (source == target)
    {
      var same = new JsonArray();
      foreach (var t in texts) same.Add(new JsonObject { ["text"] = t, ["detectedSourceLang"] = detectedSourceLang });
      return new JsonObject { ["translations"] = same };
    }

    var models = await RouteAsync(source, target, cancel);
    var eng = engine ?? throw new InvalidOperationException("Bergamot translation engine not configured. Supply an IBergamotEngine instance.");
    var protect = input["protect"]?.Deserialize<string[]>() ?? Array.Empty<string>();
    var callerMarkup = input.ContainsKey("tagHandling") && input["tagHandling"] != null;
    var spans = texts.Select(t => FindProtected(t, protect)).ToArray();
    var output = new string?[texts.Length];

    if (!callerMarkup)
    {
      var translated = await eng.TranslateAsync(
        new BergamotRequest(models, texts.Select(t => MaskTokens(t, protect)).ToArray(), false),
        cancel);
      for (int i = 0; i < translated.Length; i++)
      {
        if (TokensIntact(translated[i], spans[i].Length))
          output[i] = UnmaskTokens(translated[i], spans[i]);
      }
    }

    var retry = Enumerable.Range(0, texts.Length).Where(i => output[i] == null).ToArray();
    if (retry.Length > 0)
    {
      var translated = await eng.TranslateAsync(
        new BergamotRequest(models, retry.Select(i => MaskHtml(texts[i], protect, callerMarkup)).ToArray(), true),
        cancel);
      for (int k = 0; k < retry.Length; k++)
      {
        int index = retry[k];
        output[index] = UnmaskHtml(translated[k], spans[index], texts[index], callerMarkup);
      }
    }

    var resultArr = new JsonArray();
    foreach (var t in output)
      resultArr.Add(new JsonObject { ["text"] = t ?? "", ["detectedSourceLang"] = detectedSourceLang });
    return new JsonObject { ["translations"] = resultArr };
  }

  public async Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default)
  {
    var mode = string.IsNullOrEmpty(type) ? "source" : type;
    var pairs = BergamotModelStore.AvailablePairs(await store.RecordsAsync(cancel));
    var codes = new HashSet<string>(StringComparer.Ordinal) { Pivot };
    foreach (var (from, to) in pairs)
    {
      if (mode == "source" && to == Pivot) codes.Add(from);
      if (mode == "target" && from == Pivot) codes.Add(to);
    }
    var arr = new JsonArray();
    foreach (var lang in codes.OrderBy(c => c, StringComparer.Ordinal))
      arr.Add(new JsonObject { ["language"] = lang, ["name"] = LanguageName(lang) });
    return arr;
  }

  public Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default)
  {
    _ = cancel;
    return Task.FromResult((Interlocked.Read(ref charactersTranslated), double.PositiveInfinity));
  }
}
