using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Utilities;

namespace Molecule.Tests;

public sealed class UtilityContracts
{
  private static async Task<JsonNode> Reference() => JsonNode.Parse(await Published.Run("utilities.mjs"))!;
  private static void Compare(JsonNode? reference, object actual) => Assert.True(JsonNode.DeepEquals(reference, JsonSerializer.SerializeToNode(actual)), $"Expected {reference}, got {JsonSerializer.Serialize(actual)}");

  [Fact]
  public async Task PublishedStateLifecycle()
  {
    var expected = (await Reference())["staging"]!;
    var root = Directory.CreateTempSubdirectory();
    try
    {
      var state = new StagingState(root.FullName);
      Assert.Equal(expected["path"]!.ToString(), state.StatePath[root.FullName.Length..]);
      Compare(expected["initial"], await state.LoadState());
      await state.SaveState(await state.LoadState());
      await File.WriteAllTextAsync(state.StatePath, "[invalid");
      Compare(expected["corrupt"], await state.LoadState());
      await state.AddEnvironment(JsonNode.Parse("""{"slug":"demo","ports":{"api":8001,"db":8003}}""")!.AsObject());
      await state.AddEnvironment(JsonNode.Parse("""{"slug":"qa","ports":{"app":8005},"branch":"test/é&<>"}""")!.AsObject());
      Assert.Equal(expected["raw"]!.ToString(), await File.ReadAllTextAsync(state.StatePath));
      Compare(expected["list"], await state.ListEnvironments());
      Compare(expected["get"], (await state.GetEnvironment("qa"))!);
      var (api, app, db) = await state.AllocatePort(8000, 8006);
      Compare(expected["ports"], new { api, app, db });
      var error = await Assert.ThrowsAsync<InvalidOperationException>(() => state.AllocatePort(8001, 8005));
      Assert.Equal(expected["error"]!.ToString(), error.Message);
      await state.RemoveEnvironment("demo");
      Compare(expected["final"], await state.LoadState());
    }
    finally { root.Delete(true); }
  }

  private sealed class Schema : ISchema<string>
  {
    public string Parse(object? data) => ((string)data!).Trim();
    public ParseResult<string> SafeParse(object? data) => data is string s ? new(true, s.Trim(), []) : new(false, null, [new(["user", "0", "id"], "missing"), new([], "invalid")]);
  }
  [Fact]
  public async Task PublishedValidation()
  {
    var expected = await Reference();
    var cases = expected["validation"]!.AsArray();
    Assert.Equal(266, cases.Count);
    int changes = 0;
    foreach (var test in cases)
    {
      var value = test![0]!.ToString();
      Assert.Equal(test[1]!.GetValue<bool>(), Validation.IsEmail(value));
      Assert.Equal(test[2]!.GetValue<bool>(), Validation.IsEmail(value, true));
      bool baseline = test[3]!.GetValue<bool>(), workspace = test[4]!.GetValue<bool>();
      bool actual = Validation.IsUuid(value);
      Assert.Equal(workspace, actual);
      if (baseline != workspace)
      {
        Assert.False(baseline);
        Assert.True(actual);
        Assert.Matches(@"^00112233-0000-[678]123-[089AB]abc-112233445566$", value);
        changes++;
      }
      else Assert.Equal(baseline, actual);
    }
    Assert.Equal(15, changes);
    var schema = new Schema();
    var error = Assert.Throws<ArgumentException>(() => Validation.GetValidProps("input", schema, null));
    Compare(expected["props"], new object?[] { Validation.GetValidProps("input", schema, " ok "), Validation.Validate(schema, " yes "), Validation.SafeParse(schema, " value ").Data, Validation.SafeParse(schema, null).Success, error.Message });
  }

  [Fact]
  public async Task PublishedSlugCandidates()
  {
    var expected = await Reference();
    Assert.Equal(135, expected["slugs"]!.AsArray().Count);
    foreach (var test in expected["slugs"]!.AsArray())
      Assert.Equal(test![3]!.ToString(), Slugs.Slugify(test[0]!.ToString(), new(test[1]!.ToString(), test[2]!.GetValue<int>())));
    static string Normalize(string s) => Regex.Replace(Regex.Replace(s, "-[a-z0-9]{12}$", "-LONG"), "-[a-z0-9]{6}$", "-SHORT");
    foreach (var test in expected["attempts"]!.AsArray())
    {
      var always = test![0]!.GetValue<bool>();
      var limit = test[1]!.GetValue<int>();
      List<string> trace = [];
      string result;
      try
      {
        result = Normalize(await Slugs.UniqueSlug("🌸", candidate => { trace.Add(Normalize(candidate)); return Task.FromResult(trace.Count <= limit); }, new(MaxNumbered: 4, AlwaysSuffix: always, Fallback: "post")));
      }
      catch (InvalidOperationException e) { result = e.Message; }
      Compare(test, new object[] { always, limit, trace, result });
    }
    List<object[]> queries = [];
    var slug = await Slugs.UniqueSlugInTable("posts", "slug", "Hello!", (table, field, value) =>
    {
      queries.Add([table, new[] { new { field, @operator = "=", value } }]);
      return Task.FromResult<Slugs.Row?>(new(queries.Count == 1 ? "other" : "mine"));
    }, new(ExcludeId: "mine"));
    Compare(expected["queries"], queries);
    Assert.Equal(expected["table"]!.ToString(), slug);
  }
}
