using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class ModerationTests
{
  private sealed class Fixture : IChatProvider, IModerationAudit
  {
    public string Name => "fixture";
    public string? Raw;
    public List<JsonObject> Calls = [];
    public List<object[]> Rows = [];
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      Calls.Add(options);
      await Task.Yield();
      if (Raw == "thrown") throw new InvalidOperationException();
      yield return Raw == null ? new JsonObject { ["type"] = "error" } : new JsonObject { ["type"] = "text", ["content"] = Raw };
    }
    public Task Create(string table, object row)
    {
      Rows.Add([table, row]);
      if (JsonSerializer.SerializeToNode(row)!["resource_id"]!.ToString() == "failed") throw new InvalidOperationException();
      return Task.CompletedTask;
    }
  }
  [Fact]
  public async Task PublishedModerationPolicyAndAudit()
  {
    var registry = new Bonds([]);
    var fixture = new Fixture();
    var logs = new List<string>();
    registry.Bond("ai", fixture);
    registry.Bond("logger", new ConsoleLogger((level, args) => logs.Add((string)args[0]!)));
    registry.Bond("moderation-audit", fixture);
    var api = new AiPipelines(new ChatProviders(registry), registry);
    var expected = JsonNode.Parse(await Published.Run("moderation.mjs"))!;
    void Check(JsonNode? reference, object actual)
    {
      var observed = JsonSerializer.SerializeToNode(actual, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, got {observed}");
    }
    Check(expected["policy"], AiPipelines.DefaultPolicy);
    var cases = expected["results"]!.AsArray();
    Assert.Equal(7, cases.Count);
    foreach (var item in cases)
    {
      var options = item!["options"]!;
      fixture.Raw = item["raw"]?.ToString();
      var decision = await api.Moderate(options["content"]!.ToString(), options["policy"]?.Deserialize<ModerationPolicy>(JsonSerializerOptions.Web), options["ownerId"]!.ToString(), options["resource"]!["type"]!.ToString(), options["resource"]!["id"]!.ToString(), options["audit"]!.GetValue<bool>());
      Check(item["result"], decision);
    }
    Check(expected["logs"], logs); Check(expected["calls"], fixture.Calls); Check(expected["rows"], fixture.Rows);
  }
}
