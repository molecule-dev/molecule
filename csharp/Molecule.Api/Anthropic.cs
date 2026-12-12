using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Api;

public sealed class Anthropic(HttpClient client, IConfiguration config) : IChatProvider
{
  public string Name => "anthropic";
  private static JsonObject Event(string type) => new() { ["type"] = type };
  private static JsonObject Error() => new() { ["type"] = "error", ["errorKey"] = "ai.error.apiError", ["message"] = "AI service error. Please try again." };
  private static JsonObject Body(JsonObject options)
  {
    var body = options["extraBody"]?.DeepClone().AsObject() ?? new JsonObject();
    body["model"] = options["model"]?.GetValue<string>() ?? "claude-opus-5-5";
    body["max_tokens"] = options["maxTokens"]?.GetValue<int>() ?? 4096;
    body["stream"] = options["stream"]?.GetValue<bool>() ?? true;
    var messages = new JsonArray();
    var system = new List<string>();
    if (options["system"] is JsonValue prompt) system.Add(prompt.GetValue<string>());
    foreach (var message in options["messages"]!.AsArray())
    {
      if (message!["role"]!.GetValue<string>() != "system")
      {
        messages.Add(new JsonObject { ["role"] = message["role"]?.DeepClone(), ["content"] = message["content"]?.DeepClone() });
      }
      else if (message["content"] is JsonValue text) system.Add(text.GetValue<string>());
      else foreach (var block in message["content"]!.AsArray())
        if (block!["type"]!.GetValue<string>() == "text") system.Add(block["text"]!.GetValue<string>());
    }
    body["messages"] = messages;
    var cache = options["cacheControl"];
    if (cache != null) body["cache_control"] = cache.DeepClone();
    if (system.Count > 0)
    {
      var promptText = string.Join("\n\n", system);
      body["system"] = cache == null ? JsonValue.Create(promptText) : new JsonArray(new JsonObject { ["type"] = "text", ["text"] = promptText, ["cache_control"] = cache.DeepClone() });
    }
    var tools = new JsonArray();
    if (options["tools"] is JsonArray custom)
      foreach (var tool in custom) tools.Add(new JsonObject { ["name"] = tool!["name"]?.DeepClone(), ["description"] = tool["description"]?.DeepClone(), ["input_schema"] = tool["parameters"]?.DeepClone() });
    if (options["serverTools"] is JsonArray native)
      foreach (var tool in native) tools.Add(tool?.DeepClone());
    if (tools.Count > 0)
    {
      if (cache != null) tools[^1]!["cache_control"] = cache.DeepClone();
      body["tools"] = tools;
      if (options["toolChoice"]?.ToString() == "required") body["tool_choice"] = Event("any");
      if (options["toolChoice"] is JsonObject choice && choice["type"]?.ToString() == "tool") body["tool_choice"] = choice.DeepClone();
    }
    if (options["endUserId"] != null) body["metadata"] = new JsonObject { ["user_id"] = options["endUserId"]!.DeepClone() };
    if (options["temperature"] != null) body["temperature"] = options["temperature"]!.DeepClone();
    return body;
  }

  private static JsonObject Usage(JsonNode? raw, JsonObject? previous = null)
  {
    var usage = previous?.DeepClone().AsObject() ?? new JsonObject { ["inputTokens"] = 0, ["outputTokens"] = 0 };
    foreach (var (wire, field) in new[] { ("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"), ("cache_creation_input_tokens", "cacheCreationInputTokens"), ("cache_read_input_tokens", "cacheReadInputTokens") })
      if (raw?[wire] is JsonValue value) usage[field] = value.DeepClone();
    return usage;
  }

