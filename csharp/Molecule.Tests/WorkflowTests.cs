using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Tests;

public class WorkflowTests
{
  private sealed class Client : IHttpProvider
  {
    public Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default)
    {
      if (url.Contains("fail-404", StringComparison.Ordinal))
        throw new HttpFailure("HTTP 404: Not Found", new(url));
      return Task.FromResult(new HttpResult(
        200,
        "OK",
        new Dictionary<string, string> { ["x-test"] = "1" },
        new JsonObject { ["url"] = url, ["options"] = options },
        new(url)));
    }
  }

  private sealed class Chat : IChatProvider
  {
    public string Name => "fixture";
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      await Task.Yield();
      var text = options["messages"]![0]!["content"]!.ToString();
      var split = Math.Min(5, text.Length);
      yield return new JsonObject { ["type"] = "thinking", ["content"] = "ignored" };
      yield return new JsonObject { ["type"] = "text", ["content"] = text[..split] };
      yield return new JsonObject { ["type"] = "text", ["content"] = text[split..] };
      yield return new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 1, ["outputTokens"] = 2 } };
    }
  }

  [Fact]
  public async Task PublishedSafeConditionsAndSteps()
  {
    var expected = JsonNode.Parse(await Published.Run("workflow.mjs"))!;
    var ctx = expected["ctx"]!.AsObject();
    var samples = expected["examples"]!.AsArray();
    Assert.Equal(1715, samples.Count);
    foreach (var sample in samples)
    {
      var expression = sample![0]!.ToString();
      Assert.True(WorkflowCondition.Evaluate(expression, ctx) == sample[1]!.GetValue<bool>(), expression);
    }

    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var chat = services.GetRequiredService<ChatProviders>();
    var http = services.GetRequiredService<HttpApi>();
    http.SetClient(new Client());

    var engine = new WorkflowEngine(
      chat,
      http,
      new Dictionary<string, WorkflowHandler>
      {
        ["start"] = _ => Task.FromResult<JsonNode?>(new JsonObject { ["count"] = 2 }),
        ["fail"] = _ => throw new InvalidOperationException("failed")
      },
      new Dictionary<string, WorkflowHandler>
      {
        ["echo"] = item => Task.FromResult<JsonNode?>(item),
        ["boom"] = _ => throw new InvalidOperationException("action exploded")
      });

    var runs = expected["runs"]!.AsArray();
    Assert.Equal(11, runs.Count);
    for (int i = 0; i < runs.Count; i++)
    {
      if (i == 3) chat.SetProvider(new Chat());
      var pair = runs[i]!;
      var actual = await engine.Execute(pair[0]!.AsObject());
      Assert.True(JsonNode.DeepEquals(pair[1], actual), $"run {i}: expected {pair[1]}, got {actual}");
    }

    var trustTriggers = new Dictionary<string, WorkflowHandler>
    {
      ["t"] = _ => Task.FromResult<JsonNode?>(new JsonObject { ["a"] = 1, ["b"] = 2, ["name"] = "alice" })
    };
    var emptyActions = new Dictionary<string, WorkflowHandler>();
    var safeEngine = new WorkflowEngine(chat, http, new WorkflowEngineOptions(trustTriggers, emptyActions));
    var unsafeEngine = new WorkflowEngine(chat, http, new WorkflowEngineOptions(trustTriggers, emptyActions, AllowUnsafeConditionEval: true));
    var customEngine = new WorkflowEngine(chat, http, new WorkflowEngineOptions(
      trustTriggers,
      emptyActions,
      ConditionEvaluator: (expr, c) => expr == "anything at all" && c["a"]?.GetValue<int>() == 1,
      AllowUnsafeConditionEval: true));

    var trustRuns = expected["trustRuns"]!.AsArray();
    Assert.Equal(5, trustRuns.Count);
    foreach (var entry in trustRuns)
    {
      var label = entry![0]!.ToString();
      var def = entry[1]!.AsObject();
      var target = label switch
      {
        "safe-arith" or "safe-method" => safeEngine,
        "unsafe-arith" or "unsafe-method" => unsafeEngine,
        _ => customEngine
      };
      var actual = await target.Execute(def);
      Assert.True(JsonNode.DeepEquals(entry[2], actual), $"{label}: expected {entry[2]}, got {actual}");
    }
  }

  [Fact]
  public async Task DelayStepWaitsForConfiguredDuration()
  {
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var chat = services.GetRequiredService<ChatProviders>();
    var http = services.GetRequiredService<HttpApi>();
    var engine = new WorkflowEngine(
      chat,
      http,
      new Dictionary<string, WorkflowHandler> { ["t"] = _ => Task.FromResult<JsonNode?>(new JsonObject()) },
      new Dictionary<string, WorkflowHandler>());

    var sw = Stopwatch.StartNew();
    var run = await engine.Execute(new JsonObject
    {
      ["trigger"] = "t",
      ["steps"] = new JsonArray(new JsonObject { ["type"] = "delay", ["ms"] = 20 })
    });
    sw.Stop();
    Assert.True(run["ok"]!.GetValue<bool>());
    Assert.Equal("executed", run["trace"]![0]!["outcome"]!.ToString());
    Assert.True(sw.ElapsedMilliseconds >= 15, $"Expected delay >= 15ms, measured {sw.ElapsedMilliseconds}ms");
  }
}
