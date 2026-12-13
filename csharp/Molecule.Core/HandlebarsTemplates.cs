using System.Globalization;
using System.Text.Json;
using HandlebarsDotNet;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class HandlebarsTemplates : ITemplatingProvider
{
  static long counter;
  long instanceCounter;
  readonly bool isolatedCounter;
  readonly Lock gate = new();
  readonly Dictionary<string, TemplateHelper> helpers;
  readonly Dictionary<string, string> partials;
  readonly bool escape;
  readonly Dictionary<string, bool> partialModes = [];
  long version;

  private sealed class CompiledEntry(string source)
  {
    public string Source => source;
    public long Version = -1;
    public Func<JsonElement, string>? Render;
  }

  public HandlebarsTemplates(TemplateOptions? config = null) : this(config, isolatedCounter: false) { }

  internal HandlebarsTemplates(TemplateOptions? config, bool isolatedCounter)
  {
    this.isolatedCounter = isolatedCounter;
    escape = config?.Escape ?? true;
    helpers = config?.Helpers?.ToDictionary() ?? new();
    partials = config?.Partials?.ToDictionary() ?? new();
  }

  public void RegisterHelper(string name, TemplateHelper fn)
  {
    lock (gate)
    {
      helpers[name] = fn;
      version++;
    }
  }

  public void RegisterPartial(string name, string template)
  {
    lock (gate)
    {
      partials[name] = template;
      partialModes.Remove(name);
      version++;
    }
  }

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
    var compiledPartials = new Dictionary<(bool, string), HandlebarsTemplate<object, object>>();
    var local = options?.Helpers != null || options?.Partials != null;
    lock (gate)
    {
      var modes = local ? new Dictionary<string, bool>(partialModes) : partialModes;
      var definitions = new Dictionary<string, string>(partials);
      if (options?.Partials != null)
        foreach (var (name, body) in options.Partials) { definitions[name] = body; modes.Remove(name); }
      foreach (bool encode in new[] { true, false })
      {
        var engine = engines[encode] = Handlebars.Create(new HandlebarsConfiguration
        {
          TextEncoder = new HtmlEncoder(),
          NoEscape = !encode,
          FormatProvider = CultureInfo.InvariantCulture
        });
        var rawWriter = engine.Compile(new StringReader("{{{this}}}"));
        foreach (var (name, fn) in helpers)
          engine.RegisterHelper(name, (context, args) => fn(args.AsEnumerable().ToArray()));
        if (options?.Helpers != null)
          foreach (var (name, fn) in options.Helpers)
            engine.RegisterHelper(name, (context, args) => fn(args.AsEnumerable().ToArray()));
        foreach (var (name, body) in definitions)
        {
          // JS caches each string partial with its first caller's escape mode.
          engine.RegisterTemplate(name, (writer, context, data) =>
          {
            bool selected;
            HandlebarsTemplate<object, object>? partial;
            lock (gate)
            {
              if (!modes.TryGetValue(name, out selected)) modes[name] = selected = encode;
              if (!compiledPartials.TryGetValue((selected, name), out partial))
              {
                partial = engines[selected].Compile(body);
                compiledPartials[(selected, name)] = partial;
              }
            }
            var rendered = partial(context is BindingContext binding ? binding.Value : context!, data!);
            rawWriter(writer, rendered, null);
          });
        }
      }
    }
    var render = engines[mode].Compile(source);
    return data => render(Convert(data));
  }

  public Task<string> Render(string template, JsonElement data, TemplateOptions? options = null) =>
    Task.FromResult(Build(template, options)(data));

  public Task<CompiledTemplate> Compile(string template)
  {
    var id = isolatedCounter ? Interlocked.Increment(ref instanceCounter) : Interlocked.Increment(ref counter);
    return Task.FromResult(new CompiledTemplate("hbs-" + id, template, new CompiledEntry(template)));
  }

  public Task<string> RenderCompiled(CompiledTemplate compiled, JsonElement data)
  {
    if (compiled.Compiled is CompiledEntry entry)
    {
      Func<JsonElement, string>? render;
      long currentVersion;
      lock (gate)
      {
        currentVersion = version;
        render = entry.Version == currentVersion ? entry.Render : null;
      }
      if (render is null)
      {
        render = Build(entry.Source, null);
        lock (gate)
        {
          if (version == currentVersion)
          {
            entry.Render = render;
            entry.Version = currentVersion;
          }
        }
      }
      return Task.FromResult(render(data));
    }
    return Task.FromResult(((Func<JsonElement, string>)compiled.Compiled)(data));
  }
}