  public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    await using var source = ReadEvents(options, cancel).GetAsyncEnumerator(cancel);
    while (true)
    {
      bool more;
      try { more = await source.MoveNextAsync(); }
      catch (Exception error) when (!cancel.IsCancellationRequested && error is HttpRequestException or IOException or System.Text.Json.JsonException or OperationCanceledException)
      {
        break;
      }
      if (!more) yield break;
      yield return source.Current;
    }
    yield return Error();
  }

  private async IAsyncEnumerable<JsonObject> ReadEvents(JsonObject options, [EnumeratorCancellation] CancellationToken cancel)
  {
    var key = config["ANTHROPIC_API_KEY"];
    var custom = config["ANTHROPIC_BASE_URL"];
    if (string.IsNullOrEmpty(key) && string.IsNullOrEmpty(custom))
      throw new InvalidOperationException("ANTHROPIC_API_KEY is not set. Add it to your environment to use the Anthropic Claude AI provider.");
    var endpoint = (custom ?? "https://api.anthropic.com").TrimEnd('/') + "/v1/messages";
    var id = options["requestId"]?.ToString() ?? Guid.NewGuid().ToString();
    var body = Body(options);
    using var request = new HttpRequestMessage(HttpMethod.Post, endpoint) { Content = JsonContent.Create(body) };
    if (!string.IsNullOrEmpty(key)) request.Headers.Add("x-api-key", key);
    request.Headers.Add("anthropic-version", "2023-06-01");
    request.Headers.Add("X-Mol-Request-Id", id);
    using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel);
    if (!response.IsSuccessStatusCode) { yield return Error(); yield break; }
    if (!body["stream"]!.GetValue<bool>())
    {
      var data = await response.Content.ReadFromJsonAsync<JsonObject>(cancel);
      if (data?["content"] is JsonArray content)
        foreach (var block in content)
        {
          var type = block!["type"]!.ToString();
          if (type is "text" or "thinking") yield return new JsonObject { ["type"] = type, ["content"] = block[type]?.DeepClone() };
          if (type == "tool_use") yield return block.DeepClone().AsObject();
        }
      yield return new JsonObject { ["type"] = "done", ["usage"] = Usage(data?["usage"]) };
      yield break;
    }
    using var reader = new StreamReader(await response.Content.ReadAsStreamAsync(cancel));
    var meta = new JsonObject { ["requestId"] = id, ["endpoint"] = endpoint };
    if (response.Headers.TryGetValues("request-id", out var trace)) meta["traceId"] = trace.First();
    var usage = Usage(null);
    JsonObject? pending = null;
    var arguments = new System.Text.StringBuilder();
    while (await reader.ReadLineAsync(cancel) is string line)
    {
      if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
      var frame = JsonNode.Parse(line[5..])!.AsObject();
      switch (frame["type"]?.ToString())
      {
        case "message_start":
          meta["responseId"] = frame["message"]?["id"]?.DeepClone();
          usage = Usage(frame["message"]?["usage"]);
          yield return new JsonObject { ["type"] = "usage", ["usage"] = usage.DeepClone() };
          break;
        case "message_delta":
          usage = Usage(frame["usage"], usage);
          yield return new JsonObject { ["type"] = "usage", ["usage"] = usage.DeepClone() };
          break;
        case "content_block_start" when (frame["content_block"]?["type"]?.ToString() == "tool_use"):
          var block = frame["content_block"]!;
          pending = new JsonObject { ["type"] = "tool_use_start", ["id"] = block["id"]?.DeepClone(), ["name"] = block["name"]?.DeepClone() };
          arguments.Clear();
          yield return pending.DeepClone().AsObject();
          break;
        case "content_block_stop" when pending != null:
          pending["type"] = "tool_use";
          try { pending["input"] = JsonNode.Parse(arguments.ToString()); }
          catch (System.Text.Json.JsonException) { pending["input"] = new JsonObject(); }
          yield return pending;
          pending = null;
          break;
        case "content_block_delta":
          var delta = frame["delta"]!;
          if (pending != null && delta["partial_json"] is JsonValue json)
          {
            var chunk = json.GetValue<string>();
            arguments.Append(chunk);
            yield return new JsonObject { ["type"] = "tool_input_delta", ["id"] = pending["id"]?.DeepClone(), ["chars"] = chunk.Length, ["text"] = chunk };
          }
          if (delta["text"] != null) yield return new JsonObject { ["type"] = "text", ["content"] = delta["text"]!.DeepClone() };
          else if (delta["thinking"] != null) yield return new JsonObject { ["type"] = "thinking", ["content"] = delta["thinking"]!.DeepClone() };
          break;
        case "error": yield return Error(); yield break;
        case "ping": yield return Event("keep_alive"); break;
      }
    }
    yield return new JsonObject { ["type"] = "done", ["usage"] = usage, ["provider"] = meta };
  }
}
