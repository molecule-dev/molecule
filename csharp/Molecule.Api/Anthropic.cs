using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Api;

public sealed record AnthropicOptions(
  string? ApiKey = null,
  string? DefaultModel = null,
  int? MaxTokens = null,
  string? BaseUrl = null,
  Action<AiRateLimitEvent>? OnRateLimit = null,
  Func<int, CancellationToken, Task>? Delay = null,
  int? TimeoutMs = null,
  Func<int>? Jitter = null,
  ITranslator? Translator = null,
  ILogSink? Logger = null);

public sealed class Anthropic : IChatProvider
{
  private const int DefaultTimeoutMs = 5 * 60 * 1000;
  private const int MaxRetries = 3;

  private static readonly JsonSerializerOptions WireJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  private static readonly Regex ValidToolId = new("^[a-zA-Z0-9_-]+$", RegexOptions.CultureInvariant);
  private static readonly Regex InvalidToolIdChars = new("[^a-zA-Z0-9_-]", RegexOptions.CultureInvariant);
  private static readonly Regex LeadingInt = new(@"^\s*([+-]?\d+)", RegexOptions.CultureInvariant);
  private static readonly Regex ContextLengthPattern = new("prompt is too long|too many tokens|token.*limit|context.*length", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex BillingPattern = new("credit balance|billing", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

  private readonly HttpClient client;
  private readonly IConfiguration? config;
  private readonly AnthropicOptions? options;

  [ActivatorUtilitiesConstructor]
  public Anthropic(HttpClient client, IConfiguration config) : this(client, config, null)
  {
  }

  public Anthropic(HttpClient client, IConfiguration? config, AnthropicOptions? options)
  {
    this.client = client;
    this.config = config;
    this.options = options;
  }

  public static Anthropic Create(HttpClient client, AnthropicOptions? options = null, IConfiguration? config = null)
  {
    var instance = new Anthropic(client, config, options);
    _ = instance.ResolveEndpointAndKey();
    return instance;
  }

  public string Name => "anthropic";

  public static string ToAnthropicToolId(string id)
  {
    if (ValidToolId.IsMatch(id)) return id;
    uint hash = 0x811c9dc5u;
    foreach (char c in id)
    {
      hash ^= c;
      hash = unchecked(hash * 0x01000193u);
    }
    return $"{InvalidToolIdChars.Replace(id, "_")}_{hash:x8}";
  }

  private string T(string key, string? defaultValue = null) =>
    options?.Translator?.T(key, defaultValue: defaultValue) ?? defaultValue ?? key;

  private (string ApiKey, string BaseUrl, string DefaultModel, int MaxTokens) ResolveEndpointAndKey()
  {
    var apiKey = options?.ApiKey ?? config?["ANTHROPIC_API_KEY"] ?? "";
    var customBase = options?.BaseUrl ?? config?["ANTHROPIC_BASE_URL"];
    var usingCustomEndpoint = !string.IsNullOrEmpty(customBase);
    if (string.IsNullOrEmpty(apiKey) && !usingCustomEndpoint)
    {
      throw new InvalidOperationException("ANTHROPIC_API_KEY is not set. Add it to your environment to use the Anthropic Claude AI provider.");
    }
    var baseUrl = string.IsNullOrEmpty(customBase) ? "https://api.anthropic.com" : customBase;
    // The default follows the PUBLISHED @molecule/api-ai-anthropic at the version csharp/reference
    // pins (reference/package.json), not the workspace source: AnthropicTests replays a model-less
    // request against that package, so a default ahead of the pin fails molecule CI and with it
    // the Release that would publish the new one (claude-opus-5-6, 2026-12-21). A new default
    // moves in together with that pin.
    var defaultModel = options?.DefaultModel ?? "claude-opus-5-5";
    var maxTokens = options?.MaxTokens ?? 4096;
    return (apiKey, baseUrl.TrimEnd('/'), defaultModel, maxTokens);
  }

  private static JsonObject ErrorEvent(string message, string errorKey = "ai.error.apiError") =>
    new() { ["type"] = "error", ["message"] = message, ["errorKey"] = errorKey };

  private static string? FormatSystemPrompt(JsonArray messages, string? system)
  {
    var parts = new List<string>();
    if (!string.IsNullOrEmpty(system)) parts.Add(system);
    foreach (var message in messages)
    {
      if (message?["role"]?.GetValue<string>() != "system") continue;
      if (message["content"] is JsonValue scalar && scalar.TryGetValue<string>(out var text))
      {
        parts.Add(text);
      }
      else if (message["content"] is JsonArray blocks)
      {
        foreach (var block in blocks)
        {
          if (block?["type"]?.GetValue<string>() == "text" && block["text"] is JsonValue tv && tv.TryGetValue<string>(out var bt))
            parts.Add(bt);
        }
      }
    }
    return parts.Count > 0 ? string.Join("\n\n", parts) : null;
  }

  private static JsonObject FormatBlock(JsonObject block)
  {
    var type = block["type"]?.GetValue<string>();
    return type switch
    {
      "text" => new JsonObject { ["type"] = "text", ["text"] = block["text"]?.DeepClone() },
      "image" => new JsonObject
      {
        ["type"] = "image",
        ["source"] = new JsonObject
        {
          ["type"] = "base64",
          ["media_type"] = block["mediaType"]?.DeepClone(),
          ["data"] = block["data"]?.DeepClone()
        }
      },
      "document" => new JsonObject
      {
        ["type"] = "document",
        ["source"] = new JsonObject
        {
          ["type"] = "base64",
          ["media_type"] = block["mediaType"]?.DeepClone(),
          ["data"] = block["data"]?.DeepClone()
        }
      },
      "audio" => new JsonObject
      {
        ["type"] = "text",
        ["text"] = $"[Audio attachment ({block["mediaType"]?.ToString() ?? ""}) — not supported by this provider]"
      },
      "video" => new JsonObject
      {
        ["type"] = "text",
        ["text"] = $"[Video attachment ({block["mediaType"]?.ToString() ?? ""}) — not supported by this provider]"
      },
      "tool_use" => new JsonObject
      {
        ["type"] = "tool_use",
        ["id"] = ToAnthropicToolId(block["id"]?.ToString() ?? ""),
        ["name"] = block["name"]?.DeepClone(),
        ["input"] = block["input"]?.DeepClone()
      },
      "tool_result" => new JsonObject
      {
        ["type"] = "tool_result",
        ["tool_use_id"] = ToAnthropicToolId(block["tool_use_id"]?.ToString() ?? ""),
        ["content"] = block["content"]?.DeepClone()
      },
      _ => block.DeepClone().AsObject()
    };
  }

  private static JsonArray FormatMessages(JsonArray messages)
  {
    var formatted = new JsonArray();
    foreach (var message in messages)
    {
      if (message?["role"]?.GetValue<string>() == "system") continue;
      JsonNode? content;
      if (message?["content"] is JsonArray blocks)
      {
        var arr = new JsonArray();
        foreach (var block in blocks)
          arr.Add(FormatBlock(block!.AsObject()));
        content = arr;
      }
      else
      {
        content = message?["content"]?.DeepClone();
      }
      formatted.Add(new JsonObject { ["role"] = message?["role"]?.DeepClone(), ["content"] = content });
    }
    return formatted;
  }

  private static JsonObject BuildBody(JsonObject requestOptions, string model, int maxTokens, out string? betaHeader)
  {
    var body = requestOptions["extraBody"]?.DeepClone().AsObject() ?? new JsonObject();
    var rawMessages = requestOptions["messages"]!.AsArray();
    body["model"] = model;
    body["max_tokens"] = maxTokens;
    body["messages"] = FormatMessages(rawMessages);

    var cache = requestOptions["cacheControl"];
    if (cache != null) body["cache_control"] = cache.DeepClone();

    var system = FormatSystemPrompt(rawMessages, requestOptions["system"]?.GetValue<string>());
    if (!string.IsNullOrEmpty(system))
    {
      body["system"] = cache != null
        ? new JsonArray(new JsonObject { ["type"] = "text", ["text"] = system, ["cache_control"] = cache.DeepClone() })
        : JsonValue.Create(system);
    }

    var allTools = new JsonArray();
    if (requestOptions["tools"] is JsonArray custom)
    {
      foreach (var tool in custom)
      {
        allTools.Add(new JsonObject
        {
          ["name"] = tool!["name"]?.DeepClone(),
          ["description"] = tool["description"]?.DeepClone(),
          ["input_schema"] = tool["parameters"]?.DeepClone()
        });
      }
    }
    if (requestOptions["serverTools"] is JsonArray server)
    {
      foreach (var st in server) allTools.Add(st?.DeepClone());
    }
    if (allTools.Count > 0)
    {
      if (cache != null) allTools[^1]!.AsObject()["cache_control"] = cache.DeepClone();
      body["tools"] = allTools;
      if (requestOptions["toolChoice"] is JsonValue tcVal && tcVal.TryGetValue<string>(out var tcStr) && tcStr == "required")
      {
        body["tool_choice"] = new JsonObject { ["type"] = "any" };
      }
      else if (requestOptions["toolChoice"] is JsonObject tcObj && tcObj["type"]?.ToString() == "tool")
      {
        body["tool_choice"] = new JsonObject { ["type"] = "tool", ["name"] = tcObj["name"]?.DeepClone() };
      }
    }

    body["stream"] = requestOptions["stream"]?.GetValue<bool>() ?? true;

    if (requestOptions["endUserId"] is JsonValue eu && eu.TryGetValue<string>(out var endUserId) && !string.IsNullOrEmpty(endUserId))
      body["metadata"] = new JsonObject { ["user_id"] = endUserId };

    var speed = requestOptions["speed"]?.GetValue<string>();
    if (speed == "fast") body["speed"] = "fast";

    var thinking = requestOptions["thinking"] as JsonObject;
    var nativeEffort = thinking?["effort"]?.GetValue<string>();
    if (thinking != null && !string.IsNullOrEmpty(nativeEffort))
    {
      body["thinking"] = new JsonObject { ["type"] = "adaptive" };
      body["output_config"] = new JsonObject { ["effort"] = nativeEffort };
    }
    else if (thinking != null)
    {
      body["thinking"] = new JsonObject
      {
        ["type"] = "enabled",
        ["budget_tokens"] = thinking["budgetTokens"]?.DeepClone()
      };
    }
    else if (requestOptions["temperature"] is JsonNode temp)
    {
      body["temperature"] = temp.DeepClone();
    }

    var betaFeatures = new List<string>();
    if (thinking != null && string.IsNullOrEmpty(nativeEffort))
      betaFeatures.Add("interleaved-thinking-2025-05-14");
    if (speed == "fast")
      betaFeatures.Add("fast-mode-2026-02-01");
    betaHeader = betaFeatures.Count > 0 ? string.Join(",", betaFeatures) : null;
    return body;
  }

  private static string? ParseSpeed(JsonObject? usage)
  {
    var raw = usage?["speed"]?.GetValueKind() == JsonValueKind.String
      ? usage["speed"]!.GetValue<string>()
      : usage?["service_tier"]?.GetValueKind() == JsonValueKind.String
        ? usage["service_tier"]!.GetValue<string>()
        : null;
    return raw is "fast" or "standard" ? raw : null;
  }

  private static bool TryGetInt(JsonNode? node, out int value)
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

  private static AiUpstreamError? ParseUpstreamError(string text)
  {
    try
    {
      var err = (JsonNode.Parse(text) as JsonObject)?["error"] as JsonObject;
      var type = err?["type"]?.GetValueKind() == JsonValueKind.String
        ? err["type"]!.GetValue<string>()
        : err?["code"]?.GetValueKind() == JsonValueKind.String
          ? err["code"]!.GetValue<string>()
          : null;
      var message = err?["message"]?.GetValueKind() == JsonValueKind.String
        ? err["message"]!.GetValue<string>()
        : null;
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

  private static bool TryParseRetryAfterSeconds(HttpResponseMessage response, out int seconds)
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

  private static bool IsNullBody(HttpResponseMessage response) =>
    response.Content is null || response.Content.GetType().Name == "EmptyContent";

  private sealed class StreamState
  {
    public int InputTokens;
    public int OutputTokens;
    public int? ReasoningOutputTokens;
    public int CacheCreationInputTokens;
    public int CacheReadInputTokens;
    public string? Speed;
    public int? WebSearchRequests;
    public int WebSearchBlocks;
    public PendingTool? Tool;
    public StringBuilder? PendingThinking;

    public JsonObject SnapshotUsage()
    {
      var usage = new JsonObject
      {
        ["inputTokens"] = InputTokens,
        ["outputTokens"] = OutputTokens
      };
      if (ReasoningOutputTokens is int reasoning) usage["reasoningOutputTokens"] = reasoning;
      if (CacheCreationInputTokens > 0) usage["cacheCreationInputTokens"] = CacheCreationInputTokens;
      if (CacheReadInputTokens > 0) usage["cacheReadInputTokens"] = CacheReadInputTokens;
      if (!string.IsNullOrEmpty(Speed)) usage["speed"] = Speed;
      var searches = WebSearchRequests ?? WebSearchBlocks;
      if (searches > 0) usage["webSearchRequests"] = searches;
      return usage;
    }
  }

  private sealed class PendingTool(string id, string name)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public StringBuilder InputJson { get; } = new();
  }

  private static JsonNode ParseToolInputSafe(string json)
  {
    if (string.IsNullOrEmpty(json)) return new JsonObject();
    try { return JsonNode.Parse(json) ?? new JsonObject(); }
    catch (JsonException) { return new JsonObject(); }
  }

  public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject requestOptions, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var (apiKey, baseUrl, defaultModel, defaultMaxTokens) = ResolveEndpointAndKey();
    var model = requestOptions["model"]?.GetValue<string>() ?? defaultModel;
    var maxTokens = requestOptions["maxTokens"]?.GetValue<int>() ?? defaultMaxTokens;
    var body = BuildBody(requestOptions, model, maxTokens, out var betaHeader);
    var stream = body["stream"]!.GetValue<bool>();

    var requestId = requestOptions["requestId"]?.GetValue<string>() ?? Guid.NewGuid().ToString();
    var endpoint = baseUrl + "/v1/messages";
    var serializedBody = body.ToJsonString(WireJson);

    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    if (!cancel.CanBeCanceled || options?.TimeoutMs is not null)
      timeoutCts.CancelAfter(options?.TimeoutMs ?? DefaultTimeoutMs);
    var effectiveToken = timeoutCts.Token;

    HttpResponseMessage? response = null;
    string? rejectedBody = null;
    string? rejectedBodyReadError = null;
    bool releasedBody = false;

    try
    {
      for (int attempt = 0; attempt <= MaxRetries; attempt++)
      {
        response?.Dispose();
        response = null;
        releasedBody = false;
        rejectedBody = null;
        rejectedBodyReadError = null;

        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
          Content = new StringContent(serializedBody, Encoding.UTF8)
        };
        request.Content.Headers.ContentType = new("application/json");
        if (!string.IsNullOrEmpty(apiKey)) request.Headers.TryAddWithoutValidation("x-api-key", apiKey);
        request.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
        request.Headers.TryAddWithoutValidation("X-Mol-Request-Id", requestId);
        if (!string.IsNullOrEmpty(betaHeader)) request.Headers.TryAddWithoutValidation("anthropic-beta", betaHeader);

        bool sendFailed = false;
        try
        {
          response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, effectiveToken);
        }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          options?.Logger?.Write(Severity.Error, "Anthropic request failed before a response arrived");
          sendFailed = true;
        }
        if (sendFailed || response is null)
        {
          yield return ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        int status = (int)response.StatusCode;
        if (status is 429 or 529 or 503)
        {
          try
          {
            rejectedBody = await response.Content.ReadAsStringAsync(effectiveToken);
          }
          catch (Exception err)
          {
            if (cancel.IsCancellationRequested) throw;
            rejectedBody = "";
            var errMsg = $"{err.GetType().Name}: {err.Message}";
            rejectedBodyReadError = errMsg.Length > 500 ? errMsg[..500] : errMsg;
            if (effectiveToken.IsCancellationRequested) break;
            options?.Logger?.Write(Severity.Warn, "Anthropic rejected response body could not be read");
          }

          var upstreamError = ParseUpstreamError(rejectedBody);
          var willRetry = attempt < MaxRetries;
          var hasRetryAfter = TryParseRetryAfterSeconds(response, out var retryAfterSeconds);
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
              hasRetryAfter ? retryAfterSeconds : null,
              upstreamError));
          }
          catch (Exception)
          {
            options?.Logger?.Write(Severity.Warn, "onRateLimit callback threw");
          }

          if (willRetry)
          {
            releasedBody = true;
            try
            {
              await (options?.Delay ?? Task.Delay)(delayMs, effectiveToken);
            }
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
        string errorBody = "";
        if (rejectedBody is not null)
        {
          errorBody = rejectedBody;
        }
        else if (!releasedBody)
        {
          try { errorBody = await response.Content.ReadAsStringAsync(effectiveToken); }
          catch (Exception) when (!cancel.IsCancellationRequested)
          {
            options?.Logger?.Write(Severity.Warn, "Anthropic API error body could not be read");
          }
        }

        string detail = $"HTTP {status}";
        try
        {
          var parsed = JsonNode.Parse(errorBody) as JsonObject;
          if ((parsed?["error"] as JsonObject)?["message"]?.GetValueKind() == JsonValueKind.String
            && (parsed!["error"]!["message"]!.GetValue<string>() is { Length: > 0 } msg))
          {
            detail = msg;
          }
        }
        catch (JsonException)
        {
          if (errorBody.Length is > 0 and < 200) detail = errorBody;
        }
        if (!string.IsNullOrEmpty(rejectedBodyReadError))
          detail = $"{detail}; response body read failed: {rejectedBodyReadError}";

        options?.Logger?.Write(Severity.Error, "Anthropic API error", new { status, detail });
        string clientMessage = status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 => "AI service configuration error.",
          400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
          400 when BillingPattern.IsMatch(detail) => "AI service is unavailable — provider credit balance too low.",
          400 => "AI request was invalid — check the model and request parameters.",
          529 or 503 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again."
        };
        yield return ErrorEvent(clientMessage);
        yield break;
      }

