using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record LocaleConfig(string Code, string Name, string? NativeName = null, string? Direction = null);
public interface ITranslator
{
  string GetLocale();
  void SetLocale(string locale);
  LocaleConfig[] GetLocales();
  void AddLocale(LocaleConfig config);
  void AddTranslations(string locale, JsonObject data, string? scope = null);
  bool Exists(string key);
  string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null);
  string GetDirection();
}

public sealed class SimpleTranslator : ITranslator
{
  private readonly Dictionary<string, LocaleConfig> locales = [];
  private readonly Dictionary<string, JsonObject> translations = [];
  private string current;
  public SimpleTranslator(string defaultLocale = "en")
  {
    current = defaultLocale;
    AddLocale(new(current, current));
  }
  public string GetLocale() { lock (locales) return current; }
  internal string? Lookup(string code, string key) { lock (locales) return GetNestedValue(translations.GetValueOrDefault(code), key); }
  internal void Replace(LocaleConfig config) { lock (locales) { AddLocale(config); translations[config.Code] = new(); } }
  public void SetLocale(string locale)
  {
    lock (locales)
    {
      if (!translations.ContainsKey(locale)) throw new InvalidOperationException($"Locale \"{locale}\" not found");
      current = locale;
    }
  }
  public LocaleConfig[] GetLocales() { lock (locales) return [.. locales.Values]; }
  public void AddLocale(LocaleConfig config)
  {
    lock (locales)
    {
      locales[config.Code] = config;
      translations.TryAdd(config.Code, new());
    }
  }
  public string GetDirection() => GetLocale().Split('-')[0] is "ar" or "he" or "fa" or "ur" or "ps" or "sd" or "yi" ? "rtl" : "ltr";
  private static void Merge(JsonObject target, JsonObject source)
  {
    foreach (var (key, value) in source)
    {
      if (key is "__proto__" or "constructor" or "prototype") continue;
      if (value is JsonObject nested)
      {
        if (target[key] is not JsonObject) target[key] = new JsonObject();
        Merge(target[key]!.AsObject(), nested);
      }
      else target[key] = value?.DeepClone();
    }
  }
  public void AddTranslations(string locale, JsonObject data, string? scope = null)
  {
    lock (locales)
    {
      if (!locales.ContainsKey(locale)) AddLocale(new(locale, locale));
      Merge(translations[locale], string.IsNullOrEmpty(scope) ? data : new JsonObject { [scope] = data.DeepClone() });
    }
  }
  public static string? GetNestedValue(JsonObject? root, string key)
  {
    if (root?[key]?.GetValueKind() == JsonValueKind.String) return root[key]!.ToString();
    JsonNode? value = root;
    foreach (var part in key.Split('.')) value = (value as JsonObject)?[part];
    return value?.GetValueKind() == JsonValueKind.String ? value.ToString() : null;
  }
  public bool Exists(string key) { lock (locales) return GetNestedValue(translations[current], key) != null; }
  public static string Interpolate(string text, IReadOnlyDictionary<string, string> values) => Regex.Replace(text, @"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}", match => values.GetValueOrDefault(match.Groups[1].Value) ?? "{{" + match.Groups[1].Value + "}}");
  public string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null)
  {
    lock (locales)
    {
      var selected = string.IsNullOrEmpty(locale) ? current : locale;
      var text = GetNestedValue(translations.GetValueOrDefault(selected), key) ?? GetNestedValue(translations.GetValueOrDefault("en"), key) ?? defaultValue ?? key;
      return values == null ? text : Interpolate(text, values);
    }
  }
}
public sealed class Translation(Bonds bonds)
{
  private readonly object gate = new();
  public bool HasProvider() => bonds.IsBonded("i18n");
  public void SetProvider(ITranslator provider) => bonds.Bond("i18n", provider);
  public ITranslator GetProvider()
  {
    lock (gate)
    {
      if (bonds.Get<ITranslator>("i18n") is { } provider) return provider;
      var created = new SimpleTranslator();
      SetProvider(created);
      return created;
    }
  }
  public string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null) =>
    bonds.Get<ITranslator>("i18n")?.T(key, values, defaultValue, locale) ?? (values == null ? defaultValue ?? key : SimpleTranslator.Interpolate(defaultValue ?? key, values));
  public void RegisterLocaleModule(string package)
  {
    foreach (var (locale, dictionary) in Locales.Load(package))
      GetProvider().AddTranslations(locale == "zhTW" ? "zh-TW" : locale, JsonSerializer.SerializeToNode(dictionary.Messages)!.AsObject());
  }
}
