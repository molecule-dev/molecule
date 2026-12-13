using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class LanguageMediaTests
{
  sealed class Chat(JsonNode row) : IChatProvider
  {
    public string Name => "scripted";
    public JsonArray Calls = [];
    public async IAsyncEnumerable<JsonObject> ChatAsync(JsonObject options, [EnumeratorCancellation] CancellationToken cancel = default)
    {
      var part = options["messages"]![0]!["content"]![0]!;
      part["data"] = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(part["data"]!.ToString())));
      Calls.Add(options.DeepClone());
      await Task.Yield();
      cancel.ThrowIfCancellationRequested();
      if (row["answer"] == null) { yield return new JsonObject { ["type"] = "error", ["message"] = "bad response", ["errorKey"] = "test.error" }; yield break; }
      var answer = row["answer"]!.ToString();
      int split = Math.Min(5, answer.Length);
      yield return new JsonObject { ["type"] = "text", ["content"] = answer[..split] };
      yield return new JsonObject { ["type"] = "text", ["content"] = answer[split..] };
    }
  }
  [Fact]
  public async Task PublishedMediaTranscription()
  {
    var rows = JsonNode.Parse(await Published.Run("language-media.mjs"))!.AsArray();
    Assert.Equal(85, rows.Count);
    var providers = new ChatProviders(new Bonds([]));
    foreach (var item in rows)
    {
      var row = item!;
      var chat = new Chat(row);
      providers.SetProvider(chat);
      var model = new LanguageMedia(providers, row["config"]!.Deserialize<MediaModelOptions>(JsonSerializerOptions.Web));
      var data = new byte[row["length"]!.GetValue<int>()];
      Array.Fill(data, (byte)137);
      var options = row["options"]!.AsObject();
      var outcome = new JsonObject();
      try { outcome["value"] = row["kind"]!.ToString() == "ocr" ? await model.Recognize(data, "image/png", options["language"]?.ToString()) : await model.Transcribe(data, options); }
      catch (GenerationException e) { outcome["error"] = e.Message; if (e.ErrorKey != null) outcome["errorKey"] = e.ErrorKey; }
      Assert.True(JsonNode.DeepEquals(row["calls"], chat.Calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {chat.Calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} got {outcome}");
    }
  }
}
