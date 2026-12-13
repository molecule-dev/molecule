using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ContentTests
{
  private static JsonObject ErrorNode(ContentValidationError e, JsonSerializerOptions json)
  {
    var actual = JsonSerializer.SerializeToNode(new { valid = ContentApi.IsContentValidationError(e), e.Message, e.Path, e.Code, e.Reason, e.Line }, json)!.AsObject();
    if (e.Line == null) actual.Remove("line");
    return actual;
  }

  [Fact]
  public async Task PublishedMarkdownRecordsAndValidation()
  {
    var dir = Directory.CreateTempSubdirectory("content-");
    try
    {
      var basePath = dir.FullName;
      var main = dir.CreateSubdirectory("main");
      var root = main.FullName;
      var nested = main.CreateSubdirectory("nested");
      var custom = dir.CreateSubdirectory("custom");
      var dup = dir.CreateSubdirectory("dup");
      await File.WriteAllTextAsync(Path.Combine(root, "First.md"), "---\nslug: special\ndate: 2020-04-04\ntitle: First\n---\n\n# First");
      await File.WriteAllTextAsync(Path.Combine(root, "draft.md"), "---\ndraft: true\n---\nDraft");
      await File.WriteAllTextAsync(Path.Combine(root, "ignore.txt"), "skipped");
      await File.WriteAllTextAsync(Path.Combine(nested.FullName, "second.markdown"), "---\ndate: 2022-01-01\n---\nLatest");
      await File.WriteAllTextAsync(Path.Combine(custom.FullName, "Alpha.md"), "---\nslug: ignored\nprivate: false\npublished: 2025-05-01\ntitle: Alpha\n---\nAlpha body");
      await File.WriteAllTextAsync(Path.Combine(custom.FullName, "Beta.md"), "---\nprivate: true\npublished: 2026-01-10\ntitle: Beta\n---\nBeta body");
      await File.WriteAllTextAsync(Path.Combine(custom.FullName, "Gamma.md"), "---\npublished: \"2024\"\n---\nGamma body");
      await File.WriteAllTextAsync(Path.Combine(dup.FullName, "a.md"), "---\nslug: same\n---\nA");
      await File.WriteAllTextAsync(Path.Combine(dup.FullName, "b.md"), "---\nslug: same\n---\nB");

      var expected = JsonNode.Parse(await Published.Run("content.mjs", basePath))!;
      var api = new ContentApi(new Bonds([]));
      var provider = new MarkdownContent();
      List<object> result = [api.HasProvider(), Assert.Throws<InvalidOperationException>(api.GetProvider).Message];
      api.SetProvider(provider);
      result.AddRange([ReferenceEquals(provider, api.GetProvider()), api.HasProvider(), provider.Name]);
      Assert.True(JsonNode.DeepEquals(expected["result"], JsonSerializer.SerializeToNode(result)));

      var cases = expected["cases"]!.AsArray();
      Assert.Equal(32, cases.Count);
      var json = JsonSerializerOptions.Web;
      foreach (var item in cases)
      {
        var input = item!["input"]!.Deserialize<ContentSource>(json)!;
        var options = item["options"]!.Deserialize<ContentReadOptions>(json);
        if (item["error"] != null)
        {
          var e = Assert.Throws<ContentValidationError>(() => api.ParseContent(input, options));
          var actual = ErrorNode(e, json);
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

      // Invalid YAML syntax & line parity
      var yamlErrors = expected["yamlErrors"]!.AsArray();
      Assert.Equal(5, yamlErrors.Count);
      foreach (var item in yamlErrors)
      {
        var input = item!["input"]!.Deserialize<ContentSource>(json)!;
        var exp = item["error"]!.AsObject();
        var e = Assert.Throws<ContentValidationError>(() => api.ParseContent(input));
        var actual = ErrorNode(e, json);
        if (item["exact"]!.GetValue<bool>())
        {
          Assert.True(JsonNode.DeepEquals(exp, actual), $"{exp} versus {actual}");
        }
        else
        {
          Assert.True(ContentApi.IsContentValidationError(e));
          Assert.Equal(exp["code"]!.ToString(), e.Code);
          Assert.Equal(exp["path"]!.ToString(), e.Path);
          Assert.Equal(exp["line"]!.GetValue<int>(), e.Line);
          Assert.StartsWith("front matter is not valid YAML: ", e.Reason, StringComparison.Ordinal);
          Assert.StartsWith($"{e.Path}:{e.Line}: front matter is not valid YAML: ", e.Message, StringComparison.Ordinal);
        }
      }

      // SlugRegex parity
      foreach (var check in expected["slugChecks"]!.AsArray())
      {
        var value = check!["value"]!.ToString();
        Assert.Equal(check["matches"]!.GetValue<bool>(), MarkdownContent.SlugRegex.IsMatch(value));
      }

      List<ContentRecord[]> sets = [await api.ReadContentDirectory(root), await api.ReadContentDirectory(root, new(true))];
      api.SetProvider(new MarkdownContent([".md"], false, "filename", "private", "published"));
      sets.Add(await api.ReadContentDirectory(root));
      var directories = JsonSerializer.SerializeToNode(sets, json);
      Assert.True(JsonNode.DeepEquals(expected["directories"], directories), $"{expected["directories"]} versus {directories}");

      // Custom draftField / dateField directory and parse errors
      List<ContentRecord[]> customSets = [await api.ReadContentDirectory(custom.FullName), await api.ReadContentDirectory(custom.FullName, new(true))];
      Assert.True(JsonNode.DeepEquals(expected["customDirectories"], JsonSerializer.SerializeToNode(customSets, json)));
      foreach (var item in expected["customParseErrors"]!.AsArray())
      {
        var input = item!["input"]!.Deserialize<ContentSource>(json)!;
        var e = Assert.Throws<ContentValidationError>(() => api.ParseContent(input));
        var actual = ErrorNode(e, json);
        Assert.True(JsonNode.DeepEquals(item["error"], actual), $"{item["error"]} versus {actual}");
      }

      // Duplicate slugs, missing directory, and file-path (non-directory) errors
      api.SetProvider(provider);
      var dirErrors = expected["dirErrors"]!.AsObject();
      foreach (var (label, target) in new[] { ("duplicate", dup.FullName), ("missing", Path.Combine(basePath, "does-not-exist")), ("notDir", Path.Combine(root, "First.md")) })
      {
        var e = await Assert.ThrowsAsync<ContentValidationError>(() => api.ReadContentDirectory(target));
        var actual = ErrorNode(e, json);
        Assert.True(JsonNode.DeepEquals(dirErrors[label], actual), $"{label}: {dirErrors[label]} versus {actual}");
      }
    }
    finally { dir.Delete(true); }
  }
}
