using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Api;

/// <summary>Chat Completions transport. Responses API and provider-specific server tools are separate protocols.</summary>
public sealed class ChatCompletions(HttpClient client, IConfiguration config, string name) : IChatProvider
{
  public string Name { get; } = name;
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

  private JsonObject Body(JsonObject options, bool stream)
  {
    var body = options["extraBody"]?.DeepClone().AsObject() ?? new JsonObject();
    body["model"] = options["model"]?.GetValue<string>() ?? Defaults[Name].Model;
    body[Name == "deepseek" ? "max_tokens" : "max_completion_tokens"] = options["maxTokens"]?.GetValue<int>() ?? 4096;
    var messages = options["messages"]!.DeepClone().AsArray();
    if (options["system"] is JsonValue prompt) messages.Insert(0, new JsonObject { ["role"] = "system", ["content"] = prompt.DeepClone() });
    body["messages"] = messages;
    if (stream || Name != "openai") body["stream"] = stream;
    if (stream) body["stream_options"] = new JsonObject { ["include_usage"] = true };
    if (options["temperature"] is JsonValue temperature) body["temperature"] = temperature.DeepClone();
    if (options["tools"] is JsonArray tools && tools.Count > 0)
    {
      var functions = new JsonArray();
      foreach (var tool in tools) functions.Add(new JsonObject { ["type"] = "function", ["function"] = tool!.DeepClone() });
      body["tools"] = functions;
      if (options["toolChoice"]?.ToString() is "none" or "required") body["tool_choice"] = options["toolChoice"]!.DeepClone();
    }
    if (Name == "deepseek") body["thinking"] = new JsonObject { ["type"] = "disabled" };
    if (Name == "minimax")
    {
      body["thinking"] = new JsonObject { ["type"] = "adaptive" };
      body["reasoning_split"] = true;
    }
    return body;
  }

  private sealed record Call(string Id, string Function)
  {
    public StringBuilder Arguments { get; } = new();
    public JsonObject Complete() => new() { ["type"] = "tool_use", ["id"] = Id, ["name"] = Function, ["input"] = JsonNode.Parse(Arguments.Length == 0 ? "{}" : Arguments.ToString()) };
  }

  private static async IAsyncEnumerable<JsonNode> Frames(HttpContent content, bool stream, [EnumeratorCancellation] CancellationToken cancel)
  {
    using var reader = new StreamReader(await content.ReadAsStreamAsync(cancel));
    if (!stream)
    {
      yield return JsonNode.Parse(await reader.ReadToEndAsync(cancel))!;
      yield break;
    }
    while (await reader.ReadLineAsync(cancel) is string line)
    {
      if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
      var data = line[5..].Trim();
      if (data == "[DONE]") yield break;
      if (data.Length > 0) yield return JsonNode.Parse(data)!;
    }
  }

  public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    var prefix = Name.ToUpperInvariant();
    var endpoint = (config[prefix + "_BASE_URL"] ?? Defaults[Name].Url).TrimEnd('/') + (Name == "zhipu" ? "/v4" : "/v1") + "/chat/completions";
    var stream = options["stream"]?.GetValue<bool>() ?? true;
    var requestId = options["requestId"]?.ToString() ?? Guid.NewGuid().ToString();
    using var request = new HttpRequestMessage(HttpMethod.Post, endpoint) { Content = JsonContent.Create(Body(options, stream)) };
    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", config[prefix + "_API_KEY"] ?? throw new InvalidOperationException($"Missing {prefix}_API_KEY"));
    request.Headers.Add("X-Mol-Request-Id", requestId);
    using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel);
    if (!response.IsSuccessStatusCode)
    {
      yield return new JsonObject { ["type"] = "error", ["errorKey"] = "ai.error.apiError", ["message"] = "AI service error. Please try again." };
      yield break;
    }
    var calls = new SortedDictionary<int, Call>();
    var done = new JsonObject { ["type"] = "done" };
    await foreach (var frame in Frames(response.Content, stream, cancel))
    {
      if (frame["usage"] is JsonObject usage)
      {
        var metrics = new JsonObject { ["inputTokens"] = usage["prompt_tokens"]?.DeepClone(), ["outputTokens"] = usage["completion_tokens"]?.DeepClone() };
        var cached = usage["prompt_tokens_details"]?["cached_tokens"] ?? usage["prompt_cache_hit_tokens"];
        if (cached != null || Name is "deepseek" or "xai" or "openai") metrics["cacheReadInputTokens"] = cached?.GetValue<int>() ?? 0;
        done["usage"] = metrics;
      }
      if (frame["choices"] is not JsonArray { Count: > 0 } choices) continue;
      var message = choices[0]?[stream ? "delta" : "message"];
      if (message?["content"]?.ToString() is { Length: > 0 } value) yield return new JsonObject { ["type"] = "text", ["content"] = value };
      if (message?["tool_calls"] is not JsonArray tools) continue;
      foreach (var tool in tools)
      {
        int index = tool!["index"]?.GetValue<int>() ?? calls.Count;
        var function = tool["function"]!;
        if (!calls.TryGetValue(index, out var call))
        {
          calls[index] = call = new Call(tool["id"]!.ToString(), function["name"]!.ToString());
          if (stream) yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = call.Id, ["name"] = call.Function };
        }
        if (function["arguments"]?.ToString() is { Length: > 0 } text)
        {
          call.Arguments.Append(text);
          if (stream) yield return new JsonObject { ["type"] = "tool_input_delta", ["id"] = call.Id, ["chars"] = text.Length, ["text"] = text };
        }
      }
    }
    foreach (var call in calls.Values) yield return call.Complete();
    if (stream)
    {
      var info = new JsonObject { ["requestId"] = requestId, ["endpoint"] = endpoint };
      if (response.Headers.TryGetValues("x-request-id", out var ids)) info["traceId"] = ids.First();
      done["provider"] = info;
    }
    yield return done;
  }
}
