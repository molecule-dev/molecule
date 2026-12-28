using System.Globalization;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Api;

public sealed record ChatProviderOptions(
  string? ApiKey = null,
  string? DefaultModel = null,
  int? MaxTokens = null,
  string? BaseUrl = null,
  string? CompletionsPath = null,
  IReadOnlyDictionary<string, string>? ModelMap = null,
  string? Api = null,
  string? QuotaSemantics = null,
  bool? SupportsServerTools = null,
  int? RateLimitRetries = null,
  bool RetryUntilAborted = false,
  bool WaitForCredit = false,
  int? FirstTokenTimeoutMs = null,
  int? StreamSilenceTimeoutMs = null,
  Action<AiRateLimitEvent>? OnRateLimit = null,
  Action<AiStreamStallEvent>? OnStreamStall = null,
  Func<int, CancellationToken, Task>? Delay = null,
  int? TimeoutMs = null,
  Func<int>? Jitter = null,
  ITranslator? Translator = null,
  ILogSink? Logger = null,
  Func<string, string?>? Env = null);

public sealed class ChatCompletions : IChatProvider
{
  private const int DefaultTimeoutMs = 5 * 60 * 1000;
  private const int MoonshotDefaultTimeoutMs = 15 * 60 * 1000;
  private const int DefaultMaxRetries = 3;
  private const int DeepseekDefaultFirstTokenTimeoutMs = 45_000;
  private const int DeepseekDefaultStreamSilenceTimeoutMs = 60_000;
  private const int DeepseekMaxStopSequences = 16;
  private const int DeepseekMaxStallRetries = 1;
  private const int DeepseekVisionTokensUpperBound = 1024;

