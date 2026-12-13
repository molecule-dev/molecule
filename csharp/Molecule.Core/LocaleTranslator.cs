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
    foreach (var item in configs ?? [])
      AddLocale(item with { Translations = item.Translations ?? new JsonObject() });
    if (!locales.ContainsKey("en"))
      AddLocale(new("en", "English", Direction: "ltr", Translations: new JsonObject()));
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
  public LocaleConfig[] GetLocales()
  {
    lock (gate)
      return [.. locales.Values.Select(c => c.Translations == null ? c : c with { Translations = storage.Snapshot(c.Code) })];
  }
  public string GetDirection() { lock (gate) return locales.GetValueOrDefault(current)?.Direction ?? "ltr"; }
  public void AddLocale(LocaleConfig config)
  {
    lock (gate)
    {
      locales[config.Code] = config;
      storage.Replace(config);
      if (config.Translations is { } initial) storage.AddTranslations(config.Code, initial);
    }
  }
  public void AddTranslations(string locale, JsonObject data, string? scope = null)
  {
    lock (gate)
    {
      if (!locales.ContainsKey(locale))
        AddLocale(new(locale, locale, Translations: new JsonObject()));
      else if (locales[locale].Translations == null)
        locales[locale] = locales[locale] with { Translations = new JsonObject() };
      storage.AddTranslations(locale, data, scope);
    }
  }
  public bool Exists(string key) { lock (gate) return storage.Lookup(current, key) != null || storage.Lookup("en", key) != null; }
  public string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null) => Translate(key, null, values, defaultValue, locale);
  public string T(string key, IReadOnlyDictionary<string, object?>? values, string? defaultValue = null, string? locale = null, double? count = null) => Translate(key, count, values, defaultValue, locale);
  public string T(string key, TranslateOptions options) => Translate(key, options.Count, (IReadOnlyDictionary<string, object?>?)null, options.DefaultValue, options.Locale);
  public string T(string key, IReadOnlyDictionary<string, object?>? values, TranslateOptions options) => Translate(key, options.Count, values, options.DefaultValue, options.Locale);
  public string Translate(string key, double? count, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null) =>
    Translate(key, count, values == null ? null : values.ToDictionary(p => p.Key, p => (object?)p.Value), defaultValue, locale);
  public string Translate(string key, double? count, IReadOnlyDictionary<string, object?>? values, string? defaultValue = null, string? locale = null)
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
        var arguments = new Dictionary<string, object?> { { "count", number } };
        if (values != null) foreach (var pair in values) arguments[pair.Key] = pair.Value;
        return SimpleTranslator.Interpolate(template, arguments);
      }
      return values == null ? template : SimpleTranslator.Interpolate(template, values);
    }
  }
  public string FormatNumber(double value, NumberFormatOptions? options = null) =>
    IntlFormat.FormatNumber(GetLocale(), value, options);
  public string FormatDate(object? value, DateFormatOptions? options = null) =>
    IntlFormat.FormatDate(GetLocale(), value, options, v => FormatRelativeTime(v));
  public string FormatRelativeTime(object? value, RelativeTimeFormatOptions? options = null) =>
    IntlFormat.FormatRelativeTime(GetLocale(), value, options?.Unit, preciseThresholds: true);
  public string FormatList(IEnumerable<string> values, ListFormatOptions? options = null) =>
    IntlFormat.FormatList(GetLocale(), values, options?.Type);
}
