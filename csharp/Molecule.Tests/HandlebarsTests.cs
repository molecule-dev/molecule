using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;

namespace Molecule.Tests;

public class HandlebarsTests
{
  [Fact]
  public async Task PublishedTemplates()
  {
    var rows = JsonSerializer.Deserialize<JsonElement[]>(await Published.Run("handlebars.mjs"))!;
    Assert.Equal(28, rows.Length);
    foreach (var group in rows.GroupBy(r => r.GetProperty("escape").GetBoolean()))
    {
      var provider = new HandlebarsTemplates(new(group.Key, new Dictionary<string, TemplateHelper> { { "upper", a => a[0]!.ToString()!.ToUpperInvariant() } }, new Dictionary<string, string> { { "name", "<i>{{name}}</i>" } }));
      provider.RegisterHelper("decorate", a => $"{a[1]}{a[0]}{a[1]}");
      provider.RegisterPartial("header", "{{> name}}({{count}})");
      foreach (var row in group)
      {
        var source = row.GetProperty("source").GetString()!;
        var data = row.GetProperty("data");
        var compiled = await provider.Compile(source);
        Assert.Equal(row.GetProperty("id").GetString(), compiled.Id);
        Assert.Equal(source, compiled.Source);
        int index = 0;
        foreach (var escape in new bool?[] { null, true, false }) foreach (bool local in new[] { false, true })
        {
          var options = local ? new TemplateOptions(escape, new Dictionary<string, TemplateHelper> { { "upper", a => a[0]!.ToString()!.ToLowerInvariant() } }, new Dictionary<string, string> { { "name", "local {{name}}" } }) : new TemplateOptions(escape);
          var expected = row.GetProperty("results")[index++].GetString(); var got = await provider.Render(source, data, options); Assert.True(expected == got, $"{source} config {group.Key} escape {escape} local {local} expected {expected} got {got}");
        }
        Assert.Equal(row.GetProperty("compiled").GetString(), await provider.RenderCompiled(compiled, data));
        Assert.Equal(row.GetProperty("again").GetString(), await provider.Render(source, data));
      }
    }
  }
}
