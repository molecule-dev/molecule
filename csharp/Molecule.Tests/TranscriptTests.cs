using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class TranscriptTests
{
  [Fact]
  public async Task PublishedReaders()
  {
    var data = JsonNode.Parse(await Published.Run("transcripts.mjs"))!;
    var inputs = data["inputs"]!.AsArray();
    Assert.True(inputs.Count >= 90);
    foreach (var format in new[] { "cursor", "markdown-chat", "codex", "copilot-chat", "cline", "opencode", "pi", "gemini-cli", "claude-code", "molecule-ide", "aider", "autodetect" })
    {
      var reader = new TranscriptReader(format);
      var api = new AgentTranscriptApi(new Bonds([]));
      api.SetProvider(reader);
      var check = data["checks"]![format]!;
      Assert.Equal(check["label"]!.ToString(), reader.Label);
      Assert.Equal(check["format"]!.ToString(), reader.Format);
      var cases = check["cases"]!.AsArray();
      Assert.Equal(inputs.Count, cases.Count);
      Assert.Contains(cases, c => c!["session"] != null);
      Assert.Contains(cases, c => c!["error"] != null);
      for (var i = 0; i < inputs.Count; i++)
      {
        var input = JsonSerializer.SerializeToElement(inputs[i]);
        var label = $"{format} mismatch at {i} ({inputs[i]!["fileName"]})";
        var expected = cases[i]!;
        Assert.True(api.CanReadTranscript(input) == expected["detect"]!.GetValue<bool>(), label + " detect");
        if (expected["error"] is { } error)
        {
          var actual = Assert.Throws<FormatException>(() => api.ReadTranscript(input));
          Assert.True(error.ToString() == actual.Message, label + " error " + actual.Message);
        }
        else
        {
          var actual = JsonSerializer.SerializeToNode(api.ReadTranscript(input));
          Assert.True(JsonNode.DeepEquals(expected["session"], actual), label + " session");
        }
      }
    }
  }
}
