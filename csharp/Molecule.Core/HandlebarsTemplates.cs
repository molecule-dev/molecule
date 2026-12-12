using HandlebarsDotNet;
using Molecule.Core.Delegates;
using System.Text.Json;

namespace Molecule.Core;

public sealed class HandlebarsTemplates : ITemplatingProvider
{
  static long counter;
  readonly Lock gate = new();
  readonly Dictionary<string, TemplateHelper> helpers;
  readonly Dictionary<string, string> partials;
  readonly bool escape;
  readonly Dictionary<string, bool> partialModes = [];
  public HandlebarsTemplates(TemplateOptions? config = null)
  {
    escape = config?.Escape ?? true;
    helpers = config?.Helpers?.ToDictionary() ?? new();
    partials = config?.Partials?.ToDictionary() ?? new();
  }
  public void RegisterHelper(string name, TemplateHelper fn) { lock (gate) helpers[name] = fn; }
  public void RegisterPartial(string name, string template) { lock (gate) { partials[name] = template; partialModes.Remove(name); } }
  static object? Convert(JsonElement item) => item.ValueKind switch
  {
    JsonValueKind.Object => item.EnumerateObject().ToDictionary(p => p.Name, p => Convert(p.Value)),
    JsonValueKind.Array => item.EnumerateArray().Select(Convert).ToArray(),
    JsonValueKind.String => item.GetString(),
    JsonValueKind.Number => item.GetDouble(),
    JsonValueKind.True => true,
    JsonValueKind.False => false,
    _ => null
  };
  Func<JsonElement, string> Build(string source, TemplateOptions? options)
  {
    bool mode = options?.Escape ?? escape;
    var engines = new Dictionary<bool, IHandlebars>();
    var local = options?.Helpers != null || options?.Partials != null;
    lock (gate)
    {
      var modes = local ? new Dictionary<string, bool>(partialModes) : partialModes;
      var definitions = new Dictionary<string, string>(partials);
      if (options?.Partials != null) foreach (var (name, body) in options.Partials) { definitions[name] = body; modes.Remove(name); }
      foreach (bool encode in new[] { true, false })
      {
        var engine = engines[encode] = Handlebars.Create(new HandlebarsConfiguration { TextEncoder = new HtmlEncoder(), NoEscape = !encode });
        foreach (var (name, fn) in helpers) engine.RegisterHelper(name, (context, args) => fn(args.AsEnumerable().ToArray()));
        if (options?.Helpers != null) foreach (var (name, fn) in options.Helpers) engine.RegisterHelper(name, (context, args) => fn(args.AsEnumerable().ToArray()));
        foreach (var (name, body) in definitions)
        {
          // JS caches each string partial with its first caller's escape mode.
          engine.RegisterTemplate(name, (writer, context, data) =>
          {
            bool selected;
            lock (gate)
            {
              if (!modes.TryGetValue(name, out selected)) modes[name] = selected = encode;
            }
            var rendered = engines[selected].Compile(body)(context is BindingContext binding ? binding.Value : context, data);
            engine.Compile(new StringReader("{{{this}}}"))(writer, rendered, null);
          });
        }
      }
    }
    var render = engines[mode].Compile(source);
    return data => render(Convert(data));
  }
  public Task<string> Render(string template, JsonElement data, TemplateOptions? options = null) => Task.FromResult(Build(template, options)(data));
  public Task<CompiledTemplate> Compile(string template) => Task.FromResult(new CompiledTemplate("hbs-" + Interlocked.Increment(ref counter), template, Build(template, null)));
  public Task<string> RenderCompiled(CompiledTemplate compiled, JsonElement data) => Task.FromResult(((Func<JsonElement, string>)compiled.Compiled)(data));
}
