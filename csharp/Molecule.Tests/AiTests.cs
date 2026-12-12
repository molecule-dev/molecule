using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class AiTests
{
  private sealed class Model(string name, double? bound = null) : IChatProvider
  {
    public string Name => name;
    public ImageTokenEstimate EstimateImageInputTokens(ImageInputSize image) => new(image.Model == "test", bound);
    public IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, CancellationToken cancel = default) => throw new InvalidOperationException("No model calls in registry tests.");
  }

  [Fact]
  public async Task PublishedAiRegistry()
  {
    var expected = JsonNode.Parse(await Published.Run("ai.mjs"))!;
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var ai = services.GetRequiredService<ChatProviders>();
    var bonds = services.GetRequiredService<Bonds>();
    var states = new JsonArray();
    void Capture()
    {
      string required;
      try { required = ai.RequireProvider().Name; }
      catch (InvalidOperationException e) { required = e.Message; }
      states.Add(JsonSerializer.SerializeToNode(new object?[] { ai.GetProvider()?.Name, ai.HasProvider(), ai.GetProviderByName("first")?.Name, ai.HasProvider("second"), ai.GetAllProviders().Keys.ToArray(), required }));
    }
    Capture();
    bonds.Bond("ai", new Model("one"), "first");
    Capture();
    bonds.Bond("ai", new Model("two"), "second");
    Capture();
    bonds.UnbondAll("ai");
    ai.SetProvider("first", new Model("one"));
    Capture();
    ai.SetProvider("second", new Model("two"));
    Capture();
    ai.SetProvider(new Model("explicit"));
    Capture();
    Assert.True(JsonNode.DeepEquals(expected["states"], states), states.ToString());
    var estimates = new JsonArray();
    foreach (var n in new double?[] { null, double.NaN, double.PositiveInfinity, -1, 0, 42 })
    {
      var estimate = ChatProviders.EstimateImageInputTokens(n == null ? null : new Model("one", n), new("test", "image/png"));
      var item = new JsonObject { ["known"] = estimate.Known };
      if (estimate.Known) item["upperBoundTokens"] = estimate.UpperBoundTokens;
      estimates.Add(item);
    }
    Assert.True(JsonNode.DeepEquals(expected["estimates"], estimates));
  }

  [Fact]
  public void ConfiguredChatProvidersResolveThroughTheSameInterface()
  {
    foreach (var name in new[] { "alibaba", "anthropic", "deepseek", "minimax", "moonshot", "openai", "xai", "zhipu" })
    {
      IConfiguration config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-ai-" + name }).Build();
      using var services = new ServiceCollection().AddSingleton(config).AddMolecule().AddProviders(config).BuildServiceProvider();
      var ai = services.GetRequiredService<ChatProviders>();
      Assert.Equal(name, ai.RequireProvider().Name);
      Assert.Same(ai.RequireProvider(), ai.GetProviderByName(name));
    }
  }
}
