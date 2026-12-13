using Molecule.Core;
using Molecule.Core.Delegates;
using System.Globalization;
using System.Text.Json;

namespace Molecule.Tests;

public class HandlebarsTests
{
  [Fact]
  public async Task PublishedTemplates()
  {
    var root = JsonSerializer.Deserialize<JsonElement>(await Published.Run("handlebars.mjs"));
    var rows = root.GetProperty("rows").EnumerateArray().ToArray();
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

    // Helpers & partials registered/overwritten AFTER Compile()
    {
      var after = root.GetProperty("afterCompile");
      var provider = new HandlebarsTemplates();
      var ada = JsonSerializer.SerializeToElement(new { name = "Ada" });

      var helperTpl = await provider.Compile("{{greet name}}");
      provider.RegisterHelper("greet", a => "Hi " + a[0]);
      Assert.Equal(after.GetProperty("firstHelper").GetString(), await provider.RenderCompiled(helperTpl, ada));
      provider.RegisterHelper("greet", a => "Bye " + a[0]);
      Assert.Equal(after.GetProperty("secondHelper").GetString(), await provider.RenderCompiled(helperTpl, ada));

      var partialTpl = await provider.Compile("{{> badge}}");
      provider.RegisterPartial("badge", "[{{name}}]");
      Assert.Equal(after.GetProperty("firstPartial").GetString(), await provider.RenderCompiled(partialTpl, ada));
      provider.RegisterPartial("badge", "({{name}})");
      Assert.Equal(after.GetProperty("secondPartial").GetString(), await provider.RenderCompiled(partialTpl, ada));
    }

    // Reusing CompiledTemplate with multiple data objects
    {
      var reuse = root.GetProperty("reuse");
      var provider = new HandlebarsTemplates();
      var compiled = await provider.Compile("Hello {{name}} #{{count}}");
      var inputs = reuse.GetProperty("inputs").EnumerateArray().ToArray();
      var outputs = reuse.GetProperty("outputs").EnumerateArray().ToArray();
      for (int i = 0; i < inputs.Length; i++)
        Assert.Equal(outputs[i].GetString(), await provider.RenderCompiled(compiled, inputs[i]));
    }

    // Missing partial & syntax errors
    {
      var errors = root.GetProperty("errors");
      var provider = new HandlebarsTemplates();
      var empty = JsonSerializer.SerializeToElement(new { });
      foreach (var label in new[] { "missingPartial", "syntax" })
      {
        var item = errors.GetProperty(label);
        var tpl = item.GetProperty("tpl").GetString()!;
        Assert.Equal(item.GetProperty("renderThrows").GetBoolean(), await Record.ExceptionAsync(() => provider.Render(tpl, empty)) != null);
        var compiled = await provider.Compile(tpl);
        Assert.False(item.GetProperty("compileThrows").GetBoolean());
        Assert.Equal(item.GetProperty("renderCompiledThrows").GetBoolean(), await Record.ExceptionAsync(() => provider.RenderCompiled(compiled, empty)) != null);
      }
    }

    // Partial context, ../ parent context, hash params, {{~name~}}, numeric/bool/empty helper args
    {
      var syntaxData = root.GetProperty("syntaxData");
      var provider = new HandlebarsTemplates(new(
        Helpers: new Dictionary<string, TemplateHelper>
        {
          ["sum"] = a => (Convert.ToDouble(a[0], CultureInfo.InvariantCulture) + Convert.ToDouble(a[1], CultureInfo.InvariantCulture)).ToString(CultureInfo.InvariantCulture),
          ["flag"] = a => Convert.ToBoolean(a[0], CultureInfo.InvariantCulture) ? "YES" : "NO",
          ["ping"] = a => a.Length == 0 ? "pong" : "unexpected",
        },
        Partials: new Dictionary<string, string>
        {
          ["badge"] = "[{{name}}]",
          ["tagged"] = "{{label}}={{count}}",
        }));
      foreach (var entry in root.GetProperty("syntaxFeatures").EnumerateArray())
      {
        var source = entry.GetProperty("source").GetString()!;
        var expected = entry.GetProperty("output").GetString();
        var actual = await provider.Render(source, syntaxData);
        Assert.True(expected == actual, $"{source}: expected \"{expected}\", got \"{actual}\"");
      }
    }

    // TemplatingApi facade wired to HandlebarsTemplates
    {
      var facadeExpected = root.GetProperty("facade");
      var api = new TemplatingApi(new Bonds([]));
      Assert.Equal(facadeExpected.GetProperty("hasBefore").GetBoolean(), api.HasProvider());
      Assert.Equal(facadeExpected.GetProperty("missingError").GetString(), Assert.Throws<InvalidOperationException>(() => api.GetProvider()).Message);
      var provider = new HandlebarsTemplates();
      api.SetProvider(provider);
      Assert.Equal(facadeExpected.GetProperty("hasAfter").GetBoolean(), api.HasProvider());
      Assert.Equal(facadeExpected.GetProperty("sameProvider").GetBoolean(), ReferenceEquals(api.GetProvider(), provider));
      api.RegisterHelper("shout", a => a[0]!.ToString()!.ToUpperInvariant() + "!");
      api.RegisterPartial("tag", "[{{name}}]");
      Assert.Equal(facadeExpected.GetProperty("rendered").GetString(), await api.Render("{{shout name}} {{> tag}}", JsonSerializer.SerializeToElement(new { name = "mol" })));
      var compiled = await api.Compile("{{shout name}}");
      Assert.Equal(facadeExpected.GetProperty("compiledRendered").GetString(), await api.RenderCompiled(compiled, JsonSerializer.SerializeToElement(new { name = "cs" })));
    }
  }
}
