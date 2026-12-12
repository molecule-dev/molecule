using System.Globalization;
using System.Text.Json.Nodes;

namespace Molecule.Core;

// The simple provider has different English fallback and direction rules from the unbonded core.
public sealed class LocaleTranslator : ITranslator
{
  readonly Dictionary<string, LocaleConfig> locales = [];
  readonly SimpleTranslator storage = new();
  readonly Lock gate = new();
  string current;
  public LocaleTranslator(string initial = "en", IEnumerable<LocaleConfig>? configs = null)
  {
    current = initial;
    foreach (var item in configs ?? []) AddLocale(item);
    if (!locales.ContainsKey("en")) AddLocale(new("en", "English", Direction: "ltr"));
  }
  public string GetLocale() { lock (gate) return current; }
  public void SetLocale(string locale)
  {
    lock (gate)
    {
      if (!locales.ContainsKey(locale)) throw new InvalidOperationException($"Locale \"{locale}\" not found");
      current = locale;
    }
  }
  public LocaleConfig[] GetLocales() { lock (gate) return [.. locales.Values]; }
  public string GetDirection() { lock (gate) return locales.GetValueOrDefault(current)?.Direction ?? "ltr"; }
  public void AddLocale(LocaleConfig config)
  {
    lock (gate)
    {
      locales[config.Code] = config; storage.Replace(config);
    }
  }
  public void AddTranslations(string locale, JsonObject data, string? scope = null)
  {
    lock (gate)
    {
      if (!locales.ContainsKey(locale)) AddLocale(new(locale, locale));
      storage.AddTranslations(locale, data, scope);
    }
  }
  public bool Exists(string key) { lock (gate) return storage.Lookup(current, key) != null || storage.Lookup("en", key) != null; }
  public string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null) => Translate(key, null, values, defaultValue, locale);
  public string Translate(string key, double? count, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null)
  {
    lock (gate)
    {
      var language = locale ?? current;
      string? Lookup(string code)
      {
        if (count is { } n)
        {
          var form = storage.Lookup(code, key + "_" + CardinalRules.Select(language, n));
          if (!string.IsNullOrEmpty(form)) return form;
          if (storage.Lookup(code, key + "_other") is { } other) return other;
        }
        return storage.Lookup(code, key);
      }
      var template = Lookup(language) ?? Lookup("en") ?? defaultValue ?? key;
      if (count is { } number)
      {
        var arguments = new Dictionary<string, string> { { "count", number.ToString(CultureInfo.InvariantCulture) } };
        if (values != null) foreach (var pair in values) arguments[pair.Key] = pair.Value;
        return SimpleTranslator.Interpolate(template, arguments);
      }
      return values == null ? template : SimpleTranslator.Interpolate(template, values);
    }
  }
}
