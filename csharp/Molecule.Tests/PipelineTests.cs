using Molecule.Core;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class PipelineTests
{
  private sealed class Chat : IChatProvider
  {
    public string Name => "fixture";
    public string Raw = "";
    public List<JsonObject> Calls = [];
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      Calls.Add(options);
      yield return new JsonObject { ["type"] = "text", ["content"] = Raw[..4] };
      await Task.Yield();
      yield return new JsonObject { ["type"] = "usage" };
      yield return new JsonObject { ["type"] = "text", ["content"] = Raw[4..] };
    }
  }
  [Fact]
  public async Task PublishedPromptsAndStreamingResponses()
  {
    var chat = new Chat();
    var providers = new ChatProviders(new Bonds([]));
    providers.SetProvider(chat);
    var api = new AiPipelines(providers);
    var cases = JsonNode.Parse(await Published.Run("pipelines.mjs"))!.AsArray();
    Assert.Equal(13, cases.Count);
    foreach (var item in cases)
    {
      var options = item!["options"]!;
      var model = options["model"]?.ToString();
      chat.Raw = item["reply"]!.ToString();
      var fields = options["fields"]?.Deserialize<ExtractionField[]>(JsonSerializerOptions.Web);
      JsonNode? result = item["kind"]!.ToString() switch
      {
        "extractFields" => await api.ExtractFields(options["text"]!.ToString(), fields!, options["context"]?.ToString(), model, options["temperature"]?.GetValue<double>() ?? 0),
        "composeEmail" => await api.ComposeEmail(options.Deserialize<ComposeOptions>(JsonSerializerOptions.Web)!),
        "generateQuiz" => await api.GenerateQuiz(options["source"]!.ToString(), options["questionCount"]?.GetValue<int>() ?? 5, options["types"]?.Deserialize<string[]>(), options["difficulty"]?.ToString() ?? "medium", model),
        "gradeResponses" => await api.GradeResponses(options["quiz"]!.AsObject(), options["responses"]!.AsArray(), model),
        _ => throw new InvalidOperationException()
      };
      var actual = Assert.Single(chat.Calls);
      Assert.True(JsonNode.DeepEquals(item["request"], actual), $"expected {item["request"]}, got {actual}");
      Assert.True(JsonNode.DeepEquals(item["result"], result), $"expected {item["result"]}, got {result}");
      if (fields != null) Assert.Equal(item["missing"]!.Deserialize<string[]>(), AiPipelines.MissingRequiredFields(result!, fields));
      chat.Calls.Clear();
    }
  }
}
