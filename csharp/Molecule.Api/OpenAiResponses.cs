using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Api;

internal static class OpenAiResponses
{
  private static readonly JsonSerializerOptions WireJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  private static readonly Regex OverloadPattern = new("overload|capacity|503|529", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly Regex RateLimitPattern = new("rate.?limit|429|quota", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

  internal static JsonObject StreamErrorEvent(string detail)
  {
    string message = OverloadPattern.IsMatch(detail)
      ? "AI service is temporarily overloaded. Please try again in a moment."
      : RateLimitPattern.IsMatch(detail)
        ? "AI rate limit exceeded. Please try again shortly."
        : "AI service error. Please try again.";
    return new JsonObject { ["type"] = "error", ["message"] = message, ["errorKey"] = "ai.error.apiError" };
  }

  private static string ReplayPrefix(string provider) => $"{provider}-responses-items:v1:";

  private static string DisplayName(string provider) => provider switch
  {
    "openai" => "OpenAI",
    "alibaba" => "Alibaba",
    "minimax" => "MiniMax",
    "moonshot" => "Moonshot",
    "xai" => "xAI",
    _ => provider
  };

  private static bool UsesReplay(string provider) => provider != "minimax";

  private sealed class ReplayItems(string provider, string model)
  {
    private readonly List<JsonObject> items = [];

    public void Add(JsonObject item)
    {
      if (!UsesReplay(provider)) return;
      var type = item["type"]?.ToString();
      if (type is "reasoning" or "web_search_call") items.Add(item.DeepClone().AsObject());
    }

    public string? Take()
    {
      if (!UsesReplay(provider) || items.Count == 0) return null;
      var arr = new JsonArray();
      foreach (var item in items) arr.Add(item);
      var payload = new JsonObject { ["model"] = model, ["items"] = arr };
      var signature = ReplayPrefix(provider) + payload.ToJsonString(WireJson);
      items.Clear();
      return signature;
    }
  }

  private static IEnumerable<JsonObject> DecodeReplayedItems(string provider, string? signature, string model)
  {
    if (!UsesReplay(provider) || string.IsNullOrEmpty(signature)) yield break;
    var prefix = ReplayPrefix(provider);
    if (!signature.StartsWith(prefix, StringComparison.Ordinal)) yield break;
    JsonObject? payload;
    try { payload = JsonNode.Parse(signature[prefix.Length..]) as JsonObject; }
    catch (JsonException) { yield break; }
    if (payload?["items"] is not JsonArray items) yield break;
    var sameModel = payload["model"]?.GetValueKind() == JsonValueKind.String
      && payload["model"]!.GetValue<string>() == model;
    foreach (var node in items)
    {
      if (node is not JsonObject item) continue;
      if (!sameModel && item["type"]?.ToString() == "reasoning") continue;
      yield return item.DeepClone().AsObject();
    }
  }

  internal static JsonObject BuildBody(
    string provider,
    JsonObject requestOptions,
    string model,
    int maxTokens,
    bool useStream,
    string requestId)
  {
    var body = requestOptions["extraBody"]?.DeepClone().AsObject() ?? new JsonObject();

    if (requestOptions["endUserId"] is JsonValue eu && eu.TryGetValue<string>(out var endUserId) && !string.IsNullOrEmpty(endUserId))
    {
      body[provider is "openai" or "moonshot" ? "safety_identifier" : "user"] = endUserId;
    }

    var system = requestOptions["system"]?.GetValueKind() == JsonValueKind.String
      ? requestOptions["system"]!.GetValue<string>()
      : null;

    body["model"] = model;
    body["input"] = FormatInput(provider, requestOptions["messages"]!.AsArray(), model, provider == "openai" ? system : null);
    body["max_output_tokens"] = maxTokens;
    body["store"] = false;

    if (provider == "openai")
      body["include"] = new JsonArray("reasoning.encrypted_content");

    if (provider == "minimax")
    {
      var meta = (requestOptions["extraBody"] as JsonObject)?["metadata"] is JsonObject extraMeta
        ? extraMeta.DeepClone().AsObject()
        : new JsonObject();
      meta["mol_request_id"] = requestId;
      body["metadata"] = meta;
    }

    if (provider != "openai" && !string.IsNullOrEmpty(system))
      body["instructions"] = system;

    if (provider is "openai" or "alibaba" or "xai" && requestOptions["temperature"] is JsonNode temp)
      body["temperature"] = temp.DeepClone();

    var effort = (requestOptions["thinking"] as JsonObject)?["effort"]?.GetValueKind() == JsonValueKind.String
      ? (requestOptions["thinking"] as JsonObject)!["effort"]!.GetValue<string>()
      : null;
    if (provider == "moonshot")
    {
      // Only a level the CATALOG model documents is sent (see ChatCompletions.MoonshotEffortLevels).
      var catalogModel = requestOptions["model"]?.GetValue<string>() ?? model;
      if (!string.IsNullOrEmpty(effort) && ChatCompletions.MoonshotEffortLevels(catalogModel).Contains(effort))
        body["reasoning"] = new JsonObject { ["effort"] = effort };
    }
    else if (!string.IsNullOrEmpty(effort))
    {
      body["reasoning"] = new JsonObject { ["effort"] = effort };
    }

    var tools = FormatTools(requestOptions["tools"] as JsonArray, requestOptions["serverTools"] as JsonArray);
    if (tools.Count > 0)
    {
      body["tools"] = tools;
      if (provider != "moonshot")
      {
        if (requestOptions["toolChoice"] is JsonValue tcVal && tcVal.TryGetValue<string>(out var tcStr) && tcStr == "required")
          body["tool_choice"] = "required";
        else if (requestOptions["toolChoice"] is JsonObject tcObj && tcObj["type"]?.ToString() == "tool")
          body["tool_choice"] = new JsonObject { ["type"] = "function", ["name"] = tcObj["name"]?.DeepClone() };
      }
    }

    if (useStream) body["stream"] = true;
    return body;
  }

  private static JsonArray FormatInput(string provider, JsonArray messages, string model, string? developerSystem)
  {
    var output = new JsonArray();
    if (!string.IsNullOrEmpty(developerSystem))
      output.Add(new JsonObject { ["role"] = "developer", ["content"] = developerSystem });

    foreach (var msgNode in messages)
    {
      var msg = msgNode!.AsObject();
      var role = msg["role"]!.GetValue<string>();
      if (msg["content"] is JsonValue scalar && scalar.TryGetValue<string>(out var text))
      {
        output.Add(new JsonObject { ["role"] = role, ["content"] = text });
        continue;
      }

      var blocks = msg["content"]!.AsArray();
      var parts = new JsonArray();
      void Flush()
      {
        if (parts.Count == 0) return;
        output.Add(new JsonObject { ["role"] = role, ["content"] = parts });
        parts = new JsonArray();
      }

      foreach (var blockNode in blocks)
      {
        var block = blockNode!.AsObject();
        var type = block["type"]?.GetValue<string>();
        if (type == "tool_use")
        {
          Flush();
          var signature = block["signature"]?.GetValueKind() == JsonValueKind.String
            ? block["signature"]!.GetValue<string>()
            : null;
          foreach (var replayed in DecodeReplayedItems(provider, signature, model))
            output.Add(replayed);
          var inputJson = (block["input"] ?? new JsonObject()).ToJsonString(WireJson);
          output.Add(new JsonObject
          {
            ["type"] = "function_call",
            ["call_id"] = block["id"]?.DeepClone(),
            ["name"] = block["name"]?.DeepClone(),
            ["arguments"] = inputJson
          });
        }
        else if (type == "tool_result")
        {
          Flush();
          string resultText = block["content"] is JsonValue cv && cv.TryGetValue<string>(out var s)
            ? s
            : (block["content"]?.ToJsonString(WireJson) ?? "null");
          output.Add(new JsonObject
          {
            ["type"] = "function_call_output",
            ["call_id"] = block["tool_use_id"]?.DeepClone(),
            ["output"] = resultText
          });
        }
        else
        {
          parts.Add(FormatPart(block, role));
        }
      }
      Flush();
    }
    return output;
  }

  private static JsonObject FormatPart(JsonObject block, string role)
  {
    var textType = role == "assistant" ? "output_text" : "input_text";
    var type = block["type"]?.GetValue<string>() ?? "";
    return type switch
    {
      "text" => new JsonObject { ["type"] = textType, ["text"] = block["text"]?.DeepClone() },
      "image" => new JsonObject
      {
        ["type"] = "input_image",
        ["image_url"] = $"data:{block["mediaType"]?.ToString() ?? ""};base64,{block["data"]?.ToString() ?? ""}"
      },
      "document" or "audio" or "video" => new JsonObject
      {
        ["type"] = textType,
        ["text"] = $"[{char.ToUpperInvariant(type[0])}{type[1..]} attachment ({block["mediaType"]?.ToString() ?? ""}) — not supported by this provider]"
      },
      _ => new JsonObject { ["type"] = textType, ["text"] = "" }
    };
  }

  private static JsonArray FormatTools(JsonArray? tools, JsonArray? serverTools)
  {
    var result = new JsonArray();
    if (tools is not null)
    {
      foreach (var tool in tools)
      {
        result.Add(new JsonObject
        {
          ["type"] = "function",
          ["name"] = tool!["name"]?.DeepClone(),
          ["description"] = tool["description"]?.DeepClone(),
          ["parameters"] = tool["parameters"]?.DeepClone(),
          ["strict"] = false
        });
      }
    }
    if (serverTools is not null)
    {
      foreach (var st in serverTools)
      {
        if (st is not JsonObject obj) continue;
        var clone = new JsonObject();
        foreach (var (key, value) in obj)
        {
          if (key == "name") continue;
          clone[key] = value?.DeepClone();
        }
        result.Add(clone);
      }
    }
    return result;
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

  private static JsonNode ParseArgs(string? args)
  {
    if (string.IsNullOrEmpty(args)) return new JsonObject();
    try { return JsonNode.Parse(args) ?? new JsonObject(); }
    catch (JsonException) { return new JsonObject(); }
  }

  internal static JsonObject BuildUsage(
    string provider,
    JsonObject? usage,
    JsonObject? toolUsage,
    int countedSearches,
    bool reportSearch)
  {
    var inDetails = usage?["input_tokens_details"] as JsonObject;
    var outDetails = usage?["output_tokens_details"] as JsonObject;
    int cached = TryGetInt(inDetails?["cached_tokens"], out var c) ? c : 0;
    int written = provider is "openai" or "alibaba" or "moonshot" && TryGetInt(inDetails?["cache_write_tokens"], out var w) ? w : 0;
    int rawInput = TryGetInt(usage?["input_tokens"], out var inp) ? inp : 0;
    int rawOutput = TryGetInt(usage?["output_tokens"], out var outp) ? outp : 0;

    var result = new JsonObject
    {
      ["inputTokens"] = Math.Max(0, rawInput - cached - written),
      ["outputTokens"] = rawOutput
    };
    if (TryGetInt(outDetails?["reasoning_tokens"], out var reasoning))
      result["reasoningOutputTokens"] = reasoning;
    result["cacheReadInputTokens"] = cached;
    if (written > 0) result["cacheCreationInputTokens"] = written;

    int searches = 0;
    if (provider == "xai")
    {
      if (TryGetInt((usage?["server_side_tool_usage_details"] as JsonObject)?["web_search_calls"], out var xaiCalls) && xaiCalls > 0)
        searches = xaiCalls;
    }
    else if (provider == "alibaba")
    {
      if (reportSearch)
      {
        int? vendor = TryGetInt((toolUsage?["web_search"] as JsonObject)?["num_requests"], out var nr)
          ? nr
          : TryGetInt(((usage?["x_tools"] as JsonObject)?["web_search"] as JsonObject)?["count"], out var cnt)
            ? cnt
            : null;
        searches = vendor ?? countedSearches;
      }
    }
    else if (provider == "moonshot")
    {
      if (reportSearch) searches = countedSearches;
    }
    else
    {
      searches = countedSearches;
    }

    if (searches > 0) result["webSearchRequests"] = searches;
    return result;
  }

  internal static IEnumerable<JsonObject> ParseNonStreaming(
    string provider,
    JsonObject data,
    string model,
    bool reportSearch)
  {
    var output = data["output"] as JsonArray;
    var replay = new ReplayItems(provider, model);
    int webSearchCalls = 0;

    if (output is not null)
    {
      foreach (var itemNode in output)
      {
        if (itemNode is not JsonObject item) continue;
        var type = item["type"]?.GetValue<string>();
        if (type == "web_search_call" && (provider != "moonshot" || reportSearch))
          webSearchCalls++;
        replay.Add(item);

        if (type == "message")
        {
          if (item["content"] is JsonArray content)
          {
            foreach (var partNode in content)
            {
              if (partNode is JsonObject part
                && part["type"]?.GetValue<string>() == "output_text"
                && part["text"] is JsonValue tv
                && tv.TryGetValue<string>(out var text)
                && text.Length > 0)
              {
                yield return new JsonObject { ["type"] = "text", ["content"] = text };
              }
            }
          }
        }
        else if (type == "function_call")
        {
          var args = item["arguments"]?.GetValueKind() == JsonValueKind.String
            ? item["arguments"]!.GetValue<string>()
            : null;
          var toolUse = new JsonObject
          {
            ["type"] = "tool_use",
            ["id"] = item["call_id"]?.ToString() ?? "",
            ["name"] = item["name"]?.ToString() ?? "",
            ["input"] = ParseArgs(args)
          };
          if (replay.Take() is { } sig) toolUse["signature"] = sig;
          yield return toolUse;
        }
        else if (type == "reasoning")
        {
          if (provider == "alibaba" && item["summary"] is JsonArray summaryParts)
          {
            foreach (var partNode in summaryParts)
            {
              if (partNode is JsonObject part
                && part["type"]?.GetValue<string>() == "summary_text"
                && part["text"] is JsonValue tv
                && tv.TryGetValue<string>(out var text)
                && text.Length > 0)
              {
                yield return new JsonObject { ["type"] = "thinking", ["content"] = text };
              }
            }
          }
          else if (provider == "minimax" && item["content"] is JsonArray contentParts)
          {
            foreach (var partNode in contentParts)
            {
              if (partNode is JsonObject part
                && part["type"]?.GetValue<string>() == "reasoning_text"
                && part["text"] is JsonValue tv
                && tv.TryGetValue<string>(out var text)
                && text.Length > 0)
              {
                yield return new JsonObject { ["type"] = "thinking", ["content"] = text };
              }
            }
          }
          else if (provider == "xai" && item["summary"] is JsonArray xaiSummary)
          {
            var sb = new StringBuilder();
            foreach (var partNode in xaiSummary)
            {
              if (partNode is JsonObject part && part["text"] is JsonValue tv && tv.TryGetValue<string>(out var text))
                sb.Append(text);
            }
            var trimmed = sb.ToString().Trim();
            if (trimmed.Length > 0)
              yield return new JsonObject { ["type"] = "thinking", ["content"] = trimmed };
          }
        }
      }
    }

    yield return new JsonObject
    {
      ["type"] = "done",
      ["usage"] = BuildUsage(provider, data["usage"] as JsonObject, data["tool_usage"] as JsonObject, webSearchCalls, reportSearch)
    };
  }

  private static bool IsNullBody(HttpResponseMessage response) =>
    response.Content is null || response.Content.GetType().Name == "EmptyContent";

  internal static async IAsyncEnumerable<JsonObject> ParseStream(
    string provider,
    HttpResponseMessage response,
    string model,
    JsonObject? meta,
    string? endUserId,
    bool reportSearch,
    [EnumeratorCancellation] CancellationToken cancel)
  {
    if (IsNullBody(response))
    {
      yield return new JsonObject
      {
        ["type"] = "error",
        ["message"] = $"No response body from {DisplayName(provider)}.",
        ["errorKey"] = "ai.error.noResponseBody"
      };
      yield break;
    }

    await using var bodyStream = await response.Content.ReadAsStreamAsync(cancel);
    var decoder = Encoding.UTF8.GetDecoder();
    var byteBuffer = new byte[8192];
    var charBuffer = new char[8192];
    var lineBuffer = "";
    JsonObject? latestUsage = null;
    var calls = new Dictionary<string, (string CallId, string Name)>();
    var replay = new ReplayItems(provider, model);
    int webSearchCalls = 0;

    IEnumerable<JsonObject> Handle(string json)
    {
      JsonObject? evt;
      try { evt = JsonNode.Parse(json) as JsonObject; }
      catch (JsonException) { yield break; }
      if (evt is null) yield break;

      var envelope = evt["response"] as JsonObject;
      if (meta is not null && envelope is not null)
      {
        if (envelope["id"]?.GetValueKind() == JsonValueKind.String) meta["responseId"] = envelope["id"]!.GetValue<string>();
        if (envelope["model"]?.GetValueKind() == JsonValueKind.String) meta["model"] = envelope["model"]!.GetValue<string>();
      }

      string? echoedUser = envelope?["user"]?.GetValueKind() == JsonValueKind.String
        ? envelope["user"]!.GetValue<string>()
        : provider == "moonshot" && envelope?["safety_identifier"]?.GetValueKind() == JsonValueKind.String
          ? envelope["safety_identifier"]!.GetValue<string>()
          : null;

      string? echoedMolRequest = provider == "minimax"
        && (envelope?["metadata"] as JsonObject)?["mol_request_id"]?.GetValueKind() == JsonValueKind.String
        ? (envelope!["metadata"] as JsonObject)!["mol_request_id"]!.GetValue<string>()
        : null;

      string? echoedRequest = echoedMolRequest
        ?? (evt["request_id"]?.GetValueKind() == JsonValueKind.String
          ? evt["request_id"]!.GetValue<string>()
          : evt["requestId"]?.GetValueKind() == JsonValueKind.String
            ? evt["requestId"]!.GetValue<string>()
            : null);

      bool wrongUser = echoedUser is not null && endUserId is not null && echoedUser != endUserId;
      bool wrongRequest = echoedRequest is not null && meta?["requestId"] is JsonValue rid && rid.TryGetValue<string>(out var reqId) && echoedRequest != reqId;
      if (wrongUser || wrongRequest)
      {
        yield return new JsonObject
        {
          ["type"] = "error",
          ["message"] = "AI service error. Please try again.",
          ["errorKey"] = "ai.error.apiError"
        };
        yield break;
      }

      var item = evt["item"] as JsonObject;
      var eventType = evt["type"]?.GetValue<string>();
      switch (eventType)
      {
        case "response.output_text.delta":
          if (evt["delta"] is JsonValue td && td.TryGetValue<string>(out var textDelta) && textDelta.Length > 0)
            yield return new JsonObject { ["type"] = "text", ["content"] = textDelta };
          yield break;

        case "response.reasoning_text.delta" when provider is "alibaba" or "minimax":
          if (evt["delta"] is JsonValue rd && rd.TryGetValue<string>(out var reasoningDelta) && reasoningDelta.Length > 0)
            yield return new JsonObject { ["type"] = "thinking", ["content"] = reasoningDelta };
          yield break;

        case "response.reasoning_summary_text.delta" when provider is "moonshot" or "xai":
          if (evt["delta"] is JsonValue sd && sd.TryGetValue<string>(out var summaryDelta) && summaryDelta.Length > 0)
            yield return new JsonObject { ["type"] = "thinking", ["content"] = summaryDelta };
          yield break;

        case "response.output_item.added":
          if (item?["type"]?.GetValue<string>() == "web_search_call")
          {
            if (provider != "moonshot" || reportSearch)
            {
              webSearchCalls++;
              var snapshot = latestUsage is not null
                ? latestUsage.DeepClone().AsObject()
                : new JsonObject { ["inputTokens"] = 0, ["outputTokens"] = 0 };
              snapshot["webSearchRequests"] = webSearchCalls;
              yield return new JsonObject { ["type"] = "usage", ["usage"] = snapshot };
            }
          }
          else if (item?["type"]?.GetValue<string>() == "function_call")
          {
            var callId = item["call_id"]?.ToString() ?? "";
            var name = item["name"]?.ToString() ?? "";
            calls[item["id"]?.ToString() ?? ""] = (callId, name);
            yield return new JsonObject { ["type"] = "tool_use_start", ["id"] = callId, ["name"] = name };
          }
          yield break;

        case "response.function_call_arguments.delta":
          if (calls.TryGetValue(evt["item_id"]?.ToString() ?? "", out var active)
            && evt["delta"] is JsonValue ad
            && ad.TryGetValue<string>(out var argDelta)
            && (provider != "alibaba" || argDelta.Length > 0))
          {
            yield return new JsonObject
            {
              ["type"] = "tool_input_delta",
              ["id"] = active.CallId,
              ["chars"] = argDelta.Length,
              ["text"] = argDelta
            };
          }
          yield break;

        case "response.output_item.done":
          if (item?["type"]?.GetValue<string>() == "function_call")
          {
            calls.Remove(item["id"]?.ToString() ?? "");
            var args = item["arguments"]?.GetValueKind() == JsonValueKind.String
              ? item["arguments"]!.GetValue<string>()
              : null;
            var toolUse = new JsonObject
            {
              ["type"] = "tool_use",
              ["id"] = item["call_id"]?.ToString() ?? "",
              ["name"] = item["name"]?.ToString() ?? "",
              ["input"] = ParseArgs(args)
            };
            if (replay.Take() is { } sig) toolUse["signature"] = sig;
            yield return toolUse;
          }
          else if (item is not null)
          {
            replay.Add(item);
          }
          yield break;

        case "response.completed":
        case "response.incomplete":
          latestUsage = BuildUsage(provider, envelope?["usage"] as JsonObject, envelope?["tool_usage"] as JsonObject, webSearchCalls, reportSearch);
          yield break;

        case "response.failed":
        case "error":
          var errObj = eventType == "error" ? evt : envelope?["error"] as JsonObject;
          var errCode = errObj?["code"]?.ToString() ?? errObj?["type"]?.ToString() ?? "";
          var errMsg = errObj?["message"]?.ToString() ?? "";
          yield return StreamErrorEvent($"{errCode} {errMsg}");
          yield break;
      }
    }

    string dataPrefix = provider == "alibaba" ? "data:" : "data: ";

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
        var line = lines[i];
        if (!line.StartsWith(dataPrefix, StringComparison.Ordinal)) continue;
        foreach (var evt in Handle(line[dataPrefix.Length..].Trim()))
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

    if (lineBuffer.StartsWith(dataPrefix, StringComparison.Ordinal))
    {
      foreach (var evt in Handle(lineBuffer[dataPrefix.Length..].Trim()))
      {
        yield return evt;
        if (evt["type"]?.ToString() == "error") yield break;
      }
    }

    if (latestUsage is null)
    {
      yield return new JsonObject
      {
        ["type"] = "error",
        ["message"] = "AI service error. Please try again.",
        ["errorKey"] = "ai.error.apiError"
      };
      yield break;
    }

    var done = new JsonObject { ["type"] = "done", ["usage"] = latestUsage };
    if (meta is not null) done["provider"] = meta;
    yield return done;
  }
}
