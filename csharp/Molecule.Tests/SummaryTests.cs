using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class SummaryTests
{
  sealed class Chat(string name, JsonArray calls) : IChatProvider
  {
    public string Name => name;
    public JsonArray Answers = [];
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      var answer = Answers[Math.Min(calls.Count, Answers.Count - 1)];
      calls.Add(new JsonObject { ["name"] = name, ["options"] = options.DeepClone() });
      await Task.Yield();
      cancel.ThrowIfCancellationRequested();
      if (answer == null) { yield return new JsonObject { ["type"] = "error", ["message"] = "failure" }; yield break; }
      yield return new JsonObject { ["type"] = "text", ["content"] = answer.DeepClone() };
      yield return new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 9, ["outputTokens"] = 4, ["totalTokens"] = 13 } };
    }
  }
  [Fact]
  public async Task PublishedSummaryCache()
  {
    var dir = Directory.CreateTempSubdirectory();
    try
    {
      var nodeFile = Path.Combine(dir.FullName, "reference.json");
      var nativeFile = Path.Combine(dir.FullName, "cache", "native.json");
      var expected = JsonNode.Parse(await Published.Run("summaries.mjs", nodeFile))!;
      Assert.True(JsonNode.DeepEquals(expected["entries"], new SummaryCache(nodeFile).Entries()));
      var helpers = expected["helpers"]!.AsArray();
      Assert.Equal(224, helpers.Count);
      foreach (var h in helpers)
      {
        var clean = LanguageTasks.CleanSummary(h!["raw"]!.ToString());
        Assert.Equal(h["cleaned"]!.ToString(), clean);
        Assert.Equal(h["count"]!.GetValue<int>(), LanguageTasks.CountWords(clean));
        var first = LanguageTasks.FirstSentences(clean, h["n"]!.GetValue<int>());
        Assert.Equal(h["first"]!.ToString(), first);
        Assert.Equal(h["within"]!.GetValue<bool>(), LanguageTasks.MeetsCap(first, h["cap"]!.GetValue<int>()));
      }
      var cache = new SummaryCache(nativeFile);
      var calls = new JsonArray();
      var bonds = new Bonds([]);
      var chat = new ChatProviders(bonds);
      var primary = new Chat("default", calls);
      var named = new Chat("named", calls);
      chat.SetProvider("named", named); chat.SetProvider(primary);
      var rows = expected["rows"]!.AsArray();
      Assert.Equal(48, rows.Count);
      foreach (var item in rows)
      {
        var row = item!;
        calls.Clear();
        primary.Answers = named.Answers = row["answers"]!.AsArray();
        var input = row["input"]!.AsObject();
        Assert.Equal(row["key"]!.ToString(), SummaryCache.SummaryKey(input));
        var cfg = row["config"]!;
        var tasks = new LanguageTasks(chat, new SemanticSearch(bonds), cfg["aiProvider"]?.ToString(), cfg["model"]?.ToString());
        var outcome = new JsonObject();
        try { outcome["value"] = row["cached"]!.GetValue<bool>() ? await cache.SummarizeCached(input, tasks) : await tasks.Summarize(input); }
        catch (GenerationException e) { outcome["error"] = e.Message; }
        Assert.True(JsonNode.DeepEquals(row["calls"], calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {calls}");
        Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} got {outcome}");
      }
      cache.Save();
      Assert.True(JsonNode.DeepEquals(expected["entries"], JsonNode.Parse(await Published.Run("summaries.mjs", nativeFile))));
    }
    finally { dir.Delete(true); }
  }
}
