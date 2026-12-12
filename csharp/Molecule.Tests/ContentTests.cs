using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ContentTests
{
  [Fact]
  public async Task PublishedMarkdownRecordsAndValidation()
  {
    var dir = Directory.CreateTempSubdirectory("content-");
    try
    {
      var root = dir.FullName;
      var nested = dir.CreateSubdirectory("nested");
      await File.WriteAllTextAsync(Path.Combine(root, "First.md"), "---\nslug: special\ndate: 2020-04-04\ntitle: First\n---\n\n# First");
      await File.WriteAllTextAsync(Path.Combine(root, "draft.md"), "---\ndraft: true\n---\nDraft");
      await File.WriteAllTextAsync(Path.Combine(root, "ignore.txt"), "skipped");
      await File.WriteAllTextAsync(Path.Combine(nested.FullName, "second.markdown"), "---\ndate: 2022-01-01\n---\nLatest");
      var expected = JsonNode.Parse(await Published.Run("content.mjs", root))!;
      var api = new ContentApi(new Bonds([]));
      var provider = new MarkdownContent();
      List<object> result = [api.HasProvider(), Assert.Throws<InvalidOperationException>(api.GetProvider).Message];
      api.SetProvider(provider);
      result.AddRange([ReferenceEquals(provider, api.GetProvider()), api.HasProvider(), provider.Name]);
      Assert.True(JsonNode.DeepEquals(expected["result"], JsonSerializer.SerializeToNode(result)));
      var cases = expected["cases"]!.AsArray();
      Assert.Equal(22, cases.Count);
      var json = JsonSerializerOptions.Web;
      foreach (var item in cases)
      {
        var input = item!["input"]!.Deserialize<ContentSource>(json)!;
        var options = item["options"]!.Deserialize<ContentReadOptions>(json);
        if (item["error"] != null)
        {
          var e = Assert.Throws<ContentValidationError>(() => api.ParseContent(input, options));
          var actual = JsonSerializer.SerializeToNode(new { valid = ContentApi.IsContentValidationError(e), e.Message, e.Path, e.Code, e.Reason, e.Line }, json)!.AsObject();
          if (e.Line == null) actual.Remove("line");
          Assert.True(JsonNode.DeepEquals(item["error"], actual), $"{item["error"]} versus {actual}");
        }
        else
        {
          var split = MarkdownContent.SplitFrontMatter(input.Source, input.Path);
          Assert.True(JsonNode.DeepEquals(item["split"], JsonSerializer.SerializeToNode(split, json)));
          var record = JsonSerializer.SerializeToNode(api.ParseContent(input, options), json);
          Assert.True(JsonNode.DeepEquals(item["record"], record), $"{item["record"]} versus {record}");
        }
      }
      List<ContentRecord[]> sets = [await api.ReadContentDirectory(root), await api.ReadContentDirectory(root, new(true))];
      api.SetProvider(new MarkdownContent([".md"], false, "filename", "private", "published"));
      sets.Add(await api.ReadContentDirectory(root));
      var directories = JsonSerializer.SerializeToNode(sets, json);
      Assert.True(JsonNode.DeepEquals(expected["directories"], directories), $"{expected["directories"]} versus {directories}");
    }
    finally { dir.Delete(true); }
  }
}
