using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class NamedProviderTests
{
  private sealed record Item(string Id, int Revision) : IGitProvider;
  private static object Read(Func<object> read)
  {
    try { return read(); }
    catch (InvalidOperationException failure) { return failure.Message; }
  }
  private static object[] Entries<T>(IReadOnlyDictionary<string, T> values) => values.Select(p => new object?[] { p.Key, p.Value }).ToArray();
  private static void Compare(JsonNode? reference, object actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual, JsonSerializerOptions.Web);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, got {observed}");
  }

  [Fact]
  public async Task PublishedRegistryBehavior()
  {
    var expected = JsonNode.Parse(await Published.Run("named.mjs"))!;
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var registry = services.GetRequiredService<Bonds>();
    var promoted = new Dictionary<string, PromotedProviders<object>>
    {
      ["ai-agents"] = services.GetRequiredService<AgentProviders<object>>(),
      ["model-hosting"] = services.GetRequiredService<HostingProviders<object>>(),
      ["ai-rag"] = services.GetRequiredService<RagProviders<object>>(),
      ["ai-decisions"] = services.GetRequiredService<DecisionProviders<object>>(),
      ["ai-classification"] = services.GetRequiredService<ClassificationProviders<object>>(),
      ["ai-summarization"] = services.GetRequiredService<SummarizationProviders<object>>(),
      ["channel"] = services.GetRequiredService<ChannelProviders<object>>()
    };
    foreach (var (category, api) in promoted)
    {
      var index = 0;
      void Capture() => Compare(expected[category]![index++], new object?[] { api.GetProvider(), api.GetProviderByName("left"), api.HasProvider(), api.HasProvider("right"), Entries(api.GetAllProviders()), Read(api.RequireProvider), api is ChannelProviders<object> channel ? Read(() => channel.RequireProviderByName("left")) : null });
      Capture();
      registry.Bond(category, new { id = "direct" }, "left");
      Capture();
      registry.Bond(category, new { id = "second" }, "right");
      Capture();
      registry.UnbondAll(category);
      api.SetProvider("left", new { id = "first" });
      Capture();
      api.SetProvider("right", new { id = "second" });
      Capture();
      api.SetProvider(new { id = "explicit" });
      Capture();
      Assert.Equal(expected[category]!.AsArray().Count, index);
    }
    registry.ValidateBonds();
    var git = services.GetRequiredService<GitProviders>();
    var deploy = services.GetRequiredService<DeployTargets<Item>>();
    var wearable = services.GetRequiredService<Wearables<Item>>();
    var staging = services.GetRequiredService<Staging<Item>>();
    var para = services.GetRequiredService<Paracrine<Item>>();
    int position = 0;
    void Check(params object?[] items) => Compare(expected["registry"]![position++], items);
    void Snapshot()
    {
      Check(git.HasGitProvider("z"), git.GetGitProvider("z"), Read(() => git.RequireGitProvider("absent")), git.ListGitProviders().Cast<Item>().ToArray(), Read(() => git.RequireGitProvider("z")));
      Check(DeployTargets<Item>.Category, deploy.HasProvider("z"), deploy.GetProvider("z"), Read(() => deploy.RequireProvider("z")), Entries(deploy.ListProviders()));
      Check(wearable.HasProvider("z"), wearable.GetOptionalProvider("z"), Read(() => wearable.GetProvider("z")), wearable.ListProviders());
      Check(staging.HasProvider(), staging.GetProvider(), Paracrine<Item>.Category, Paracrine<Item>.Broadcast, para.GetProvider(), para.HasProvider(), Read(para.RequireProvider));
    }
    Snapshot();
    foreach (var id in new[] { "z", "alpha", "z" })
    {
      var item = new Item(id, position);
      git.RegisterGitProvider(item);
      deploy.SetProvider(id, item);
      wearable.SetProvider(id, item);
      staging.SetProvider(item);
      para.SetProvider(item);
      Snapshot();
    }
    git.ClearGitProviders();
    Snapshot();
    Assert.Equal(expected["registry"]!.AsArray().Count, position);
    foreach (var row in expected["branches"]!.AsArray()) Assert.Equal(row![2]!.ToString(), Staging<Item>.BranchToSlug(row[0]!.ToString(), row[1]!.GetValue<int>()));
    foreach (var row in expected["ids"]!.AsArray())
    {
      var value = row![0];
      Assert.Equal(row[1]!.GetValue<bool>(), Paracrine<Item>.IsParacrineAgentId(value?.GetValueKind() == JsonValueKind.String ? (object)value.ToString() : value));
    }
  }
}
