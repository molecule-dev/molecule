using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public delegate Task<JsonNode?> WorkflowHandler(JsonObject parameters);

public sealed record WorkflowEngineOptions(
  IReadOnlyDictionary<string, WorkflowHandler> Triggers,
  IReadOnlyDictionary<string, WorkflowHandler> Actions,
  Func<string, JsonObject, bool>? ConditionEvaluator = null,
  bool AllowUnsafeConditionEval = false,
  Func<string, JsonObject, bool>? UnsafeEvaluator = null);

public sealed class WorkflowEngine(
  ChatProviders chat,
  HttpApi http,
  IReadOnlyDictionary<string, WorkflowHandler> triggers,
  IReadOnlyDictionary<string, WorkflowHandler> actions,
  Func<string, JsonObject, bool>? evaluator = null,
  bool allowUnsafeConditionEval = false,
  Func<string, JsonObject, bool>? unsafeEvaluator = null)
{
  private readonly Func<string, JsonObject, bool> evaluateCondition =
    evaluator ?? (allowUnsafeConditionEval ? unsafeEvaluator ?? WorkflowCondition.EvaluateUnsafe : WorkflowCondition.Evaluate);

  public WorkflowEngine(ChatProviders chat, HttpApi http, WorkflowEngineOptions options)
    : this(chat, http, options.Triggers, options.Actions, options.ConditionEvaluator, options.AllowUnsafeConditionEval, options.UnsafeEvaluator)
  {
  }

  private static JsonNode? Resolve(JsonNode? value, JsonObject context)
  {
    if (value is JsonValue scalar && scalar.TryGetValue<string>(out var text))
      return JsonValue.Create(Regex.Replace(text, @"\$\{\$\.([^}]+)\}", m => WorkflowCondition.Resolve(context, m.Groups[1].Value)));
    if (value is JsonArray array) return new JsonArray(array.Select(v => Resolve(v, context)).ToArray());
    if (value is JsonObject dict) return new JsonObject(dict.Select(p => new KeyValuePair<string, JsonNode?>(p.Key, Resolve(p.Value, context))));
    return value?.DeepClone();
  }

  private static void Set(JsonObject context, string? path, JsonNode? result)
  {
    if (string.IsNullOrEmpty(path)) return;
    var keys = path.Split('.');
    foreach (var key in keys[..^1])
    {
      if (context[key] is not JsonObject) context[key] = new JsonObject();
      context = context[key]!.AsObject();
    }
    context[keys[^1]] = result?.DeepClone();
  }

  public async Task<JsonObject> Execute(JsonObject definition, CancellationToken cancel = default)
  {
    var context = new JsonObject();
    var trace = new JsonArray();
    JsonObject End(bool ok) => new() { ["ok"] = ok, ["context"] = context, ["trace"] = trace };
    JsonObject Error(int index, string type, string message)
    {
      trace.Add(new JsonObject { ["index"] = index, ["type"] = type, ["outcome"] = "errored", ["error"] = message });
      return End(false);
    }

    var trigger = definition["trigger"]!.ToString();
    if (!triggers.TryGetValue(trigger, out var start)) return Error(-1, "condition", "Unknown trigger: " + trigger);
    context = definition["triggerInput"]?.DeepClone().AsObject() ?? new();
    try
    {
      if (await start(context) is JsonObject output)
        foreach (var (key, value) in output.ToArray()) context[key] = value?.DeepClone();
    }
    catch (Exception e) when (!cancel.IsCancellationRequested) { return Error(-1, "condition", e.Message); }

    var steps = definition["steps"]!.AsArray();
    for (var i = 0; i < steps.Count; i++)
    {
      cancel.ThrowIfCancellationRequested();
      var step = steps[i]!.AsObject();
      var type = step["type"]!.ToString();
      var path = step["output"]?.ToString();
      bool execute = true;
      try
      {
        switch (type)
        {
          case "condition":
            execute = evaluateCondition(step["expression"]!.ToString(), context);
            break;
          case "delay":
            await Task.Delay(Math.Max(0, step["ms"]!.GetValue<int>()), cancel);
            break;
          case "action":
            var key = step["action"]!.ToString();
            if (!actions.TryGetValue(key, out var action)) throw new InvalidOperationException("Unknown action: " + key);
            Set(context, path, await action(Resolve(step["params"], context)?.AsObject() ?? new()));
            break;
          case "ai_prompt":
            if (!chat.HasProvider()) throw new InvalidOperationException("No AI provider bonded — ai_prompt step requires one");
            var request = new JsonObject { ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = Resolve(step["prompt"], context) }) };
            var answer = new System.Text.StringBuilder();
            await foreach (var evt in chat.RequireProvider().ChatAsync(request, cancel).WithCancellation(cancel))
              if (evt["type"]?.ToString() == "text") answer.Append(evt["content"]?.ToString());
            Set(context, path, JsonValue.Create(answer.ToString()));
            break;
          case "http":
            var options = new JsonObject { ["method"] = step["method"]?.ToString() ?? "GET" };
            if (step["headers"] is not null) options["headers"] = Resolve(step["headers"], context);
            if (step["params"] is not null) options["params"] = Resolve(step["params"], context);
            if (step.ContainsKey("body")) options["body"] = Resolve(step["body"], context);
            var result = await http.Request(Resolve(step["url"], context)!.ToString(), options, cancel);
            Set(context, path, new JsonObject
            {
              ["status"] = result.Status,
              ["statusText"] = result.StatusText,
              ["headers"] = System.Text.Json.JsonSerializer.SerializeToNode(result.Headers),
              ["data"] = result.Data?.DeepClone()
            });
            break;
          default:
            throw new InvalidOperationException("Unsupported step type: " + type);
        }
        trace.Add(new JsonObject { ["index"] = i, ["type"] = type, ["outcome"] = execute ? "executed" : "skipped" });
        if (!execute) break;
      }
      catch (Exception e) when (!cancel.IsCancellationRequested) { return Error(i, type, e.Message); }
    }
    return End(true);
  }
}
