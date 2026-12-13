using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class LanguageTranslationTests
{
  sealed class Chat : IChatProvider
  {
    public string Name => "scripted";
    public JsonArray Calls = [];
    public JsonArray Events = [];
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      var events = Events[Calls.Count]!.AsArray();
      Calls.Add(options.DeepClone());
      await Task.Yield();
      foreach (var item in events)
      {
        cancel.ThrowIfCancellationRequested();
        yield return item!.AsObject();
      }
    }
  }
  [Fact]
  public async Task PublishedTokenProtection()
  {
    var expected = JsonNode.Parse(await Published.Run("language-translation.mjs"))!;
    var masks = expected["masks"]!.AsArray();
    Assert.Equal(24, masks.Count);
    foreach (var item in masks)
    {
      var row = item!;
      var masked = LanguageTranslation.MaskText(row["input"]!.ToString(), row["protect"]!.Deserialize<string[]>()!);
      Assert.Equal(row["masked"]!.ToString(), masked.Masked);
      Assert.Equal(row["originals"]!.Deserialize<string[]>(), masked.Originals);
      Assert.Equal(row["intact"]!.GetValue<bool>(), LanguageTranslation.TokensIntact(row["translated"]!.ToString(), masked.Originals));
      Assert.Equal(row["unmasked"]!.ToString(), LanguageTranslation.UnmaskText(row["translated"]!.ToString(), masked.Originals));
    }
    var chat = new Chat();
    var providers = new ChatProviders(new Bonds([]));
    providers.SetProvider(chat);
    LanguageTranslation? translation = null;
    var rows = expected["rows"]!.AsArray();
    Assert.Equal(96, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var cfg = row["config"]!;
      var input = row["input"]!.AsObject();
      if (input["text"] is JsonArray { Count: 0 }) translation = new LanguageTranslation(providers, model: cfg["model"]?.ToString(), temperature: cfg["temperature"]?.GetValue<double>(), batchSize: cfg["batchSize"]!.GetValue<int>(), instructions: cfg["instructions"]?.ToString());
      chat.Calls.Clear(); chat.Events = row["events"]!.AsArray();
      var outcome = new JsonObject();
      try { outcome["value"] = await translation!.Translate(input); }
      catch (GenerationException e) { outcome["error"] = e.Message; outcome["errorKey"] = e.ErrorKey; }
      Assert.True(JsonNode.DeepEquals(row["calls"], chat.Calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {chat.Calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} got {outcome}");
      Assert.Equal((row["usage"]!.GetValue<long>(), double.PositiveInfinity), translation!.GetUsage());
    }
    Assert.True(JsonNode.DeepEquals(expected["languages"], translation!.GetSupportedLanguages()));
  }
}