      if (!stream)
      {
        JsonObject? data = null;
        bool parseFailed = false;
        try
        {
          var text = await response.Content.ReadAsStringAsync(effectiveToken);
          data = JsonNode.Parse(text) as JsonObject;
          if (data is null) throw new JsonException("Response body was not a JSON object.");
        }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          options?.Logger?.Write(Severity.Error, "Anthropic API returned a non-JSON success body");
          parseFailed = true;
        }
        if (parseFailed)
        {
          yield return ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        foreach (var evt in ParseNonStreaming(data!)) yield return evt;
        yield break;
      }

      var meta = new JsonObject { ["requestId"] = requestId, ["endpoint"] = endpoint };
      if (response.Headers.TryGetValues("request-id", out var rids) && rids.FirstOrDefault() is { Length: > 0 } rid)
        meta["traceId"] = rid;
      else if (response.Headers.TryGetValues("x-request-id", out var xrids) && xrids.FirstOrDefault() is { Length: > 0 } xrid)
        meta["traceId"] = xrid;

      await using var enumerator = ParseStreaming(response, meta, effectiveToken).GetAsyncEnumerator(effectiveToken);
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
      {
        options?.Logger?.Write(Severity.Error, "Anthropic stream body died mid-response");
        yield return ErrorEvent("AI service error. Please try again.");
      }
    }
    finally
    {
      response?.Dispose();
    }
  }

  private static IEnumerable<JsonObject> ParseNonStreaming(JsonObject data)
  {
    if (data["content"] is JsonArray content)
    {
      foreach (var item in content)
      {
        if (item is not JsonObject block) continue;
        var type = block["type"]?.GetValue<string>();
        if (type == "text")
        {
          yield return new JsonObject { ["type"] = "text", ["content"] = block["text"]?.DeepClone() };
        }
        else if (type == "tool_use")
        {
          yield return new JsonObject
          {
            ["type"] = "tool_use",
            ["id"] = block["id"]?.DeepClone(),
            ["name"] = block["name"]?.DeepClone(),
            ["input"] = block["input"]?.DeepClone()
          };
        }
        else if (type == "thinking")
        {
          yield return new JsonObject { ["type"] = "thinking", ["content"] = block["thinking"]?.DeepClone() };
        }
      }
    }

    var rawUsage = data["usage"] as JsonObject;
    var usage = new JsonObject
    {
      ["inputTokens"] = TryGetInt(rawUsage?["input_tokens"], out var inTok) ? inTok : 0,
      ["outputTokens"] = TryGetInt(rawUsage?["output_tokens"], out var outTok) ? outTok : 0
    };
    if (TryGetInt((rawUsage?["output_tokens_details"] as JsonObject)?["thinking_tokens"], out var reasoning))
      usage["reasoningOutputTokens"] = reasoning;
    if (TryGetInt(rawUsage?["cache_creation_input_tokens"], out var cacheWrite) && cacheWrite > 0)
      usage["cacheCreationInputTokens"] = cacheWrite;
    if (TryGetInt(rawUsage?["cache_read_input_tokens"], out var cacheRead) && cacheRead > 0)
      usage["cacheReadInputTokens"] = cacheRead;
    if (ParseSpeed(rawUsage) is { } servedSpeed)
      usage["speed"] = servedSpeed;
    if (TryGetInt((rawUsage?["server_tool_use"] as JsonObject)?["web_search_requests"], out var webSearches) && webSearches > 0)
      usage["webSearchRequests"] = webSearches;

    yield return new JsonObject { ["type"] = "done", ["usage"] = usage };
  }

  private async IAsyncEnumerable<JsonObject> ParseStreaming(
    HttpResponseMessage response,
    JsonObject meta,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    if (IsNullBody(response))
    {
      yield return ErrorEvent(T("ai.error.noResponseBody"), "ai.error.noResponseBody");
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
        foreach (var evt in ProcessSseLine(lines[i], state, meta))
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
        foreach (var evt in ProcessSseLine(line, state, meta))
        {
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
    }

    if (state.Tool is not null)
    {
      yield return new JsonObject
      {
        ["type"] = "tool_use",
        ["id"] = state.Tool.Id,
        ["name"] = state.Tool.Name,
        ["input"] = ParseToolInputSafe(state.Tool.InputJson.ToString())
      };
      state.Tool = null;
    }

    yield return new JsonObject
    {
      ["type"] = "done",
      ["usage"] = state.SnapshotUsage(),
      ["provider"] = meta
    };
  }

  private IEnumerable<JsonObject> ProcessSseLine(string line, StreamState state, JsonObject meta)
  {
    if (!line.StartsWith("data: ", StringComparison.Ordinal)) yield break;
    var json = line[6..].Trim();
    if (json == "[DONE]") yield break;

    JsonObject? frame;
    try { frame = JsonNode.Parse(json) as JsonObject; }
    catch (JsonException) { yield break; }
    if (frame is null) yield break;

    var eventType = frame["type"]?.GetValue<string>();
    if (frame["message"] is JsonObject msgMeta)
    {
      if (msgMeta["id"]?.GetValueKind() == JsonValueKind.String) meta["responseId"] = msgMeta["id"]!.GetValue<string>();
      if (msgMeta["model"]?.GetValueKind() == JsonValueKind.String) meta["model"] = msgMeta["model"]!.GetValue<string>();
    }

    var echoedRequest = frame["request_id"]?.GetValueKind() == JsonValueKind.String
      ? frame["request_id"]!.GetValue<string>()
      : frame["requestId"]?.GetValueKind() == JsonValueKind.String
        ? frame["requestId"]!.GetValue<string>()
        : null;
    if (echoedRequest is not null && echoedRequest != meta["requestId"]?.GetValue<string>())
    {
      yield return ErrorEvent(T("ai.error.apiError"));
      yield break;
    }

    if (eventType == "content_block_delta" && frame["delta"] is JsonObject delta)
    {
      var deltaType = delta["type"]?.GetValue<string>();
      if (deltaType == "text_delta" && delta["text"] is JsonValue tv)
      {
        yield return new JsonObject { ["type"] = "text", ["content"] = tv.DeepClone() };
      }
      else if (deltaType == "input_json_delta" && state.Tool is not null && delta["partial_json"] is JsonValue pj && pj.TryGetValue<string>(out var chunk))
      {
        state.Tool.InputJson.Append(chunk);
        yield return new JsonObject
        {
          ["type"] = "tool_input_delta",
          ["id"] = state.Tool.Id,
          ["chars"] = chunk.Length,
          ["text"] = chunk
        };
      }
      else if (deltaType == "thinking_delta" && state.PendingThinking is not null && delta["thinking"] is JsonValue th && th.TryGetValue<string>(out var tChunk))
      {
        state.PendingThinking.Append(tChunk);
        yield return new JsonObject { ["type"] = "thinking", ["content"] = tChunk };
      }
    }
    else if (eventType == "content_block_start" && frame["content_block"] is JsonObject block)
    {
      var blockType = block["type"]?.GetValue<string>();
      if (blockType == "tool_use")
      {
        var id = block["id"]?.ToString() ?? "";
        var name = block["name"]?.ToString() ?? "";
        state.Tool = new PendingTool(id, name);
        yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = id, ["name"] = name };
      }
      else if (blockType == "thinking")
      {
        state.PendingThinking = new StringBuilder();
      }
      else if (blockType == "server_tool_use" && block["name"]?.GetValue<string>() == "web_search")
      {
        state.WebSearchBlocks++;
      }
    }
    else if (eventType == "content_block_stop")
    {
      if (state.Tool is not null)
      {
        yield return new JsonObject
        {
          ["type"] = "tool_use",
          ["id"] = state.Tool.Id,
          ["name"] = state.Tool.Name,
          ["input"] = ParseToolInputSafe(state.Tool.InputJson.ToString())
        };
        state.Tool = null;
      }
      state.PendingThinking = null;
    }
    else if (eventType == "message_delta")
    {
      var usage = frame["usage"] as JsonObject;
      if (ParseSpeed(usage) is { } served) state.Speed = served;
      bool hasReasoning = TryGetInt((usage?["output_tokens_details"] as JsonObject)?["thinking_tokens"], out var reasoning);
      if (hasReasoning) state.ReasoningOutputTokens = reasoning;
      if (TryGetInt((usage?["server_tool_use"] as JsonObject)?["web_search_requests"], out var reportedSearches))
        state.WebSearchRequests = reportedSearches;
      bool hasOutput = TryGetInt(usage?["output_tokens"], out var outputTokens);
      if (hasOutput) state.OutputTokens = outputTokens;
      if ((hasOutput && outputTokens != 0) || hasReasoning)
        yield return new JsonObject { ["type"] = "usage", ["usage"] = state.SnapshotUsage() };
    }
    else if (eventType == "message_start")
    {
      var message = frame["message"] as JsonObject;
      var usage = message?["usage"] as JsonObject;
      if (ParseSpeed(usage) is { } served) state.Speed = served;
      if (TryGetInt(usage?["input_tokens"], out var inTok) && inTok != 0) state.InputTokens = inTok;
      if (TryGetInt(usage?["cache_creation_input_tokens"], out var cacheWrite) && cacheWrite != 0)
        state.CacheCreationInputTokens = cacheWrite;
      if (TryGetInt(usage?["cache_read_input_tokens"], out var cacheRead) && cacheRead != 0)
        state.CacheReadInputTokens = cacheRead;
      if (usage is not null)
        yield return new JsonObject { ["type"] = "usage", ["usage"] = state.SnapshotUsage() };
    }
    else if (eventType == "error")
    {
      var streamError = frame["error"] as JsonObject;
      var errorType = streamError?["type"]?.GetValue<string>() ?? "";
      string clientMessage = errorType switch
      {
        "overloaded_error" => "AI service is temporarily overloaded. Please try again in a moment.",
        "rate_limit_error" => "AI rate limit exceeded. Please try again shortly.",
        _ => "AI service error. Please try again."
      };
      yield return ErrorEvent(clientMessage);
    }
  }
}
