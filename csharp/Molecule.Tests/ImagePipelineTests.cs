using Molecule.Core;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ImagePipelineTests
{
  private sealed class Images(List<ImageRequest> requests, GeneratedImage[]? reply) : IImageGenerator
  {
    public Task<GeneratedImage[]> Generate(ImageRequest request, CancellationToken cancel = default)
    {
      requests.Add(request);
      return Task.FromResult(reply ?? throw new InvalidOperationException("test"));
    }
  }
  private sealed class Chat(List<JsonObject> calls, JsonObject[]? events) : IChatProvider
  {
    public string Name => "fixture";
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      calls.Add(options);
      await Task.Yield();
      foreach (var item in events ?? throw new InvalidOperationException("test")) yield return item;
    }
  }
  [Fact]
  public async Task PublishedImageOutcomesAndPromptEnhancement()
  {
    var bonds = new Bonds([]);
    var chat = new ChatProviders(bonds);
    var api = new ImagePipeline(bonds, chat);
    List<object?> values = []; List<ImageRequest> requests = []; List<JsonObject> chats = [];
    foreach (var modifier in new[] { null, "", "  ", " bold " }) values.Add(ImagePipeline.ApplyStyleToPrompt("test", modifier));
    foreach (var brand in new[] { null, "reverie-print", "dall-e-2", "gpt-image-1", "other" }) foreach (var provider in new[] { "openai", "other" }) values.Add(ImagePipeline.DefaultResolveModel(brand, provider));
    values.Add(await api.RunImageGeneration(new("test")));
    values.Add(await api.EnhancePrompt("test"));
    GeneratedImage[]?[] replies = [[], [new("https://example.invalid/", RevisedPrompt: "new")], [new(Base64: "YQ==")], null];
    foreach (var reply in replies)
    {
      bonds.Bond("ai-image-generation", new Images(requests, reply));
      values.Add(await api.RunImageGeneration(new("test", Model: "reverie-print", StylePromptModifier: " vivid ")));
      values.Add(await api.RunImageGeneration(new("test"), (_, _) => "custom"));
    }
    JsonObject[]?[] events = [[], [new() { ["type"] = "text", ["content"] = " hi" }, new() { ["type"] = "text", ["text"] = " there " }], [new() { ["type"] = "text", ["content"] = "part" }, new() { ["type"] = "error" }], null];
    foreach (var stream in events)
    {
      var provider = new Chat(chats, stream);
      chat.SetProvider(provider); chat.SetProvider("named", provider);
      values.Add(await api.EnhancePrompt("test")); values.Add(await api.EnhancePrompt("test", "named", "rewrite", 20, 0.1));
    }
    var expected = JsonNode.Parse(await Published.Run("image-pipeline.mjs"));
    var observed = JsonSerializer.SerializeToNode(new { values, requests, chats }, JsonSerializerOptions.Web);
    Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }
}