  private static readonly JsonSerializerOptions WireJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  private static readonly Regex LeadingInt = new(@"^\s*([+-]?\d+)", RegexOptions.CultureInvariant);
  private static readonly Regex ContextLengthPattern = new("prompt is too long|too many tokens|token.*limit|context.*length", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex OpenAiContextPattern = new("context.*length|maximum context|too many tokens|prompt is too long", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex AlibabaContextPattern = new("prompt is too long|too many tokens|token.*limit|context.*length|Range of input|InvalidParameter", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex XaiInvalidImagePattern = new("invalid_image|image dimensions|image.*too small", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DeepseekBalancePattern = new("insufficient balance|credit balance|payment required", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DeepseekStreamRatePattern = new(@"rate.?limit|\b429\b|quota", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DeepseekStreamAuthPattern = new(@"\b401\b|authentication|unauthorized", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DeepseekStreamContextPattern = new("context.?length|context.?window|too long|too many tokens|token.?limit", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DeepseekStreamBalancePattern = new(@"insufficient balance|credit balance|payment required|\b402\b", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex DeepseekStreamOverloadPattern = new(@"overload|capacity|\b(?:500|502|503|504|529)\b", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex MinimaxM4Pattern = new("^minimax-m4", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex MinimaxM31Pattern = new(@"^minimax-m3\.1", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex MinimaxM3Pattern = new("^minimax-m3", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex MinimaxM2Pattern = new("^minimax-m2", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex MinimaxUnknownMPattern = new(@"^minimax-m\d", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

  private static readonly HashSet<string> OpenAiQuotaCodes = new(StringComparer.Ordinal)
  {
    "insufficient_quota",
    "credit_balance_exhausted",
    "organization_spend_limit_exceeded",
    "project_spend_limit_exceeded",
    "organization_usage_limit_exceeded"
  };

  private static readonly HashSet<string> ZhipuQuotaCodes = new(StringComparer.Ordinal)
  {
    "1113", "1308", "1310", "1316", "1317", "1318", "1319", "1320", "1321"
  };

  private static readonly HashSet<string> AlibabaOfficialHosts = new(StringComparer.Ordinal)
  {
    "dashscope.aliyuncs.com",
    "cn-hongkong.dashscope.aliyuncs.com",
    "dashscope-intl.aliyuncs.com",
    "dashscope-us.aliyuncs.com"
  };

  private static readonly HashSet<string> MinimaxOfficialHosts = new(StringComparer.Ordinal)
  {
    "api.minimax.io",
    "api.minimaxi.com"
  };

  private static readonly HashSet<string> MoonshotOfficialHosts = new(StringComparer.Ordinal)
  {
    "api.moonshot.ai",
    "api.moonshot.cn"
  };

  private static readonly HashSet<string> DeepseekVisionModels = new(StringComparer.Ordinal)
  {
    "deepseek-flash",
    "deepseek-v4-flash-vision-exp"
  };

  private static readonly HashSet<string> DeepseekVisionMediaTypes = new(StringComparer.Ordinal)
  {
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp"
  };

  internal static readonly IReadOnlyDictionary<string, (string Url, string Model)> Defaults = new Dictionary<string, (string, string)>
  {
    ["deepseek"] = ("https://api.deepseek.com", "deepseek-flash"),
    ["zhipu"] = ("https://api.z.ai/api/paas", "glm-5.4"),
    ["openai"] = ("https://api.openai.com", "gpt-6-luna"),
    ["moonshot"] = ("https://api.moonshot.ai", "kimi-k3.1-pro-highspeed"),
    ["minimax"] = ("https://api.minimax.io", "minimax-m4"),
    ["alibaba"] = ("https://dashscope-us.aliyuncs.com/compatible-mode", "qwen4-max"),
    ["xai"] = ("https://api.x.ai", "grok-4.7")
  };

  private readonly HttpClient client;
  private readonly IConfiguration? config;
  private readonly ChatProviderOptions? options;

  [ActivatorUtilitiesConstructor]
  public ChatCompletions(HttpClient client, IConfiguration config, string name) : this(client, config, name, null)
  {
  }

  public ChatCompletions(HttpClient client, IConfiguration? config, string name, ChatProviderOptions? options)
  {
    this.client = client;
    this.config = config;
    Name = name;
    this.options = options;
    if (name == "moonshot" && options?.RateLimitRetries is < 0)
    {
      throw new ArgumentOutOfRangeException(
        nameof(options),
        "Moonshot rateLimitRetries must be a nonnegative finite integer or 'until-aborted'.");
    }
  }

  public static ChatCompletions Create(
    HttpClient client,
    string name,
    ChatProviderOptions? options = null,
    IConfiguration? config = null)
  {
    var provider = new ChatCompletions(client, config, name, options);
    _ = provider.ResolveConfig(requireCredentials: true);
    return provider;
  }

  public string Name { get; }

  private string T(string key, string? defaultValue = null) =>
    options?.Translator?.T(key, defaultValue: defaultValue) ?? defaultValue ?? key;

  private string? ReadEnv(string key) =>
    options?.Env is not null ? options.Env(key) : config?[key] ?? Environment.GetEnvironmentVariable(key);

  private string? ReadConfigOrEnv(string key) => config?[key];

  private sealed record ResolvedProviderConfig(
    string ApiKey,
    string BaseUrl,
    string CompletionsPath,
    string DefaultModel,
    int MaxTokens,
    IReadOnlyDictionary<string, string> ModelMap,
    string Api,
    string QuotaSemantics,
    bool SupportsServerTools,
    int RateLimitRetries,
    bool RetryUntilAborted,
    bool WaitForCredit,
    int FirstTokenTimeoutMs,
    int StreamSilenceTimeoutMs);

  private static string? NormalizedHostname(string baseUrl)
  {
    if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var uri)) return null;
    return uri.Host.TrimEnd('.');
  }

  private static int ResolveBoundMs(int? configured, string? envValue, int fallback)
  {
    if (configured is > 0) return configured.Value;
    if (!string.IsNullOrWhiteSpace(envValue)
      && double.TryParse(envValue, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)
      && double.IsFinite(parsed)
      && parsed > 0
      && parsed <= int.MaxValue)
    {
      return (int)parsed;
    }
    return fallback;
  }

  private ResolvedProviderConfig ResolveConfig(bool requireCredentials)
  {
    var prefix = Name.ToUpperInvariant();
    string apiKey;
    string? configuredBaseUrl;
    string? configuredPath;

    if (Name == "alibaba")
    {
      apiKey = options?.ApiKey ?? ReadConfigOrEnv("DASHSCOPE_API_KEY") ?? ReadConfigOrEnv("ALIBABA_API_KEY") ?? "";
      configuredBaseUrl = options?.BaseUrl ?? ReadConfigOrEnv("DASHSCOPE_BASE_URL") ?? ReadConfigOrEnv("ALIBABA_BASE_URL");
      configuredPath = options?.CompletionsPath ?? ReadConfigOrEnv("DASHSCOPE_COMPLETIONS_PATH") ?? ReadConfigOrEnv("ALIBABA_COMPLETIONS_PATH");
    }
    else
    {
      apiKey = options?.ApiKey ?? ReadConfigOrEnv(prefix + "_API_KEY") ?? "";
      configuredBaseUrl = options?.BaseUrl ?? ReadConfigOrEnv(prefix + "_BASE_URL");
      configuredPath = options?.CompletionsPath ?? ReadConfigOrEnv(prefix + "_COMPLETIONS_PATH");
    }

    var baseUrl = string.IsNullOrEmpty(configuredBaseUrl) ? Defaults[Name].Url : configuredBaseUrl;
    var defaultPath = Name == "zhipu" ? "/v4/chat/completions" : "/v1/chat/completions";
    var completionsPath = string.IsNullOrEmpty(configuredPath) ? defaultPath : configuredPath;
    var defaultModel = options?.DefaultModel ?? Defaults[Name].Model;
    var maxTokens = options?.MaxTokens ?? 4096;
    var modelMap = options?.ModelMap ?? new Dictionary<string, string>();

    if (requireCredentials)
    {
      var usingCustomOpenAi = Name == "openai" && !string.IsNullOrEmpty(configuredBaseUrl);
      if (string.IsNullOrEmpty(apiKey) && !usingCustomOpenAi)
      {
        string msg = Name switch
        {
          "openai" => "OPENAI_API_KEY is not set. Add it to your environment to use the OpenAI AI provider.",
          "alibaba" => "DASHSCOPE_API_KEY (or ALIBABA_API_KEY) is not set. Add it to your environment to use the Alibaba Qwen AI provider.",
          "deepseek" => "DEEPSEEK_API_KEY is not set. Add it to your environment to use the DeepSeek AI provider.",
          "minimax" => "MINIMAX_API_KEY is not set. Add it to your environment to use the MiniMax AI provider.",
          "moonshot" => "MOONSHOT_API_KEY is not set. Add it to your environment to use the Moonshot (Kimi) AI provider.",
          "xai" => "XAI_API_KEY is not set. Add it to your environment to use the xAI Grok AI provider.",
          "zhipu" => "ZHIPU_API_KEY is not set. Add it to your environment to use the Zhipu GLM AI provider.",
          _ => $"Missing {prefix}_API_KEY"
        };
        throw new InvalidOperationException(msg);
      }
    }

    var host = NormalizedHostname(baseUrl);
    string api = Name == "openai"
      ? options?.Api ?? (host == "api.openai.com" ? "responses" : "chat-completions")
      : "chat-completions";
    string quotaSemantics = Name == "openai"
      ? options?.QuotaSemantics ?? (host == "api.openai.com" || host?.EndsWith(".openai.azure.com", StringComparison.Ordinal) == true ? "openai" : "retryable")
      : "default";
    bool supportsServerTools = options?.SupportsServerTools ?? true;
    int rateLimitRetries = Name == "moonshot" ? options?.RateLimitRetries ?? DefaultMaxRetries : DefaultMaxRetries;
    bool retryUntilAborted = Name == "moonshot" && options?.RetryUntilAborted == true;
    bool waitForCredit = Name == "deepseek" && options?.WaitForCredit == true;
    int firstTokenMs = ResolveBoundMs(options?.FirstTokenTimeoutMs, ReadEnv("MOL_DEEPSEEK_FIRST_TOKEN_TIMEOUT_MS"), DeepseekDefaultFirstTokenTimeoutMs);
    int silenceMs = ResolveBoundMs(options?.StreamSilenceTimeoutMs, ReadEnv("MOL_DEEPSEEK_STREAM_SILENCE_TIMEOUT_MS"), DeepseekDefaultStreamSilenceTimeoutMs);

    return new ResolvedProviderConfig(
      apiKey,
      baseUrl,
      completionsPath,
      defaultModel,
      maxTokens,
      modelMap,
      api,
      quotaSemantics,
      supportsServerTools,
      rateLimitRetries,
      retryUntilAborted,
      waitForCredit,
      firstTokenMs,
      silenceMs);
  }

  private static bool IsNativeDeepseekEndpoint(string endpoint)
  {
    if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri)) return false;
    if (uri.Scheme != "https") return false;
    if (uri.Host != "api.deepseek.com") return false;
    if (!uri.IsDefaultPort) return false;
    if (!string.IsNullOrEmpty(uri.UserInfo)) return false;
    if (!string.IsNullOrEmpty(uri.Query.TrimStart('?'))) return false;
    if (!string.IsNullOrEmpty(uri.Fragment.TrimStart('#'))) return false;
    return uri.AbsolutePath is "/v1/chat/completions" or "/chat/completions";
  }

  public ImageTokenEstimate EstimateImageInputTokens(ImageInputSize image)
  {
    if (Name != "deepseek") return new ImageTokenEstimate(false);
    var cfg = ResolveConfig(requireCredentials: false);
    if (!IsNativeDeepseekEndpoint(cfg.BaseUrl + cfg.CompletionsPath)) return new ImageTokenEstimate(false);
    var upstream = cfg.ModelMap.TryGetValue(image.Model, out var mapped) ? mapped : image.Model;
    if (!DeepseekVisionModels.Contains(upstream)) return new ImageTokenEstimate(false);
    if (!DeepseekVisionMediaTypes.Contains(image.MediaType.ToLowerInvariant())) return new ImageTokenEstimate(false);
    return new ImageTokenEstimate(true, DeepseekVisionTokensUpperBound);
  }

  internal static string MinimaxModelLine(string model)
  {
    if (MinimaxM4Pattern.IsMatch(model)) return "effort";
    if (MinimaxM31Pattern.IsMatch(model)) return "effort";
    if (MinimaxM3Pattern.IsMatch(model)) return "m3";
    if (MinimaxM2Pattern.IsMatch(model)) return "m2";
    if (MinimaxUnknownMPattern.IsMatch(model))
    {
      throw new InvalidOperationException(
        $"MiniMax model \"{model}\" is not mapped in @molecule/api-ai-minimax yet — add its line to " +
        "modelLine() in provider.ts. The bond cannot know whether it takes images or a " +
        "reasoning_effort, and will not guess.");
    }
    return "m2";
  }

  private static readonly string[] K3EffortLevels = ["low", "high", "max"];
  private static readonly string[] K32FlashEffortLevels = ["low", "medium", "high", "xhigh", "max"];

  /// <summary>
  ///   The reasoning_effort levels a Kimi K3 model accepts, ascending. <paramref name="catalogModel" /> is the
  ///   catalog id, not a mapped upstream one. Source: the provider's own Model Parameter Reference
  ///   (platform.kimi.ai/docs/api/models-overview), read 2026-12-28; kimi-k3.2-flash adds medium and xhigh to
  ///   the three levels of every other kimi-k3 id. Only a listed level is sent: Moonshot answers an
  ///   undocumented one with 200 and ignores it, so the turn would run at the upstream default, max.
  /// </summary>
  internal static IReadOnlyList<string> MoonshotEffortLevels(string catalogModel) =>
    catalogModel == "kimi-k3.2-flash" ? K32FlashEffortLevels : K3EffortLevels;

  private bool ShouldUseResponsesApi(ResolvedProviderConfig cfg, JsonArray? serverTools)
  {
    if (Name == "openai") return cfg.Api == "responses";
    if (serverTools is null || serverTools.Count == 0) return false;
    var host = NormalizedHostname(cfg.BaseUrl);
    if (host is null) return false;
    return Name switch
    {
      "alibaba" => AlibabaOfficialHosts.Contains(host) || host.EndsWith(".maas.aliyuncs.com", StringComparison.Ordinal),
      "minimax" => MinimaxOfficialHosts.Contains(host),
      "moonshot" => MoonshotOfficialHosts.Contains(host),
      "xai" => host == "api.x.ai",
      _ => false
    };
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

  private static JsonObject ErrorEvent(string message, string errorKey = "ai.error.apiError") =>
    new() { ["type"] = "error", ["message"] = message, ["errorKey"] = errorKey };

  private static bool IsNullBody(HttpResponseMessage response) =>
    response.Content is null || response.Content.GetType().Name == "EmptyContent";

  private static JsonNode ParseToolInputSafe(string? json)
  {
    if (string.IsNullOrEmpty(json)) return new JsonObject();
    try { return JsonNode.Parse(json) ?? new JsonObject(); }
    catch (JsonException) { return new JsonObject(); }
  }

  private static bool TryParseStrictToolObject(string? json, out JsonObject parsed)
  {
    parsed = null!;
    if (string.IsNullOrEmpty(json)) return false;
    try
    {
      if (JsonNode.Parse(json) is JsonObject obj)
      {
        parsed = obj;
        return true;
      }
      return false;
    }
    catch (JsonException) { return false; }
  }

  private AiUpstreamError? ParseUpstreamError(string text)
  {
    try
    {
      var payload = JsonNode.Parse(text) as JsonObject;
      if (Name == "xai")
      {
        var nested = payload?["error"] as JsonObject;
        string? xType = nested?["type"]?.GetValueKind() == JsonValueKind.String
          ? nested["type"]!.GetValue<string>()
          : nested?["code"]?.GetValueKind() == JsonValueKind.String
            ? nested["code"]!.GetValue<string>()
            : payload?["code"]?.GetValueKind() == JsonValueKind.String
              ? payload["code"]!.GetValue<string>()
              : null;
        string? xMsg = nested?["message"]?.GetValueKind() == JsonValueKind.String
          ? nested["message"]!.GetValue<string>()
          : payload?["error"]?.GetValueKind() == JsonValueKind.String
            ? payload["error"]!.GetValue<string>()
            : null;
        if (xMsg is { Length: > 500 }) xMsg = xMsg[..500];
        if (string.IsNullOrEmpty(xType) && string.IsNullOrEmpty(xMsg)) return null;
        return new AiUpstreamError(string.IsNullOrEmpty(xType) ? null : xType, string.IsNullOrEmpty(xMsg) ? null : xMsg);
      }

      var err = payload?["error"] as JsonObject;
      string? type;
      if (Name == "openai")
      {
        type = err?["code"]?.GetValueKind() == JsonValueKind.String
          ? err["code"]!.GetValue<string>()
          : err?["type"]?.GetValueKind() == JsonValueKind.String
            ? err["type"]!.GetValue<string>()
            : null;
      }
      else
      {
        type = err?["type"]?.GetValueKind() == JsonValueKind.String
          ? err["type"]!.GetValue<string>()
          : err?["code"]?.GetValueKind() == JsonValueKind.String
            ? err["code"]!.GetValue<string>()
            : null;
      }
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

  private bool IsQuotaExhausted(int status, AiUpstreamError? upstream, string quotaSemantics)
  {
    if (upstream?.Type is null) return false;
    return Name switch
    {
      "openai" => quotaSemantics == "openai" && status == 429 && OpenAiQuotaCodes.Contains(upstream.Type),
      "alibaba" => status == 429 && upstream.Type == "BudgetLimitExceeded",
      "moonshot" => upstream.Type == "exceeded_current_quota_error",
      "zhipu" => status == 429 && ZhipuQuotaCodes.Contains(upstream.Type),
      _ => false
    };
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

  private JsonArray FormatChatMessages(
    JsonArray messages,
    string? system,
    JsonNode? cacheControl,
    bool replayReasoning,
    bool supportsImages)
  {
    var formatted = new JsonArray();
    if (!string.IsNullOrEmpty(system))
    {
      if (cacheControl is not null && Name is "alibaba" or "minimax")
      {
        formatted.Add(new JsonObject
        {
          ["role"] = "system",
          ["content"] = new JsonArray(new JsonObject
          {
            ["type"] = "text",
            ["text"] = system,
            ["cache_control"] = new JsonObject { ["type"] = "ephemeral" }
          })
        });
      }
      else
      {
        formatted.Add(new JsonObject { ["role"] = "system", ["content"] = system });
      }
    }

    foreach (var msgNode in messages)
    {
      var msg = msgNode!.AsObject();
      var role = msg["role"]!.GetValue<string>();
      var reasoning = msg["reasoning"]?.GetValueKind() == JsonValueKind.String
        ? msg["reasoning"]!.GetValue<string>()
        : null;
      var legacyReasoning = msg["_reasoning"]?.GetValueKind() == JsonValueKind.String
        ? msg["_reasoning"]!.GetValue<string>()
        : null;

      if (Name == "openai" && role == "system")
      {
        var sysText = msg["content"] is JsonValue sv && sv.TryGetValue<string>(out var st) ? st : "";
        formatted.Add(new JsonObject { ["role"] = "system", ["content"] = sysText });
        continue;
      }

      if (msg["content"] is JsonValue scalar && scalar.TryGetValue<string>(out var contentText))
      {
        var item = new JsonObject { ["role"] = role, ["content"] = contentText };
        if (Name == "deepseek" && replayReasoning && role == "assistant")
          item["reasoning_content"] = reasoning ?? "";
        else if (Name == "moonshot" && role == "assistant" && !string.IsNullOrEmpty(reasoning))
          item["reasoning_content"] = reasoning;
        formatted.Add(item);
        continue;
      }

      var blocks = msg["content"]!.AsArray();
      var parts = new JsonArray();
      var toolCalls = new JsonArray();
      var toolResults = new List<JsonObject>();

      foreach (var blockNode in blocks)
      {
        var block = blockNode!.AsObject();
        var type = block["type"]?.GetValue<string>() ?? "";
        switch (type)
        {
          case "text":
            parts.Add(new JsonObject { ["type"] = "text", ["text"] = block["text"]?.DeepClone() });
            break;
          case "image":
            if (supportsImages)
            {
              parts.Add(new JsonObject
              {
                ["type"] = "image_url",
                ["image_url"] = new JsonObject
                {
                  ["url"] = $"data:{block["mediaType"]?.ToString() ?? ""};base64,{block["data"]?.ToString() ?? ""}"
                }
              });
            }
            break;
          case "tool_use":
            string argsJson = Name == "openai"
              ? (block["input"] ?? new JsonObject()).ToJsonString(WireJson)
              : block.ContainsKey("input")
                ? (block["input"]?.ToJsonString(WireJson) ?? "null")
                : "{}";
            toolCalls.Add(new JsonObject
            {
              ["id"] = block["id"]?.DeepClone(),
              ["type"] = "function",
              ["function"] = new JsonObject
              {
                ["name"] = block["name"]?.DeepClone(),
                ["arguments"] = argsJson
              }
            });
            break;
          case "tool_result":
            string resultText = block["content"] is JsonValue rv && rv.TryGetValue<string>(out var rs)
              ? rs
              : (block["content"]?.ToJsonString(WireJson) ?? "null");
            toolResults.Add(new JsonObject
            {
              ["role"] = "tool",
              ["tool_call_id"] = block["tool_use_id"]?.DeepClone(),
              ["content"] = resultText
            });
            break;
          case "document":
          case "audio":
          case "video":
            var mediaType = block["mediaType"]?.ToString() ?? "unknown";
            var kind = char.ToUpperInvariant(type[0]) + type[1..];
            parts.Add(new JsonObject
            {
              ["type"] = "text",
              ["text"] = $"[{kind} attachment ({mediaType}) — not supported by this provider]"
            });
            break;
          default:
            if (Name is "alibaba" or "zhipu")
            {
              var fallbackMedia = block["mediaType"]?.ToString() ?? "unknown";
              var fallbackKind = type.Length > 0 ? char.ToUpperInvariant(type[0]) + type[1..] : "";
              parts.Add(new JsonObject
              {
                ["type"] = "text",
                ["text"] = $"[{fallbackKind} attachment ({fallbackMedia}) — not supported by this provider]"
              });
            }
            else if (Name == "openai")
            {
              parts.Add(new JsonObject { ["type"] = "text", ["text"] = "" });
            }
            break;
        }
      }

      if (toolResults.Count > 0)
      {
        foreach (var tr in toolResults) formatted.Add(tr);
        if (parts.Count > 0)
        {
          var trailing = new JsonObject { ["role"] = role, ["content"] = parts };
          if (Name == "deepseek" && replayReasoning && role == "assistant")
            trailing["reasoning_content"] = reasoning ?? "";
          formatted.Add(trailing);
        }
      }
      else if (toolCalls.Count > 0)
      {
        var assistant = new JsonObject
        {
          ["role"] = "assistant",
          ["content"] = parts.Count > 0 ? parts : null
        };
        if (Name == "deepseek" && replayReasoning)
          assistant["reasoning_content"] = reasoning ?? "";
        else if (Name == "moonshot")
          assistant["reasoning_content"] = reasoning ?? legacyReasoning ?? "";
        assistant["tool_calls"] = toolCalls;
        formatted.Add(assistant);
      }
      else
      {
        JsonNode content = parts.Count == 1 && parts[0]?["type"]?.ToString() == "text"
          ? parts[0]!["text"]!.DeepClone()
          : parts;
        var item = new JsonObject { ["role"] = role, ["content"] = content };
        if (Name == "deepseek" && replayReasoning && role == "assistant")
          item["reasoning_content"] = reasoning ?? "";
        else if (Name == "moonshot" && role == "assistant" && !string.IsNullOrEmpty(reasoning))
          item["reasoning_content"] = reasoning;
        formatted.Add(item);
      }
    }

    return formatted;
  }

  private static JsonArray FormatFunctionTools(JsonArray? tools)
  {
    var functions = new JsonArray();
    if (tools is null) return functions;
    foreach (var tool in tools)
    {
      functions.Add(new JsonObject
      {
        ["type"] = "function",
        ["function"] = new JsonObject
        {
          ["name"] = tool!["name"]?.DeepClone(),
          ["description"] = tool["description"]?.DeepClone(),
          ["parameters"] = tool["parameters"]?.DeepClone()
        }
      });
    }
    return functions;
  }

  private JsonObject BuildChatCompletionsBody(
    JsonObject requestOptions,
    ResolvedProviderConfig cfg,
    string canonicalModel,
    string model,
    string? minimaxLine,
    int maxTokens,
    bool useStream)
  {
    var body = Name == "xai"
      ? new JsonObject()
      : (requestOptions["extraBody"]?.DeepClone().AsObject() ?? new JsonObject());

    if (requestOptions["endUserId"] is JsonValue eu && eu.TryGetValue<string>(out var endUserId) && !string.IsNullOrEmpty(endUserId))
      body[Name == "openai" ? "safety_identifier" : "user"] = endUserId;

    var thinking = requestOptions["thinking"] as JsonObject;
    var system = requestOptions["system"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["system"]!.GetValue<string>()
      : null;
    bool supportsImages = Name != "minimax" || minimaxLine != "m2";
    var messages = FormatChatMessages(
      requestOptions["messages"]!.AsArray(),
      system,
      requestOptions["cacheControl"],
      replayReasoning: Name == "deepseek" && thinking is not null,
      supportsImages: supportsImages);

    body["model"] = model;
    body[Name == "deepseek" ? "max_tokens" : "max_completion_tokens"] = maxTokens;
    body["messages"] = messages;

    if (Name == "openai")
    {
      if (useStream)
      {
        body["stream"] = true;
        body["stream_options"] = new JsonObject { ["include_usage"] = true };
      }
    }
    else
    {
      body["stream"] = useStream;
      if (useStream) body["stream_options"] = new JsonObject { ["include_usage"] = true };
    }

    if (Name == "deepseek" && requestOptions["stop"] is JsonArray rawStop)
    {
      var stopArr = new JsonArray();
      foreach (var item in rawStop)
      {
        if (item is JsonValue sv && sv.TryGetValue<string>(out var s) && s.Length > 0)
        {
          if (stopArr.Count < DeepseekMaxStopSequences) stopArr.Add(s);
        }
      }
      if (stopArr.Count > 0) body["stop"] = stopArr;
    }

    var functions = FormatFunctionTools(requestOptions["tools"] as JsonArray);
    var allTools = new JsonArray();
    foreach (var fn in functions) allTools.Add(fn!.DeepClone());

    if (requestOptions["serverTools"] is JsonArray serverTools && serverTools.Count > 0)
    {
      if (Name == "deepseek")
      {
        foreach (var stNode in serverTools)
        {
          if (stNode is not JsonObject st) continue;
          var type = st["type"]?.GetValue<string>() ?? "";
          bool isSearch = type is "web_search" or "deepseek_web_search";
          if (isSearch && functions.Count > 0 && thinking is null) continue;
          var mapped = new JsonObject { ["type"] = isSearch ? "deepseek_web_search" : type };
          foreach (var (k, v) in st)
          {
            if (k is "type" or "name") continue;
            mapped[k] = v?.DeepClone();
          }
          allTools.Add(mapped);
        }
      }
      else if (Name == "zhipu" && cfg.SupportsServerTools)
      {
        foreach (var stNode in serverTools)
        {
          if (stNode is not JsonObject st) continue;
          var type = st["type"]?.GetValue<string>() ?? "";
          var nested = new JsonObject { ["enable"] = true, ["search_result"] = true };
          foreach (var (k, v) in st)
          {
            if (k is "type" or "name") continue;
            nested[k] = v?.DeepClone();
          }
          allTools.Add(new JsonObject { ["type"] = type, [type] = nested });
        }
      }
    }

    if (allTools.Count > 0)
    {
      body["tools"] = allTools;
      var tcStr = requestOptions["toolChoice"] is JsonValue tcv && tcv.TryGetValue<string>(out var ts) ? ts : null;
      var tcObj = requestOptions["toolChoice"] as JsonObject;
      bool isForced = tcStr == "required" || (tcObj is not null && tcObj["type"]?.ToString() == "tool");

      if (Name == "alibaba" && isForced && thinking is null)
      {
        body["enable_thinking"] = false;
        body["chat_template_kwargs"] = new JsonObject { ["enable_thinking"] = false };
      }

      bool applyToolChoice = Name != "deepseek" || (functions.Count > 0 && !(isForced && thinking is not null));
      if (applyToolChoice)
      {
        if (tcStr == "required")
          body["tool_choice"] = "required";
        else if (tcObj is not null && tcObj["type"]?.ToString() == "tool")
          body["tool_choice"] = new JsonObject
          {
            ["type"] = "function",
            ["function"] = new JsonObject { ["name"] = tcObj["name"]?.DeepClone() }
          };
      }
    }

    var thinkingEffort = thinking?["effort"]?.GetValueKind() == JsonValueKind.String
      ? thinking["effort"]!.GetValue<string>()
      : null;
    int budgetTokens = TryGetInt(thinking?["budgetTokens"], out var bt) ? bt : 0;

    switch (Name)
    {
      case "openai":
        if (requestOptions["temperature"] is JsonNode oTemp) body["temperature"] = oTemp.DeepClone();
        if (!string.IsNullOrEmpty(thinkingEffort)) body["reasoning_effort"] = thinkingEffort;
        break;

      case "alibaba":
        if (thinking is not null)
        {
          body["enable_thinking"] = true;
          body["thinking_budget"] = thinking["budgetTokens"]?.DeepClone();
        }
        else if (requestOptions["temperature"] is JsonNode aTemp)
        {
          body["temperature"] = aTemp.DeepClone();
        }
        break;

      case "deepseek":
        if (thinking is not null)
        {
          body["thinking"] = new JsonObject { ["type"] = "enabled" };
          body["reasoning_effort"] = !string.IsNullOrEmpty(thinkingEffort)
            ? thinkingEffort
            : budgetTokens >= 12_000 ? "max" : "high";
        }
        else
        {
          body["thinking"] = new JsonObject { ["type"] = "disabled" };
          if (requestOptions["temperature"] is JsonNode dTemp) body["temperature"] = dTemp.DeepClone();
        }
        break;

      case "minimax":
        if (minimaxLine == "effort")
        {
          body["thinking"] = new JsonObject { ["type"] = "adaptive" };
          if (!string.IsNullOrEmpty(thinkingEffort)) body["reasoning_effort"] = thinkingEffort;
        }
        else if (minimaxLine == "m3")
        {
          body["thinking"] = new JsonObject { ["type"] = thinking is not null ? "adaptive" : "disabled" };
          if (thinking is null) body["chat_template_kwargs"] = new JsonObject { ["enable_thinking"] = false };
        }
        body["reasoning_split"] = true;
        if (thinking is null && requestOptions["temperature"] is JsonNode mmTemp) body["temperature"] = mmTemp.DeepClone();
        break;

      case "moonshot":
        if (canonicalModel.StartsWith("kimi-k3", StringComparison.Ordinal))
        {
          if (thinkingEffort is not null && MoonshotEffortLevels(canonicalModel).Contains(thinkingEffort))
            body["reasoning_effort"] = thinkingEffort;
        }
        else if (canonicalModel.StartsWith("kimi-k2.7-code", StringComparison.Ordinal))
        {
          // Forced thinking, no depth knob.
        }
        else if (thinking is not null)
        {
          body["reasoning_effort"] = !string.IsNullOrEmpty(thinkingEffort)
            ? thinkingEffort
            : budgetTokens >= 8_000 ? "high" : "low";
        }
        else
        {
          var envEffort = ReadEnv("KIMI_REASONING_EFFORT");
          var effort = (string.IsNullOrEmpty(envEffort) ? "disabled" : envEffort).ToLowerInvariant();
          if (effort is "minimal" or "low" or "medium" or "high")
            body["reasoning_effort"] = effort;
          else
            body["thinking"] = new JsonObject { ["type"] = "disabled" };
        }
        if (requestOptions["temperature"] is JsonNode msTemp) body["temperature"] = msTemp.DeepClone();
        break;

      case "xai":
      case "zhipu":
        if (thinking is not null)
        {
          body["reasoning_effort"] = !string.IsNullOrEmpty(thinkingEffort)
            ? thinkingEffort
            : budgetTokens >= 8_000 ? "high" : "low";
        }
        else if (requestOptions["temperature"] is JsonNode xzTemp)
        {
          body["temperature"] = xzTemp.DeepClone();
        }
        break;
    }

    return body;
  }

  public IAsyncEnumerable<JsonObject> ChatAsync(JsonObject requestOptions, CancellationToken cancel = default) =>
    ChatAsync(requestOptions, null, cancel);

  public IAsyncEnumerable<JsonObject> ChatAsync(JsonObject requestOptions, ChatCallHooks? hooks, CancellationToken cancel = default) =>
    Name == "deepseek"
      ? ChatDeepseekAsync(requestOptions, hooks, cancel)
      : ChatStandardAsync(requestOptions, cancel);

  private string? ExtractTraceId(HttpResponseMessage response)
  {
    string[] headerNames = Name switch
    {
      "openai" => ["x-request-id", "request-id"],
      "deepseek" => ["x-ds-trace-id", "x-request-id", "request-id"],
      _ => ["x-request-id", "request-id", "x-ds-trace-id"]
    };
    foreach (var header in headerNames)
    {
      if (response.Headers.TryGetValues(header, out var values) && values.FirstOrDefault() is { Length: > 0 } value)
        return value;
    }
    return null;
  }

  private string FormatHttpErrorMessage(int status, string detail, string errorBody, ResolvedProviderConfig cfg)
  {
    var parsedErr = ParseUpstreamError(errorBody);
    return Name switch
    {
      "openai" => IsQuotaExhausted(status, parsedErr, cfg.QuotaSemantics)
        ? "AI service is unavailable right now. Please try again later."
        : status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 => "AI service configuration error.",
          400 when OpenAiContextPattern.IsMatch(detail) => "Conversation too long for the model's context window.",
          400 => "AI request was invalid — check the model and request parameters.",
          503 or 502 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again."
        },
      "alibaba" => IsQuotaExhausted(status, parsedErr, cfg.QuotaSemantics)
        ? "AI service is unavailable right now. Please try again later."
        : status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 => "AI service configuration error.",
          400 when AlibabaContextPattern.IsMatch(detail) => "Input too long for model context window.",
          400 => "AI request was invalid — check the model and request parameters.",
          503 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again."
        },
      "moonshot" => status == 429 && parsedErr?.Type == "exceeded_current_quota_error"
        ? "AI service is unavailable right now. Please try again later."
        : status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 => "AI service configuration error.",
          400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
          400 => "AI request was invalid — check the model and request parameters.",
          503 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again."
        },
      "zhipu" => IsQuotaExhausted(status, parsedErr, cfg.QuotaSemantics)
        ? "AI service is unavailable right now. Please try again later."
        : status switch
        {
          429 => "AI rate limit exceeded. Please try again shortly.",
          401 => "AI service configuration error.",
          400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
          400 => "AI request was invalid — check the model and request parameters.",
          503 => "AI service is temporarily overloaded. Please try again in a moment.",
          _ => "AI service error. Please try again."
        },
      "xai" => status switch
      {
        429 => "AI rate limit exceeded. Please try again shortly.",
        401 => "AI service configuration error.",
        400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
        400 when XaiInvalidImagePattern.IsMatch(detail) => "An attached image was rejected by the AI provider (too small or invalid). Remove or replace the attachment and try again.",
        400 => "AI request was invalid — check the model and request parameters.",
        503 => "AI service is temporarily overloaded. Please try again in a moment.",
        _ => "AI service error. Please try again."
      },
      "deepseek" => status switch
      {
        429 => "AI rate limit exceeded. Please try again shortly.",
        401 => "AI service configuration error (HTTP 401) — the API key was rejected.",
        402 => "AI service is unavailable — provider credit balance too low.",
        _ when DeepseekBalancePattern.IsMatch(detail) => "AI service is unavailable — provider credit balance too low.",
        400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
        400 => "AI request was invalid — check the model and request parameters.",
        500 or 502 or 503 or 504 or 529 => "AI service is temporarily overloaded. Please try again in a moment.",
        _ => $"AI service error (HTTP {status}). Please try again."
      },
      _ => status switch
      {
        429 => "AI rate limit exceeded. Please try again shortly.",
        401 => "AI service configuration error.",
        400 when ContextLengthPattern.IsMatch(detail) => "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation.",
        400 => "AI request was invalid — check the model and request parameters.",
        503 => "AI service is temporarily overloaded. Please try again in a moment.",
        _ => "AI service error. Please try again."
      }
    };
  }

  private string ExtractErrorDetail(int status, string errorBody)
  {
    string detail = $"HTTP {status}";
    try
    {
      var parsed = JsonNode.Parse(errorBody) as JsonObject;
      if (Name == "xai")
      {
        if (parsed?["error"]?.GetValueKind() == JsonValueKind.String && parsed["error"]!.GetValue<string>() is { Length: > 0 } errStr)
        {
          var code = parsed["code"]?.GetValueKind() == JsonValueKind.String ? parsed["code"]!.GetValue<string>() : null;
          return !string.IsNullOrEmpty(code) ? $"{code}: {errStr}" : errStr;
        }
        if ((parsed?["error"] as JsonObject)?["message"]?.GetValueKind() == JsonValueKind.String
          && (parsed!["error"]!["message"]!.GetValue<string>() is { Length: > 0 } xMsg))
        {
          return xMsg;
        }
      }
      else if ((parsed?["error"] as JsonObject)?["message"]?.GetValueKind() == JsonValueKind.String
        && (parsed!["error"]!["message"]!.GetValue<string>() is { Length: > 0 } msg))
      {
        return msg;
      }
    }
    catch (JsonException)
    {
      if (errorBody.Length is > 0 and < 200) return errorBody;
    }
    return detail;
  }

  private async IAsyncEnumerable<JsonObject> ChatStandardAsync(
    JsonObject requestOptions,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    var cfg = ResolveConfig(requireCredentials: true);
    if (cfg.RetryUntilAborted && !cancel.CanBeCanceled)
    {
      throw new ArgumentException("Moonshot rateLimitRetries 'until-aborted' requires params.signal for caller cancellation.");
    }

    var canonicalModel = requestOptions["model"]?.GetValue<string>() ?? cfg.DefaultModel;
    string? minimaxLine = Name == "minimax" ? MinimaxModelLine(canonicalModel) : null;
    var model = cfg.ModelMap.TryGetValue(canonicalModel, out var mappedModel) ? mappedModel : canonicalModel;
    var maxTokens = requestOptions["maxTokens"]?.GetValue<int>() ?? cfg.MaxTokens;
    var useStream = requestOptions["stream"]?.GetValue<bool>() ?? true;
    var serverTools = requestOptions["serverTools"] as JsonArray;
    bool isResponses = ShouldUseResponsesApi(cfg, serverTools);
    bool reportSearch = serverTools is { Count: > 0 };

    if (!isResponses && reportSearch && Name is "alibaba" or "minimax" or "moonshot" or "xai")
      options?.Logger?.Write(Severity.Warn, $"{Name} server tools dropped on non-official host");

    var requestId = requestOptions["requestId"]?.GetValue<string>() ?? Guid.NewGuid().ToString();
    var endUserId = requestOptions["endUserId"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["endUserId"]!.GetValue<string>()
      : null;

    var body = isResponses
      ? OpenAiResponses.BuildBody(Name, requestOptions, model, maxTokens, useStream, requestId)
      : BuildChatCompletionsBody(requestOptions, cfg, canonicalModel, model, minimaxLine, maxTokens, useStream);

    var path = isResponses ? "/v1/responses" : cfg.CompletionsPath;
    var endpoint = cfg.BaseUrl + path;
    var serializedBody = body.ToJsonString(WireJson);

    int timeoutMs = options?.TimeoutMs ?? (Name == "moonshot" ? MoonshotDefaultTimeoutMs : DefaultTimeoutMs);
    using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    if (!cancel.CanBeCanceled || options?.TimeoutMs is not null)
      timeoutCts.CancelAfter(timeoutMs);
    var effectiveToken = timeoutCts.Token;

    HttpResponseMessage? response = null;
    string? rejectedBody = null;
    string? rejectedBodyReadError = null;

    try
    {
      for (int attempt = 0; cfg.RetryUntilAborted || attempt <= cfg.RateLimitRetries; attempt++)
      {
        if (cancel.IsCancellationRequested) cancel.ThrowIfCancellationRequested();
        response?.Dispose();
        response = null;
        rejectedBody = null;
        rejectedBodyReadError = null;

        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
          Content = new StringContent(serializedBody, Encoding.UTF8)
        };
        request.Content.Headers.ContentType = new("application/json");
        if (!string.IsNullOrEmpty(cfg.ApiKey))
          request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);
        request.Headers.TryAddWithoutValidation("X-Mol-Request-Id", requestId);

        bool sendFailed = false;
        try
        {
          response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, effectiveToken);
        }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          sendFailed = true;
        }
        if (sendFailed || response is null)
        {
          yield return ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        int status = (int)response.StatusCode;
        if (status is 429 or 503)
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
          }

          var upstreamError = ParseUpstreamError(rejectedBody);
          var quotaExhausted = IsQuotaExhausted(status, upstreamError, cfg.QuotaSemantics);
          bool willRetry = cfg.RetryUntilAborted || (!quotaExhausted && attempt < cfg.RateLimitRetries);
          var hasRetryAfter = TryParseRetryAfterSeconds(response, out var retryAfterSeconds);
          int delayMs = 0;
          if (willRetry)
          {
            int expDelay = (int)Math.Min(1000L * (1L << Math.Min(attempt, 15)), 30_000L);
            int baseDelay = hasRetryAfter ? Math.Min(retryAfterSeconds * 1000, 60_000) : expDelay;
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
        if (rejectedBody is null)
        {
          try { errorBody = await response.Content.ReadAsStringAsync(effectiveToken); }
          catch (Exception)
          {
            if (cancel.IsCancellationRequested) throw;
          }
        }
        var detail = ExtractErrorDetail(status, errorBody);
        if (!string.IsNullOrEmpty(rejectedBodyReadError) && Name is "alibaba" or "zhipu")
          detail = $"{detail}; response body read failed: {rejectedBodyReadError}";
        yield return ErrorEvent(FormatHttpErrorMessage(status, detail, errorBody, cfg));
        yield break;
      }

      var meta = new JsonObject { ["requestId"] = requestId, ["endpoint"] = endpoint };
      if (ExtractTraceId(response) is { } traceId) meta["traceId"] = traceId;

      if (!useStream)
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
          parseFailed = true;
        }
        if (parseFailed)
        {
          yield return ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        var events = isResponses
          ? OpenAiResponses.ParseNonStreaming(Name, data!, model, reportSearch)
          : ParseChatNonStreaming(data!, meterServerTools: false);
        foreach (var evt in events) yield return evt;
        yield break;
      }

      var streamEvents = isResponses
        ? OpenAiResponses.ParseStream(Name, response, model, meta, endUserId, reportSearch, effectiveToken)
        : ParseChatStreaming(response, meta, endUserId, meterServerTools: false, effectiveToken);

      await using var enumerator = streamEvents.GetAsyncEnumerator(effectiveToken);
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
        yield return ErrorEvent("AI service error. Please try again.");
    }
    finally
    {
      response?.Dispose();
    }
  }

  private sealed class FirstTokenHeaderTimeoutException(int boundMs) : Exception($"DeepSeek sent no response headers within {boundMs} ms")
  {
    public int BoundMs => boundMs;
  }

  private async IAsyncEnumerable<JsonObject> ChatDeepseekAsync(
    JsonObject requestOptions,
    ChatCallHooks? hooks,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    var cfg = ResolveConfig(requireCredentials: true);
    var canonicalModel = requestOptions["model"]?.GetValue<string>() ?? cfg.DefaultModel;
    var model = cfg.ModelMap.TryGetValue(canonicalModel, out var mappedModel) ? mappedModel : canonicalModel;
    var maxTokens = requestOptions["maxTokens"]?.GetValue<int>() ?? cfg.MaxTokens;
    var useStream = requestOptions["stream"]?.GetValue<bool>() ?? true;

    var requestId = requestOptions["requestId"]?.GetValue<string>() ?? Guid.NewGuid().ToString();
    var endUserId = requestOptions["endUserId"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["endUserId"]!.GetValue<string>()
      : null;

    var body = BuildChatCompletionsBody(requestOptions, cfg, canonicalModel, model, null, maxTokens, useStream);
    var endpoint = cfg.BaseUrl + cfg.CompletionsPath;
    var serializedBody = body.ToJsonString(WireJson);
    int ceilingMs = options?.TimeoutMs ?? DefaultTimeoutMs;

    for (int stalledAttempt = 0; ; stalledAttempt++)
    {
      using var attemptCts = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      Timer? ceilingTimer = null;
      void PauseCeiling()
      {
        ceilingTimer?.Dispose();
        ceilingTimer = null;
      }
      void RestartCeiling()
      {
        PauseCeiling();
        ceilingTimer = new Timer(_ => { try { attemptCts.Cancel(); } catch (ObjectDisposedException) { } }, null, ceilingMs, Timeout.Infinite);
      }
      RestartCeiling();

      HttpResponseMessage? response = null;
      string? rejectedBody = null;
      long requestSentAt = 0;

      try
      {
        FirstTokenHeaderTimeoutException? headerTimeout = null;
        bool preResponseFailed = false;
        try
        {
          (response, requestSentAt, rejectedBody) = await SendDeepseekWithRetriesAsync(
            endpoint,
            cfg,
            model,
            requestId,
            serializedBody,
            useStream,
            attemptCts,
            RestartCeiling,
            PauseCeiling,
            hooks,
            cancel);
        }
        catch (FirstTokenHeaderTimeoutException ex)
        {
          headerTimeout = ex;
        }
        catch (Exception) when (!cancel.IsCancellationRequested)
        {
          preResponseFailed = true;
        }

        if (headerTimeout is not null)
        {
          bool willRetry = stalledAttempt < DeepseekMaxStallRetries;
          ReportDeepseekStall(model, "before_content", headerTimeout.BoundMs, stalledAttempt + 1, willRetry, 0, 0);
          if (willRetry) continue;
          yield return ErrorEvent(T("ai.error.apiError"));
          yield break;
        }

        if (preResponseFailed)
        {
          yield return ErrorEvent("AI service error. Please try again.");
          yield break;
        }

        var meta = new JsonObject { ["requestId"] = requestId, ["endpoint"] = endpoint };
        if (ExtractTraceId(response!) is { } traceId) meta["traceId"] = traceId;

        if (!response!.IsSuccessStatusCode)
        {
          int status = (int)response.StatusCode;
          string errorBody = rejectedBody ?? "";
          if (rejectedBody is null)
          {
            try { errorBody = await response.Content.ReadAsStringAsync(attemptCts.Token); }
            catch (Exception)
            {
              if (cancel.IsCancellationRequested) throw;
            }
          }
          var detail = ExtractErrorDetail(status, errorBody);
          try { hooks?.OnProviderHttpError?.Invoke(status, detail); }
          catch (Exception) { options?.Logger?.Write(Severity.Warn, "DeepSeek provider HTTP error callback threw"); }
          yield return ErrorEvent(FormatHttpErrorMessage(status, detail, errorBody, cfg));
          yield break;
        }

        if (!useStream)
        {
          JsonObject? data = null;
          bool parseFailed = false;
          try
          {
            var text = await response.Content.ReadAsStringAsync(attemptCts.Token);
            data = JsonNode.Parse(text) as JsonObject;
            if (data is null) throw new JsonException("Response body was not a JSON object.");
          }
          catch (Exception) when (!cancel.IsCancellationRequested)
          {
            parseFailed = true;
          }
          if (parseFailed)
          {
            yield return ErrorEvent("AI service error. Please try again.");
            yield break;
          }

          foreach (var evt in ParseDeepseekNonStreaming(data!)) yield return evt;
          yield break;
        }

        var streamState = new DeepseekStreamState();
        string? expiredPhase = null;
        long windowStartedAt = requestSentAt;
        Timer? boundTimer = null;
        void ArmBound(int ms, string phase)
        {
          boundTimer?.Dispose();
          windowStartedAt = Environment.TickCount64;
          boundTimer = new Timer(_ =>
          {
            expiredPhase = phase;
            try { attemptCts.Cancel(); } catch (ObjectDisposedException) { }
          }, null, Math.Max(0, ms), Timeout.Infinite);
        }

        int remainingFirstToken = Math.Max(0, cfg.FirstTokenTimeoutMs - (int)(Environment.TickCount64 - requestSentAt));
        ArmBound(remainingFirstToken, "before_content");
        windowStartedAt = requestSentAt;

        bool retryStall = false;
        bool emitStallError = false;
        bool emitMidStreamError = false;
        try
        {
          await using var enumerator = ParseDeepseekStreaming(
            response,
            streamState,
            meta,
            endUserId,
            () => ArmBound(cfg.StreamSilenceTimeoutMs, "after_content"),
            attemptCts.Token).GetAsyncEnumerator(attemptCts.Token);

          while (true)
          {
            bool hasNext;
            try { hasNext = await enumerator.MoveNextAsync(); }
            catch (Exception) when (!cancel.IsCancellationRequested)
            {
              if (expiredPhase is not null)
              {
                long stallMs = Math.Max(0, Environment.TickCount64 - windowStartedAt);
                bool willRetry = expiredPhase == "before_content" && stalledAttempt < DeepseekMaxStallRetries;
                ReportDeepseekStall(model, expiredPhase, stallMs, stalledAttempt + 1, willRetry, streamState.StreamedChars, streamState.KeepAlives);
                if (willRetry) retryStall = true;
                else emitStallError = true;
              }
              else
              {
                emitMidStreamError = true;
              }
              break;
            }
            if (!hasNext) break;
            yield return enumerator.Current;
          }
        }
        finally
        {
          boundTimer?.Dispose();
        }

        if (retryStall) continue;
        if (emitStallError) yield return ErrorEvent(T("ai.error.apiError"));
        else if (emitMidStreamError) yield return ErrorEvent("AI service error. Please try again.");
        yield break;
      }
      finally
      {
        PauseCeiling();
        response?.Dispose();
      }
    }
  }

  private async Task<(HttpResponseMessage Response, long SentAt, string? RejectedBody)> SendDeepseekWithRetriesAsync(
    string endpoint,
    ResolvedProviderConfig cfg,
    string model,
    string requestId,
    string serializedBody,
    bool useStream,
    CancellationTokenSource attemptCts,
    Action restartCeiling,
    Action pauseCeiling,
    ChatCallHooks? hooks,
    CancellationToken callerCancel)
  {
    bool waitForCreditEnabled = cfg.WaitForCredit && callerCancel.CanBeCanceled;
    HttpResponseMessage? response = null;
    string? rejectedBody = null;
    long sentAt = 0;
    int creditWaits = 0;

    for (int attempt = 0, dispatches = 0; attempt <= DefaultMaxRetries; dispatches++)
    {
      if (dispatches > 0) restartCeiling();
      response?.Dispose();
      response = null;
      rejectedBody = null;

      using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
      {
        Content = new StringContent(serializedBody, Encoding.UTF8)
      };
      request.Content.Headers.ContentType = new("application/json");
      request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.ApiKey);
      request.Headers.TryAddWithoutValidation("X-Mol-Request-Id", requestId);

      sentAt = Environment.TickCount64;
      bool headerTimedOut = false;
      Timer? headerTimer = null;
      if (useStream)
      {
        headerTimer = new Timer(_ =>
        {
          headerTimedOut = true;
          try { attemptCts.Cancel(); } catch (ObjectDisposedException) { }
        }, null, cfg.FirstTokenTimeoutMs, Timeout.Infinite);
      }

      try
      {
        response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, attemptCts.Token);
      }
      catch (OperationCanceledException) when (headerTimedOut && !callerCancel.IsCancellationRequested)
      {
        throw new FirstTokenHeaderTimeoutException(cfg.FirstTokenTimeoutMs);
      }
      finally
      {
        headerTimer?.Dispose();
      }

      int status = (int)response.StatusCode;
      bool creditWait = status == 402 && waitForCreditEnabled;
      if (status is 429 or 503 || creditWait)
      {
        try
        {
          rejectedBody = await response.Content.ReadAsStringAsync(attemptCts.Token);
        }
        catch (Exception)
        {
          attemptCts.Token.ThrowIfCancellationRequested();
          rejectedBody = "";
        }

        var upstreamError = ParseUpstreamError(rejectedBody);
        bool willRetry = creditWait || attempt < DefaultMaxRetries;
        int step = creditWait ? creditWaits : attempt;
        bool hasRetryAfter = TryParseRetryAfterSeconds(response, out var retryAfterSeconds);
        int delayMs = 0;
        if (willRetry)
        {
          int expDelay = (int)Math.Min(1000L * (1L << Math.Min(step, 15)), 30_000L);
          int baseDelay = hasRetryAfter ? Math.Min(retryAfterSeconds * 1000, 60_000) : expDelay;
          int jitter = options?.Jitter?.Invoke() ?? Random.Shared.Next(500);
          delayMs = baseDelay + jitter;
        }

        var rlEvent = new AiRateLimitEvent(
          Name,
          model,
          status,
          step + 1,
          willRetry,
          delayMs,
          hasRetryAfter ? retryAfterSeconds : null,
          upstreamError);

        try { options?.OnRateLimit?.Invoke(rlEvent); }
        catch (Exception) { options?.Logger?.Write(Severity.Warn, "onRateLimit callback threw"); }

        if (willRetry)
        {
          response.Dispose();
          response = null;
          pauseCeiling();
          try { hooks?.OnProviderWait?.Invoke(rlEvent); }
          catch (Exception) { options?.Logger?.Write(Severity.Warn, "onProviderWait callback threw"); }

          if (creditWait) creditWaits++;
          else attempt++;

          attemptCts.Token.ThrowIfCancellationRequested();
          await (options?.Delay ?? Task.Delay)(delayMs, attemptCts.Token);
          attemptCts.Token.ThrowIfCancellationRequested();
          continue;
        }
      }
      break;
    }

    return (response!, sentAt, rejectedBody);
  }

  private void ReportDeepseekStall(
    string model,
    string phase,
    long stallMs,
    int attempt,
    bool willRetry,
    int streamedChars,
    int keepAlives)
  {
    try
    {
      options?.OnStreamStall?.Invoke(new AiStreamStallEvent(
        Name,
        model,
        phase,
        stallMs,
        attempt,
        willRetry,
        streamedChars,
        keepAlives));
    }
    catch (Exception)
    {
      options?.Logger?.Write(Severity.Warn, "onStreamStall callback threw");
    }
  }

  private static int AlibabaCacheWriteTokens(JsonObject? details)
  {
    if (TryGetInt(details?["cache_creation_input_tokens"], out var created)) return Math.Max(0, created);
    if (TryGetInt(details?["cache_write_tokens"], out var written)) return Math.Max(0, written);
    return 0;
  }

  private static bool ZhipuCarriesSearchResults(JsonObject payload) =>
    payload["web_search"] is JsonArray { Count: > 0 };

  private JsonObject BuildStandardUsage(
    int rawPromptTokens,
    int rawCompletionTokens,
    int? reasoningTokens,
    int cachedTokens,
    int cacheWriteTokens,
    int? xaiServerSideToolsUsed,
    bool meterServerTools,
    bool zhipuSearched)
  {
    var usage = new JsonObject
    {
      ["inputTokens"] = Math.Max(0, rawPromptTokens - cachedTokens - (Name == "alibaba" ? cacheWriteTokens : 0)),
      ["outputTokens"] = Name == "xai" ? rawCompletionTokens + (reasoningTokens ?? 0) : rawCompletionTokens
    };
    if (reasoningTokens is int r) usage["reasoningOutputTokens"] = r;
    if (Name == "xai" && reasoningTokens is > 0) usage["meteredOutputTokens"] = rawCompletionTokens;

    if (Name is "openai" or "xai")
      usage["cacheReadInputTokens"] = cachedTokens;
    else if (cachedTokens > 0)
      usage["cacheReadInputTokens"] = cachedTokens;

    if (Name == "alibaba" && cacheWriteTokens > 0)
      usage["cacheCreationInputTokens"] = cacheWriteTokens;

    if (Name == "xai" && meterServerTools && xaiServerSideToolsUsed is > 0)
      usage["webSearchRequests"] = xaiServerSideToolsUsed.Value;
    else if (Name == "zhipu" && zhipuSearched)
      usage["webSearchRequests"] = 1;

    return usage;
  }

  private IEnumerable<JsonObject> ParseChatNonStreaming(JsonObject data, bool meterServerTools)
  {
    if (data["choices"] is JsonArray { Count: > 0 } choices && choices[0]?["message"] is JsonObject message)
    {
      if (message["reasoning_content"] is JsonValue rv && rv.TryGetValue<string>(out var reasoning) && reasoning.Length > 0)
        yield return new JsonObject { ["type"] = "thinking", ["content"] = reasoning };
      if (message["content"] is JsonValue cv && cv.TryGetValue<string>(out var content) && content.Length > 0)
        yield return new JsonObject { ["type"] = "text", ["content"] = content };
      if (message["tool_calls"] is JsonArray toolCalls)
      {
        foreach (var tcNode in toolCalls)
        {
          if (tcNode is not JsonObject tc) continue;
          var fn = tc["function"] as JsonObject;
          var args = fn?["arguments"]?.GetValueKind() == JsonValueKind.String ? fn["arguments"]!.GetValue<string>() : null;
          yield return new JsonObject
          {
            ["type"] = "tool_use",
            ["id"] = tc["id"]?.ToString() ?? "",
            ["name"] = fn?["name"]?.ToString() ?? "",
            ["input"] = ParseToolInputSafe(args)
          };
        }
      }
    }

    var rawUsage = data["usage"] as JsonObject;
    int prompt = TryGetInt(rawUsage?["prompt_tokens"], out var p) ? p : 0;
    int completion = TryGetInt(rawUsage?["completion_tokens"], out var c) ? c : 0;
    int? reasoningTok = TryGetInt((rawUsage?["completion_tokens_details"] as JsonObject)?["reasoning_tokens"], out var rt) ? rt : null;
    var promptDetails = rawUsage?["prompt_tokens_details"] as JsonObject;
    int cached = TryGetInt(promptDetails?["cached_tokens"], out var cd) ? cd : 0;
    int written = Name == "alibaba" ? AlibabaCacheWriteTokens(promptDetails) : 0;
    int? xaiTools = TryGetInt(rawUsage?["num_server_side_tools_used"], out var xt) ? xt : null;

    yield return new JsonObject
    {
      ["type"] = "done",
      ["usage"] = BuildStandardUsage(prompt, completion, reasoningTok, cached, written, xaiTools, meterServerTools, Name == "zhipu" && ZhipuCarriesSearchResults(data))
    };
  }

  private sealed class PendingTool(string id, string name)
  {
    public string Id { get; set; } = id;
    public string Name { get; set; } = name;
    public StringBuilder Args { get; } = new();
    public bool Started { get; set; }
  }

  private sealed class StandardStreamState
  {
    public int InputTokens;
    public int OutputTokens;
    public int? ReasoningOutputTokens;
    public int CachedTokens;
    public int CacheWriteTokens;
    public int? XaiServerSideToolsUsed;
    public bool ZhipuSearched;
    public Dictionary<int, PendingTool> PendingTools { get; } = [];
  }

  private async IAsyncEnumerable<JsonObject> ParseChatStreaming(
    HttpResponseMessage response,
    JsonObject meta,
    string? endUserId,
    bool meterServerTools,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    if (IsNullBody(response))
    {
      if (Name == "openai")
        yield return ErrorEvent("No response body from OpenAI.", "ai.error.noResponseBody");
      else
        yield return ErrorEvent(T("ai.error.noResponseBody"), "ai.error.noResponseBody");
      yield break;
    }

    await using var bodyStream = await response.Content.ReadAsStreamAsync(cancel);
    var decoder = Encoding.UTF8.GetDecoder();
    var byteBuffer = new byte[8192];
    var charBuffer = new char[8192];
    var lineBuffer = "";
    var state = new StandardStreamState();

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
        foreach (var evt in ProcessStandardSseLine(lines[i], state, meta, endUserId))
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
        foreach (var evt in ProcessStandardSseLine(line, state, meta, endUserId))
        {
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
    }

    if (state.PendingTools.Count > 0)
    {
      foreach (var pending in state.PendingTools.Values)
      {
        yield return new JsonObject
        {
          ["type"] = "tool_use",
          ["id"] = pending.Id,
          ["name"] = pending.Name,
          ["input"] = ParseToolInputSafe(pending.Args.ToString())
        };
      }
      state.PendingTools.Clear();
    }

    yield return new JsonObject
    {
      ["type"] = "done",
      ["usage"] = BuildStandardUsage(
        state.InputTokens,
        state.OutputTokens,
        state.ReasoningOutputTokens,
        state.CachedTokens,
        state.CacheWriteTokens,
        state.XaiServerSideToolsUsed,
        meterServerTools,
        state.ZhipuSearched),
      ["provider"] = meta
    };
  }

  private IEnumerable<JsonObject> ProcessStandardSseLine(
    string line,
    StandardStreamState state,
    JsonObject meta,
    string? endUserId)
  {
    if (!line.StartsWith("data: ", StringComparison.Ordinal)) yield break;
    var json = line[6..].Trim();
    if (json == "[DONE]") yield break;

    JsonObject? frame;
    try { frame = JsonNode.Parse(json) as JsonObject; }
    catch (JsonException) { yield break; }
    if (frame is null) yield break;

    if (frame["id"]?.GetValueKind() == JsonValueKind.String) meta["responseId"] = frame["id"]!.GetValue<string>();
    if (frame["model"]?.GetValueKind() == JsonValueKind.String) meta["model"] = frame["model"]!.GetValue<string>();

    var echoedUser = frame["user"]?.GetValueKind() == JsonValueKind.String ? frame["user"]!.GetValue<string>() : null;
    var echoedRequest = frame["request_id"]?.GetValueKind() == JsonValueKind.String
      ? frame["request_id"]!.GetValue<string>()
      : frame["requestId"]?.GetValueKind() == JsonValueKind.String
        ? frame["requestId"]!.GetValue<string>()
        : null;
    bool wrongUser = echoedUser is not null && endUserId is not null && echoedUser != endUserId;
    bool wrongRequest = echoedRequest is not null && echoedRequest != meta["requestId"]?.GetValue<string>();
    if (wrongUser || wrongRequest)
    {
      yield return ErrorEvent(Name == "openai" ? "AI service error. Please try again." : T("ai.error.apiError"));
      yield break;
    }

    if (frame["error"] is JsonObject streamError)
    {
      var codeOrType = streamError["code"]?.ToString() ?? streamError["type"]?.ToString() ?? "";
      var message = streamError["message"]?.ToString() ?? "";
      yield return OpenAiResponses.StreamErrorEvent($"{codeOrType} {message}");
      yield break;
    }

    if (Name == "zhipu" && ZhipuCarriesSearchResults(frame))
      state.ZhipuSearched = true;

    if (frame["usage"] is JsonObject usage)
    {
      if (TryGetInt((usage["completion_tokens_details"] as JsonObject)?["reasoning_tokens"], out var rt))
        state.ReasoningOutputTokens = rt;
      if (Name == "openai")
      {
        if (TryGetInt(usage["prompt_tokens"], out var pt)) state.InputTokens = pt;
        if (TryGetInt(usage["completion_tokens"], out var ct)) state.OutputTokens = ct;
        if (TryGetInt((usage["prompt_tokens_details"] as JsonObject)?["cached_tokens"], out var cd))
          state.CachedTokens = cd;
      }
      else
      {
        if (TryGetInt(usage["prompt_tokens"], out var pt) && pt != 0) state.InputTokens = pt;
        if (TryGetInt(usage["completion_tokens"], out var ct) && ct != 0) state.OutputTokens = ct;
        var pDetails = usage["prompt_tokens_details"] as JsonObject;
        if (TryGetInt(pDetails?["cached_tokens"], out var cd) && cd != 0) state.CachedTokens = cd;
        if (Name == "alibaba")
        {
          int written = AlibabaCacheWriteTokens(pDetails);
          if (written > 0) state.CacheWriteTokens = written;
        }
        if (Name == "xai" && TryGetInt(usage["num_server_side_tools_used"], out var xt))
          state.XaiServerSideToolsUsed = xt;
      }
    }

    if (frame["choices"] is not JsonArray { Count: > 0 } choices) yield break;

    int choiceLimit = Name == "openai" ? choices.Count : 1;
    for (int ci = 0; ci < choiceLimit; ci++)
    {
      if (choices[ci] is not JsonObject choice) continue;
      var delta = choice["delta"] as JsonObject;
      if (delta is null) continue;

      if (delta["reasoning_content"] is JsonValue rv && rv.TryGetValue<string>(out var rText) && rText.Length > 0)
        yield return new JsonObject { ["type"] = "thinking", ["content"] = rText };
      if (delta["content"] is JsonValue cv && cv.TryGetValue<string>(out var cText) && cText.Length > 0)
        yield return new JsonObject { ["type"] = "text", ["content"] = cText };

      if (delta["tool_calls"] is JsonArray toolCalls)
      {
        foreach (var tcNode in toolCalls)
        {
          if (tcNode is not JsonObject tc) continue;
          int idx = TryGetInt(tc["index"], out var parsedIdx) ? parsedIdx : 0;
          var fn = tc["function"] as JsonObject;
          if (!state.PendingTools.TryGetValue(idx, out var pending))
          {
            pending = new PendingTool(tc["id"]?.ToString() ?? "", fn?["name"]?.ToString() ?? "");
            state.PendingTools[idx] = pending;
          }
          if (tc["id"] is JsonValue idVal && idVal.TryGetValue<string>(out var tcId) && tcId.Length > 0)
            pending.Id = tcId;
          if (fn?["name"] is JsonValue nameVal && nameVal.TryGetValue<string>(out var fnName) && fnName.Length > 0)
            pending.Name = fnName;
          if (!pending.Started && pending.Id.Length > 0 && pending.Name.Length > 0)
          {
            pending.Started = true;
            yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = pending.Id, ["name"] = pending.Name };
          }
          if (fn?["arguments"] is JsonValue argVal && argVal.TryGetValue<string>(out var chunk) && chunk.Length > 0)
          {
            pending.Args.Append(chunk);
            yield return new JsonObject
            {
              ["type"] = "tool_input_delta",
              ["id"] = pending.Id,
              ["chars"] = chunk.Length,
              ["text"] = chunk
            };
          }
        }
      }

      if (Name != "openai" && choice["finish_reason"]?.GetValueKind() == JsonValueKind.String)
      {
        var finishReason = choice["finish_reason"]!.GetValue<string>();
        if (finishReason is "tool_calls" or "stop")
        {
          foreach (var pending in state.PendingTools.Values)
          {
            yield return new JsonObject
            {
              ["type"] = "tool_use",
              ["id"] = pending.Id,
              ["name"] = pending.Name,
              ["input"] = ParseToolInputSafe(pending.Args.ToString())
            };
          }
          state.PendingTools.Clear();
        }
      }
    }
  }

  private sealed class DeepseekUsageSnapshot
  {
    public int? PromptTokens;
    public int? CompletionTokens;
    public int? ReasoningTokens;
    public int? PromptCacheHitTokens;
    public int? PromptCacheMissTokens;
    public int? NestedCachedTokens;
    public int? ServerToolSearch;
    public int? FlatToolSearch;

    public void Merge(JsonObject? raw)
    {
      if (raw is null) return;
      if (TryGetInt(raw["prompt_tokens"], out var pt)) PromptTokens = pt;
      if (TryGetInt(raw["completion_tokens"], out var ct)) CompletionTokens = ct;
      if (TryGetInt(raw["prompt_cache_hit_tokens"], out var hit)) PromptCacheHitTokens = hit;
      if (TryGetInt(raw["prompt_cache_miss_tokens"], out var miss)) PromptCacheMissTokens = miss;
      if (raw["completion_tokens_details"] is JsonObject ctd)
      {
        if (ctd.ContainsKey("reasoning_tokens"))
          ReasoningTokens = TryGetInt(ctd["reasoning_tokens"], out var rt) ? rt : null;
      }
      if (raw["prompt_tokens_details"] is JsonObject ptd && TryGetInt(ptd["cached_tokens"], out var nc))
        NestedCachedTokens = nc;
      if (raw.ContainsKey("server_tool_use"))
      {
        var stu = raw["server_tool_use"] as JsonObject;
        ServerToolSearch = TryGetInt(stu?["tool_search"], out var sts) ? sts : null;
      }
      if (raw.ContainsKey("tool_search"))
        FlatToolSearch = TryGetInt(raw["tool_search"], out var fts) ? fts : null;
    }

    public JsonObject ToTokenUsage()
    {
      int cached = PromptCacheHitTokens ?? NestedCachedTokens ?? 0;
      int input = PromptCacheMissTokens ?? Math.Max(0, (PromptTokens ?? 0) - cached);
      int output = CompletionTokens ?? 0;
      int? searches = ServerToolSearch ?? FlatToolSearch;
      var result = new JsonObject
      {
        ["inputTokens"] = input,
        ["outputTokens"] = output
      };
      if (ReasoningTokens is int r) result["reasoningOutputTokens"] = r;
      result["cacheReadInputTokens"] = cached;
      if (searches is > 0) result["webSearchRequests"] = searches.Value;
      return result;
    }
  }

  private sealed class DeepseekStreamState
  {
    public string? FinishReason;
    public DeepseekUsageSnapshot Usage { get; } = new();
    public int KeepAlives;
    public int StreamedChars;
    public bool ContentSeen;
    public Dictionary<int, PendingTool> PendingTools { get; } = [];
  }

  private static bool IsContentEvent(JsonObject evt) =>
    evt["type"]?.ToString() is "text" or "thinking" or "tool_use" or "tool_use_start" or "tool_input_delta";

  private IEnumerable<JsonObject> ParseDeepseekNonStreaming(JsonObject data)
  {
    var choice = data["choices"] is JsonArray { Count: > 0 } arr ? arr[0] as JsonObject : null;
    var message = choice?["message"] as JsonObject;
    if (message is null)
    {
      yield return ErrorEvent(T("ai.error.apiError"));
      yield break;
    }

    if (message["reasoning_content"] is JsonValue rv && rv.TryGetValue<string>(out var rText) && rText.Length > 0)
      yield return new JsonObject { ["type"] = "thinking", ["content"] = rText };
    if (message["content"] is JsonValue cv && cv.TryGetValue<string>(out var cText) && cText.Length > 0)
      yield return new JsonObject { ["type"] = "text", ["content"] = cText };

    var finishReason = choice?["finish_reason"]?.GetValueKind() == JsonValueKind.String
      ? choice["finish_reason"]!.GetValue<string>()
      : null;
    if (finishReason is not ("stop" or "tool_calls"))
    {
      string msg = finishReason == "length"
        ? T("ai.error.responseTokenLimit", "AI response reached the output token limit before completion.")
        : T("ai.error.responseIncomplete", "AI response ended before completion. Please try again.");
      yield return ErrorEvent(msg);
      yield break;
    }

    var toolCalls = message["tool_calls"] as JsonArray;
    if (finishReason == "tool_calls" && (toolCalls is null || toolCalls.Count == 0))
    {
      yield return ErrorEvent(T("ai.error.apiError"));
      yield break;
    }

    if (toolCalls is not null)
    {
      var completed = new List<JsonObject>();
      foreach (var tcNode in toolCalls)
      {
        if (tcNode is not JsonObject tc)
        {
          yield return ErrorEvent(T("ai.error.apiError"));
          yield break;
        }
        var id = tc["id"]?.GetValueKind() == JsonValueKind.String ? tc["id"]!.GetValue<string>() : null;
        var fn = tc["function"] as JsonObject;
        var fnName = fn?["name"]?.GetValueKind() == JsonValueKind.String ? fn["name"]!.GetValue<string>() : null;
        var args = fn?["arguments"]?.GetValueKind() == JsonValueKind.String ? fn["arguments"]!.GetValue<string>() : null;
        if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(fnName) || !TryParseStrictToolObject(args, out var inputObj))
        {
          yield return ErrorEvent(T("ai.error.apiError"));
          yield break;
        }
        completed.Add(new JsonObject
        {
          ["type"] = "tool_use",
          ["id"] = id,
          ["name"] = fnName,
          ["input"] = inputObj
        });
      }
      foreach (var evt in completed) yield return evt;
    }

    var usage = new DeepseekUsageSnapshot();
    usage.Merge(data["usage"] as JsonObject);
    yield return new JsonObject { ["type"] = "done", ["usage"] = usage.ToTokenUsage() };
  }

  private async IAsyncEnumerable<JsonObject> ParseDeepseekStreaming(
    HttpResponseMessage response,
    DeepseekStreamState state,
    JsonObject meta,
    string? endUserId,
    Action armSilenceBound,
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
        foreach (var evt in ProcessDeepseekSseLine(lines[i], state, meta, endUserId))
        {
          yielded = true;
          if (IsContentEvent(evt) && !state.ContentSeen)
          {
            state.ContentSeen = true;
            armSilenceBound();
          }
          if (evt["type"]?.ToString() is "text" or "thinking" && evt["content"] is JsonValue cv && cv.TryGetValue<string>(out var contentStr))
            state.StreamedChars += contentStr.Length;
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }

      if (!yielded)
      {
        state.KeepAlives++;
        yield return new JsonObject { ["type"] = "keep_alive" };
      }
      if (state.ContentSeen) armSilenceBound();
    }

    int trailing = decoder.GetChars(byteBuffer, 0, 0, charBuffer, 0, flush: true);
    if (trailing > 0) lineBuffer += new string(charBuffer, 0, trailing);

    if (!string.IsNullOrWhiteSpace(lineBuffer))
    {
      foreach (var line in lineBuffer.Split('\n'))
      {
        foreach (var evt in ProcessDeepseekSseLine(line, state, meta, endUserId))
        {
          yield return evt;
          if (evt["type"]?.ToString() == "error") yield break;
        }
      }
    }

    if (state.FinishReason is null || state.PendingTools.Count > 0)
    {
      yield return ErrorEvent(T("ai.error.responseIncomplete", "AI response ended before completion. Please try again."));
      yield break;
    }

    yield return new JsonObject
    {
      ["type"] = "done",
      ["usage"] = state.Usage.ToTokenUsage(),
      ["provider"] = meta
    };
  }

  private IEnumerable<JsonObject> ProcessDeepseekSseLine(
    string line,
    DeepseekStreamState state,
    JsonObject meta,
    string? endUserId)
  {
    if (!line.StartsWith("data: ", StringComparison.Ordinal)) yield break;
    var json = line[6..].Trim();
    if (json == "[DONE]") yield break;

    JsonObject? frame;
    try { frame = JsonNode.Parse(json) as JsonObject; }
    catch (JsonException) { yield break; }
    if (frame is null) yield break;

    if (frame["id"]?.GetValueKind() == JsonValueKind.String) meta["responseId"] = frame["id"]!.GetValue<string>();
    if (frame["model"]?.GetValueKind() == JsonValueKind.String) meta["model"] = frame["model"]!.GetValue<string>();

    var echoedUser = frame["user"]?.GetValueKind() == JsonValueKind.String ? frame["user"]!.GetValue<string>() : null;
    var echoedRequest = frame["request_id"]?.GetValueKind() == JsonValueKind.String
      ? frame["request_id"]!.GetValue<string>()
      : frame["requestId"]?.GetValueKind() == JsonValueKind.String
        ? frame["requestId"]!.GetValue<string>()
        : null;
    bool wrongUser = echoedUser is not null && endUserId is not null && echoedUser != endUserId;
    bool wrongRequest = echoedRequest is not null && echoedRequest != meta["requestId"]?.GetValue<string>();
    if (wrongUser || wrongRequest)
    {
      yield return ErrorEvent(T("ai.error.apiError"));
      yield break;
    }

    if (frame["error"] is JsonObject streamError)
    {
      var codeOrType = streamError["code"]?.ToString() ?? streamError["type"]?.ToString() ?? "";
      var message = streamError["message"]?.ToString() ?? "";
      var detail = $"{codeOrType} {message}";
      string clientMessage = DeepseekStreamRatePattern.IsMatch(detail)
        ? "AI rate limit exceeded. Please try again shortly."
        : DeepseekStreamAuthPattern.IsMatch(detail)
          ? "AI service authentication/configuration error — the API key was rejected."
          : DeepseekStreamContextPattern.IsMatch(detail)
            ? "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
            : DeepseekStreamBalancePattern.IsMatch(detail)
              ? "AI service is unavailable — provider credit balance too low."
              : DeepseekStreamOverloadPattern.IsMatch(detail)
                ? "AI service is temporarily overloaded. Please try again in a moment."
                : "AI service error. Please try again.";
      yield return ErrorEvent(clientMessage);
      yield break;
    }

    if (frame["usage"] is JsonObject usage) state.Usage.Merge(usage);

    if (frame["choices"] is not JsonArray { Count: > 0 } choices || choices[0] is not JsonObject choice)
      yield break;

    var delta = choice["delta"] as JsonObject;
    if (delta is not null)
    {
      if (delta["reasoning_content"] is JsonValue rv && rv.TryGetValue<string>(out var rText) && rText.Length > 0)
        yield return new JsonObject { ["type"] = "thinking", ["content"] = rText };
      if (delta["content"] is JsonValue cv && cv.TryGetValue<string>(out var cText) && cText.Length > 0)
        yield return new JsonObject { ["type"] = "text", ["content"] = cText };

      if (delta["tool_calls"] is JsonArray toolCalls)
      {
        foreach (var tcNode in toolCalls)
        {
          if (tcNode is not JsonObject tc) continue;
          int idx = TryGetInt(tc["index"], out var parsedIdx) ? parsedIdx : 0;
          var fn = tc["function"] as JsonObject;
          if (!state.PendingTools.TryGetValue(idx, out var pending))
          {
            pending = new PendingTool(tc["id"]?.ToString() ?? "", fn?["name"]?.ToString() ?? "");
            state.PendingTools[idx] = pending;
          }
          if (tc["id"] is JsonValue idVal && idVal.TryGetValue<string>(out var tcId) && tcId.Length > 0)
            pending.Id = tcId;
          if (fn?["name"] is JsonValue nameVal && nameVal.TryGetValue<string>(out var fnName) && fnName.Length > 0)
            pending.Name = fnName;
          if (!pending.Started && pending.Id.Length > 0 && pending.Name.Length > 0)
          {
            pending.Started = true;
            yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = pending.Id, ["name"] = pending.Name };
          }
          if (fn?["arguments"] is JsonValue argVal && argVal.TryGetValue<string>(out var chunk) && chunk.Length > 0)
          {
            pending.Args.Append(chunk);
            yield return new JsonObject
            {
              ["type"] = "tool_input_delta",
              ["id"] = pending.Id,
              ["chars"] = chunk.Length,
              ["text"] = chunk
            };
          }
        }
      }
    }

    if (choice.TryGetPropertyValue("finish_reason", out var frNode) && frNode is not null)
    {
      var finishReason = frNode.GetValueKind() == JsonValueKind.String ? frNode.GetValue<string>() : "";
      if (finishReason is not ("tool_calls" or "stop"))
      {
        string msg = finishReason == "length"
          ? T("ai.error.responseTokenLimit", "AI response reached the output token limit before completion.")
          : T("ai.error.responseIncomplete", "AI response ended before completion. Please try again.");
        yield return ErrorEvent(msg);
        yield break;
      }

      if (finishReason == "tool_calls" && state.PendingTools.Count == 0)
      {
        yield return ErrorEvent(T("ai.error.apiError"));
        yield break;
      }

      var completed = new List<JsonObject>();
      foreach (var pending in state.PendingTools.Values)
      {
        if (string.IsNullOrEmpty(pending.Id)
          || string.IsNullOrEmpty(pending.Name)
          || !TryParseStrictToolObject(pending.Args.ToString(), out var inputObj))
        {
          yield return ErrorEvent(T("ai.error.apiError"));
          yield break;
        }
        completed.Add(new JsonObject
        {
          ["type"] = "tool_use",
          ["id"] = pending.Id,
          ["name"] = pending.Name,
          ["input"] = inputObj
        });
      }
      state.PendingTools.Clear();
      state.FinishReason = finishReason;
      foreach (var evt in completed) yield return evt;
    }
  }
}
