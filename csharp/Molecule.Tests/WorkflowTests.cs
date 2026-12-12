using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class WorkflowTests
{
  private sealed class Client : IHttpProvider
  {
    public Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default) => Task.FromResult(new HttpResult(200, "OK", new Dictionary<string, string>(), new JsonObject { ["url"] = url, ["options"] = options }, new(url)));
  }
  private sealed class Chat : IChatProvider
  {
    public string Name => "fixture";
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      await Task.Yield();
      yield return new JsonObject { ["type"] = "text", ["content"] = options["messages"]![0]!["content"]!.ToString() };
    }
  }
  [Fact]
  public async Task PublishedSafeConditionsAndSteps()
  {
    var expected = JsonNode.Parse(await Published.Run("workflow.mjs"))!;
    var ctx = expected["ctx"]!.AsObject();
    var samples = expected["examples"]!.AsArray();
    Assert.Equal(1699, samples.Count);
    foreach (var sample in samples)
    {
      var expression = sample![0]!.ToString();
      Assert.True(WorkflowCondition.Evaluate(expression, ctx) == sample[1]!.GetValue<bool>(), expression);
    }
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var chat = services.GetRequiredService<ChatProviders>();
    var http = services.GetRequiredService<HttpApi>();
    http.SetClient(new Client());
    var engine = new WorkflowEngine(chat, http, new Dictionary<string, WorkflowHandler>
    {
      ["start"] = _ => Task.FromResult<JsonNode?>(new JsonObject { ["count"] = 2 }),
      ["fail"] = _ => throw new InvalidOperationException("failed")
    }, new Dictionary<string, WorkflowHandler> { ["echo"] = item => Task.FromResult<JsonNode?>(item) });
    var runs = expected["runs"]!.AsArray();
    Assert.Equal(7, runs.Count);
    for (int i = 0; i < runs.Count; i++)
    {
      if (i == 3) chat.SetProvider(new Chat());
      var pair = runs[i]!;
      var actual = await engine.Execute(pair[0]!.AsObject());
      Assert.True(JsonNode.DeepEquals(pair[1], actual), $"expected {pair[1]}, got {actual}");
    }
  }
}
