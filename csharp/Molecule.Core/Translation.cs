using System.Collections.Concurrent;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record LocaleConfig(string Code, string Name, string? NativeName = null, string? Direction = null, JsonObject? Translations = null);

public sealed record NumberFormatOptions(
  string? Style = null,
  string? Currency = null,
  int? MinimumFractionDigits = null,
  int? MaximumFractionDigits = null,
  bool? UseGrouping = null,
  string? Unit = null);

public sealed record DateFormatOptions(
  string? DateStyle = null,
  string? TimeStyle = null,
  string? Format = null,
  bool Relative = false);

public sealed record RelativeTimeFormatOptions(string? Unit = null);

public sealed record ListFormatOptions(string? Type = null);

public sealed record TranslateOptions(string? DefaultValue = null, double? Count = null, string? Locale = null);

public interface ITranslator
{
  string GetLocale();
  void SetLocale(string locale);
  LocaleConfig[] GetLocales();
  void AddLocale(LocaleConfig config);
  void AddTranslations(string locale, JsonObject data, string? scope = null);
  bool Exists(string key);
  string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null);
  string T(string key, IReadOnlyDictionary<string, object?>? values, string? defaultValue = null, string? locale = null, double? count = null)
    => T(key, SimpleTranslator.ToStringDictionary(values), defaultValue, locale);
  string T(string key, TranslateOptions options)
    => T(key, (IReadOnlyDictionary<string, object?>?)null, options.DefaultValue, options.Locale, options.Count);
  string T(string key, IReadOnlyDictionary<string, object?>? values, TranslateOptions options)
    => T(key, values, options.DefaultValue, options.Locale, options.Count);
  string FormatNumber(double value, NumberFormatOptions? options = null)
    => IntlFormat.FormatNumber(GetLocale(), value, options);
  string FormatDate(object? value, DateFormatOptions? options = null)
    => IntlFormat.FormatDate(GetLocale(), value, options, v => FormatRelativeTime(v));
  string FormatRelativeTime(object? value, RelativeTimeFormatOptions? options = null)
    => IntlFormat.FormatRelativeTime(GetLocale(), value, options?.Unit, preciseThresholds: false);
  string FormatList(IEnumerable<string> values, ListFormatOptions? options = null)
    => IntlFormat.FormatList(GetLocale(), values, options?.Type);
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
  internal JsonObject Snapshot(string code) { lock (locales) return translations.TryGetValue(code, out var map) ? (JsonObject)map.DeepClone() : new(); }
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
  internal static string FormatInterpolationValue(object value) => value switch
  {
    string text => text,
    bool boolean => boolean ? "true" : "false",
    DateTimeOffset dto => IntlFormat.FormatLocalDate(dto),
    DateTime dt => IntlFormat.FormatLocalDate(dt),
    double d => double.IsNaN(d) ? "NaN" : double.IsPositiveInfinity(d) ? "Infinity" : double.IsNegativeInfinity(d) ? "-Infinity" : d == 0 ? "0" : d.ToString(CultureInfo.InvariantCulture),
    float f => float.IsNaN(f) ? "NaN" : float.IsPositiveInfinity(f) ? "Infinity" : float.IsNegativeInfinity(f) ? "-Infinity" : f == 0 ? "0" : f.ToString(CultureInfo.InvariantCulture),
    IFormattable formattable => formattable.ToString(null, CultureInfo.InvariantCulture),
    _ => value.ToString() ?? ""
  };
  internal static IReadOnlyDictionary<string, string>? ToStringDictionary(IReadOnlyDictionary<string, object?>? values)
  {
    if (values == null) return null;
    var converted = new Dictionary<string, string>(values.Count);
    foreach (var (k, v) in values)
      if (v != null) converted[k] = FormatInterpolationValue(v);
    return converted;
  }
  public static string Interpolate(string text, IReadOnlyDictionary<string, string> values) =>
    Regex.Replace(text, @"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}", match => values.GetValueOrDefault(match.Groups[1].Value) ?? "{{" + match.Groups[1].Value + "}}");
  public static string Interpolate(string text, IReadOnlyDictionary<string, object?> values) =>
    Regex.Replace(text, @"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}", match =>
    {
      var key = match.Groups[1].Value;
      return values.TryGetValue(key, out var val) && val is not null ? FormatInterpolationValue(val) : "{{" + key + "}}";
    });
  public string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null)
  {
    lock (locales)
    {
      var selected = string.IsNullOrEmpty(locale) ? current : locale;
      var text = GetNestedValue(translations.GetValueOrDefault(selected), key) ?? GetNestedValue(translations.GetValueOrDefault("en"), key) ?? defaultValue ?? key;
      return values == null ? text : Interpolate(text, values);
    }
  }
  public string T(string key, IReadOnlyDictionary<string, object?>? values, string? defaultValue = null, string? locale = null, double? count = null)
  {
    lock (locales)
    {
      var selected = string.IsNullOrEmpty(locale) ? current : locale;
      var text = GetNestedValue(translations.GetValueOrDefault(selected), key) ?? GetNestedValue(translations.GetValueOrDefault("en"), key) ?? defaultValue ?? key;
      return values == null ? text : Interpolate(text, values);
    }
  }
  public string T(string key, TranslateOptions options) =>
    T(key, (IReadOnlyDictionary<string, object?>?)null, options.DefaultValue, options.Locale, options.Count);
  public string T(string key, IReadOnlyDictionary<string, object?>? values, TranslateOptions options) =>
    T(key, values, options.DefaultValue, options.Locale, options.Count);
  public string FormatNumber(double value, NumberFormatOptions? options = null) =>
    IntlFormat.FormatNumber(GetLocale(), value, options);
  public string FormatDate(object? value, DateFormatOptions? options = null) =>
    IntlFormat.FormatDate(GetLocale(), value, options, v => FormatRelativeTime(v));
  public string FormatRelativeTime(object? value, RelativeTimeFormatOptions? options = null) =>
    IntlFormat.FormatRelativeTime(GetLocale(), value, options?.Unit, preciseThresholds: false);
  public string FormatList(IEnumerable<string> values, ListFormatOptions? options = null) =>
    IntlFormat.FormatList(GetLocale(), values, options?.Type);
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
  public string GetLocale() => GetProvider().GetLocale();
  public void SetLocale(string locale) => GetProvider().SetLocale(locale);
  public void AddLocale(LocaleConfig config) => GetProvider().AddLocale(config);
  public void AddTranslations(string locale, JsonObject data, string? scope = null) => GetProvider().AddTranslations(locale, data, scope);
  public string T(string key, IReadOnlyDictionary<string, string>? values = null, string? defaultValue = null, string? locale = null) =>
    bonds.Get<ITranslator>("i18n")?.T(key, values, defaultValue, locale) ?? (values == null ? defaultValue ?? key : SimpleTranslator.Interpolate(defaultValue ?? key, values));
  public string T(string key, IReadOnlyDictionary<string, object?>? values, string? defaultValue = null, string? locale = null, double? count = null) =>
    bonds.Get<ITranslator>("i18n")?.T(key, values, defaultValue, locale, count) ?? (values == null ? defaultValue ?? key : SimpleTranslator.Interpolate(defaultValue ?? key, values));
  public string T(string key, TranslateOptions options) =>
    T(key, (IReadOnlyDictionary<string, object?>?)null, options.DefaultValue, options.Locale, options.Count);
  public string T(string key, IReadOnlyDictionary<string, object?>? values, TranslateOptions options) =>
    T(key, values, options.DefaultValue, options.Locale, options.Count);
  public string FormatNumber(double value, NumberFormatOptions? options = null) => GetProvider().FormatNumber(value, options);
  public string FormatDate(object? value, DateFormatOptions? options = null) => GetProvider().FormatDate(value, options);
  public string FormatRelativeTime(object? value, RelativeTimeFormatOptions? options = null) => GetProvider().FormatRelativeTime(value, options);
  public string FormatList(IEnumerable<string> values, ListFormatOptions? options = null) => GetProvider().FormatList(values, options);
  public static string GetPluralForm(double count, string? locale = null) => CardinalRules.Select(locale ?? "en", count);
  public void RegisterLocaleModule(string package)
  {
    foreach (var (locale, dictionary) in Locales.Load(package))
      GetProvider().AddTranslations(locale == "zhTW" ? "zh-TW" : locale, JsonSerializer.SerializeToNode(dictionary.Messages)!.AsObject());
  }
}

internal static class IntlFormat
{
  private const double MaxJsDateMs = 8_640_000_000_000_000d;
  private const int UBufferOverflowError = 15;
  private const int UDispCtxCapitalizationNone = 256;

  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate nint UnumfOpen(ushort[] skeleton, int skeletonLen, byte[] locale, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate nint UnumfOpenResult(ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UnumfFormatDouble(nint formatter, double value, nint result, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate int UnumfResultToString(nint result, ushort[] buffer, int capacity, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UnumfClose(nint formatter);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UnumfCloseResult(nint result);

  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate nint UdatOpen(int timeStyle, int dateStyle, byte[] locale, ushort[]? tzId, int tzIdLen, ushort[]? pattern, int patternLen, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate int UdatFormat(nint format, double date, ushort[] result, int resultLen, nint position, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UdatClose(nint format);

  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate nint UdatpgOpen(byte[] locale, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate int UdatpgGetBestPattern(nint dtpg, ushort[] skeleton, int length, ushort[] bestPattern, int capacity, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UdatpgClose(nint dtpg);

  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate nint UrelOpen(byte[] locale, nint nfToAdopt, int width, int capitalizationContext, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate int UrelFormat(nint fmt, double offset, int unit, ushort[] result, int capacity, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UrelClose(nint fmt);

  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate nint UlistOpen(byte[] locale, int type, int width, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate int UlistFormat(nint fmt, nint[] strings, int[] stringLengths, int stringCount, ushort[] result, int capacity, ref int status);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  private delegate void UlistClose(nint fmt);

  private sealed class IcuApi
  {
    public required UnumfOpen UnumfOpen { get; init; }
    public required UnumfOpenResult UnumfOpenResult { get; init; }
    public required UnumfFormatDouble UnumfFormatDouble { get; init; }
    public required UnumfResultToString UnumfResultToString { get; init; }
    public required UnumfClose UnumfClose { get; init; }
    public required UnumfCloseResult UnumfCloseResult { get; init; }
    public required UdatOpen UdatOpen { get; init; }
    public required UdatFormat UdatFormat { get; init; }
    public required UdatClose UdatClose { get; init; }
    public required UdatpgOpen UdatpgOpen { get; init; }
    public required UdatpgGetBestPattern UdatpgGetBestPattern { get; init; }
    public required UdatpgClose UdatpgClose { get; init; }
    public required UrelOpen UrelOpen { get; init; }
    public required UrelFormat UrelFormat { get; init; }
    public required UrelClose UrelClose { get; init; }
    public required UlistOpen UlistOpen { get; init; }
    public required UlistFormat UlistFormat { get; init; }
    public required UlistClose UlistClose { get; init; }
  }

  private static readonly Lazy<IcuApi?> Icu = new(LoadIcu);
  private static readonly ConcurrentDictionary<string, ushort[]> DatePatternCache = new(StringComparer.Ordinal);

  private static IcuApi? LoadIcu()
  {
    List<string> candidates = [];
    for (int v = 80; v >= 64; v--) candidates.Add($"libicui18n.so.{v}");
    candidates.AddRange(["libicui18n.so", "libicui18n.dylib", "libicucore.dylib", "icu.dll", "icuin.dll"]);
    foreach (var name in candidates)
    {
      if (!NativeLibrary.TryLoad(name, out var handle)) continue;
      var suffix = FindSuffix(handle);
      if (suffix == null) continue;
      try
      {
        T Bind<T>(string symbol) where T : Delegate
        {
          var ptr = NativeLibrary.GetExport(handle, symbol + suffix);
          return Marshal.GetDelegateForFunctionPointer<T>(ptr);
        }
        return new IcuApi
        {
          UnumfOpen = Bind<UnumfOpen>("unumf_openForSkeletonAndLocale"),
          UnumfOpenResult = Bind<UnumfOpenResult>("unumf_openResult"),
          UnumfFormatDouble = Bind<UnumfFormatDouble>("unumf_formatDouble"),
          UnumfResultToString = Bind<UnumfResultToString>("unumf_resultToString"),
          UnumfClose = Bind<UnumfClose>("unumf_close"),
          UnumfCloseResult = Bind<UnumfCloseResult>("unumf_closeResult"),
          UdatOpen = Bind<UdatOpen>("udat_open"),
          UdatFormat = Bind<UdatFormat>("udat_format"),
          UdatClose = Bind<UdatClose>("udat_close"),
          UdatpgOpen = Bind<UdatpgOpen>("udatpg_open"),
          UdatpgGetBestPattern = Bind<UdatpgGetBestPattern>("udatpg_getBestPattern"),
          UdatpgClose = Bind<UdatpgClose>("udatpg_close"),
          UrelOpen = Bind<UrelOpen>("ureldatefmt_open"),
          UrelFormat = Bind<UrelFormat>("ureldatefmt_format"),
          UrelClose = Bind<UrelClose>("ureldatefmt_close"),
          UlistOpen = Bind<UlistOpen>("ulistfmt_openForType"),
          UlistFormat = Bind<UlistFormat>("ulistfmt_format"),
          UlistClose = Bind<UlistClose>("ulistfmt_close"),
        };
      }
      catch (Exception) { }
    }
    return null;
  }

  private static string? FindSuffix(nint handle)
  {
    if (NativeLibrary.TryGetExport(handle, "unumf_openForSkeletonAndLocale", out _)) return "";
    for (int v = 80; v >= 64; v--)
      if (NativeLibrary.TryGetExport(handle, $"unumf_openForSkeletonAndLocale_{v}", out _)) return $"_{v}";
    return null;
  }

  private static byte[] ToUtf8Z(string text)
  {
    var count = Encoding.UTF8.GetByteCount(text);
    var bytes = new byte[count + 1];
    Encoding.UTF8.GetBytes(text, bytes);
    return bytes;
  }

  private static ushort[] ToUChars(string text)
  {
    var result = new ushort[text.Length + 1];
    MemoryMarshal.Cast<char, ushort>(text.AsSpan()).CopyTo(result);
    return result;
  }

  private static string FromUChars(ushort[] buffer, int length) =>
    length <= 0 ? "" : new string(MemoryMarshal.Cast<ushort, char>(buffer.AsSpan(0, length)));

  private static int CurrencyMinorUnits(string code) => code switch
  {
    "AFN" or "ALL" or "BIF" or "CLP" or "COP" or "DJF" or "GNF" or "HUF" or "IDR" or "IQD" or "IRR"
      or "ISK" or "JPY" or "KMF" or "KPW" or "KRW" or "LAK" or "LBP" or "MGA" or "MMK" or "PKR" or "PYG"
      or "RWF" or "SLL" or "SOS" or "SYP" or "UGX" or "VND" or "VUV" or "XAF" or "XOF" or "XPF" or "YER" => 0,
    "BHD" or "JOD" or "KWD" or "LYD" or "OMR" or "TND" => 3,
    "CLF" or "UYW" => 4,
    _ => 2
  };

  private static string PrecisionToken(int min, int max) =>
    min == 0 && max == 0 ? "precision-integer" : "." + new string('0', min) + new string('#', max - min);

  private static string BuildNumberSkeleton(NumberFormatOptions? options)
  {
    var style = options?.Style ?? "decimal";
    List<string> parts = [];
    int defaultMin, defaultMax;
    bool emitPrecision = true;
    switch (style)
    {
      case "currency":
        var rawCurrency = options?.Currency;
        if (string.IsNullOrWhiteSpace(rawCurrency) || rawCurrency.Length != 3 || !rawCurrency.All(char.IsAsciiLetter))
          throw new ArgumentException("Currency code is required with currency style.");
        var code = rawCurrency.ToUpperInvariant();
        parts.Add($"currency/{code}");
        var minor = CurrencyMinorUnits(code);
        defaultMin = minor;
        defaultMax = minor;
        emitPrecision = options?.MinimumFractionDigits.HasValue == true || options?.MaximumFractionDigits.HasValue == true;
        break;
      case "percent":
        parts.Add("percent scale/100");
        defaultMin = 0;
        defaultMax = 0;
        break;
      case "unit":
        if (options?.Unit is { Length: > 0 } unit)
          parts.Add($"unit/{unit}");
        defaultMin = 0;
        defaultMax = 3;
        break;
      case "decimal":
        defaultMin = 0;
        defaultMax = 3;
        break;
      default:
        throw new ArgumentException($"Unknown number format style \"{style}\".");
    }
    if (emitPrecision)
    {
      var min = options?.MinimumFractionDigits ?? Math.Min(defaultMin, options?.MaximumFractionDigits ?? int.MaxValue);
      var max = options?.MaximumFractionDigits ?? Math.Max(defaultMax, min);
      if (min < 0 || max < 0 || min > max || max > 100)
        throw new ArgumentOutOfRangeException(nameof(options), "Invalid fraction digits range.");
      parts.Add(PrecisionToken(min, max));
    }
    if (options?.UseGrouping == false) parts.Add("group-off");
    else if (options?.UseGrouping == true) parts.Add("group-on-aligned");
    parts.Add("rounding-mode-half-up");
    return string.Join(' ', parts);
  }

  public static string FormatNumber(string locale, double value, NumberFormatOptions? options = null)
  {
    if (!double.IsFinite(value)) return "";
    var skeleton = BuildNumberSkeleton(options);
    if (Icu.Value is { } icu)
    {
      var skelBuf = ToUChars(skeleton);
      var locBuf = ToUtf8Z(locale);
      int status = 0;
      var fmt = icu.UnumfOpen(skelBuf, skeleton.Length, locBuf, ref status);
      if (fmt != 0 && status <= 0)
      {
        try
        {
          status = 0;
          var res = icu.UnumfOpenResult(ref status);
          if (res != 0 && status <= 0)
          {
            try
            {
              icu.UnumfFormatDouble(fmt, value, res, ref status);
              if (status <= 0)
              {
                var outBuf = new ushort[128];
                status = 0;
                var len = icu.UnumfResultToString(res, outBuf, outBuf.Length, ref status);
                if (status == UBufferOverflowError || len >= outBuf.Length)
                {
                  outBuf = new ushort[len + 1];
                  status = 0;
                  len = icu.UnumfResultToString(res, outBuf, outBuf.Length, ref status);
                }
                if (status <= 0) return FromUChars(outBuf, len);
              }
            }
            finally { icu.UnumfCloseResult(res); }
          }
        }
        finally { icu.UnumfClose(fmt); }
      }
    }
    var culture = GetCulture(locale);
    return value.ToString(options?.Style == "percent" ? "P0" : options?.Style == "currency" ? "C" : "N", culture);
  }

  private static CultureInfo GetCulture(string locale)
  {
    try { return CultureInfo.GetCultureInfo(locale); }
    catch (CultureNotFoundException) { return CultureInfo.GetCultureInfo("en"); }
  }

  private static int MapDateStyle(string? style) => style switch
  {
    "full" => 0,
    "long" => 1,
    "medium" => 2,
    "short" => 3,
    null or "" => -1,
    _ => throw new ArgumentException($"Invalid date/time style \"{style}\".")
  };

  private static ushort[]? GetDefaultDatePattern(IcuApi icu, string locale)
  {
    if (DatePatternCache.TryGetValue(locale, out var cached)) return cached;
    int status = 0;
    var pg = icu.UdatpgOpen(ToUtf8Z(locale), ref status);
    if (pg == 0 || status > 0) return null;
    try
    {
      var skel = ToUChars("yMd");
      var pat = new ushort[128];
      status = 0;
      var len = icu.UdatpgGetBestPattern(pg, skel, 3, pat, pat.Length, ref status);
      if (status == UBufferOverflowError || len >= pat.Length)
      {
        pat = new ushort[len + 1];
        status = 0;
        len = icu.UdatpgGetBestPattern(pg, skel, 3, pat, pat.Length, ref status);
      }
      if (status > 0) return null;
      var trimmed = new ushort[len];
      Array.Copy(pat, trimmed, len);
      DatePatternCache[locale] = trimmed;
      return trimmed;
    }
    finally { icu.UdatpgClose(pg); }
  }

  public static bool TryParseTimestampMs(object? value, out double ms)
  {
    switch (value)
    {
      case DateTimeOffset dto:
        ms = dto.ToUnixTimeMilliseconds();
        return Math.Abs(ms) <= MaxJsDateMs;
      case DateTime dt:
        ms = new DateTimeOffset(dt).ToUnixTimeMilliseconds();
        return Math.Abs(ms) <= MaxJsDateMs;
      case double d:
        ms = d;
        return double.IsFinite(d) && Math.Abs(d) <= MaxJsDateMs;
      case float f:
        ms = f;
        return float.IsFinite(f) && Math.Abs(ms) <= MaxJsDateMs;
      case long l:
        ms = l;
        return Math.Abs(ms) <= MaxJsDateMs;
      case int i:
        ms = i;
        return true;
      case decimal dec:
        ms = (double)dec;
        return Math.Abs(ms) <= MaxJsDateMs;
      case string s:
        return TryParseDateStringMs(s, out ms);
      default:
        ms = 0;
        return false;
    }
  }

  private static bool TryParseDateStringMs(string input, out double ms)
  {
    ms = 0;
    var trimmed = input.Trim();
    if (trimmed.Length == 0) return false;
    if (Regex.IsMatch(trimmed, @"\A\d{4}\z") && int.TryParse(trimmed, NumberStyles.None, CultureInfo.InvariantCulture, out var yearOnly))
    {
      if (yearOnly is < 1 or > 9999) return false;
      ms = new DateTimeOffset(yearOnly, 1, 1, 0, 0, 0, TimeSpan.Zero).ToUnixTimeMilliseconds();
      return true;
    }
    if (Regex.IsMatch(trimmed, @"\A\d{4}-\d{2}\z"))
    {
      if (DateTimeOffset.TryParse(trimmed + "-01", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var ym))
      {
        ms = ym.ToUnixTimeMilliseconds();
        return true;
      }
      return false;
    }
    if (Regex.IsMatch(trimmed, @"\A\d{4}-\d{2}-\d{2}\z"))
    {
      if (DateTimeOffset.TryParseExact(trimmed, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var ymd))
      {
        ms = ymd.ToUnixTimeMilliseconds();
        return true;
      }
      return false;
    }
    if (Regex.IsMatch(trimmed, @"\A\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\z"))
    {
      if (DateTime.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.None, out var localDt))
      {
        ms = new DateTimeOffset(DateTime.SpecifyKind(localDt, DateTimeKind.Local)).ToUnixTimeMilliseconds();
        return Math.Abs(ms) <= MaxJsDateMs;
      }
      return false;
    }
    if (DateTimeOffset.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out var parsed))
    {
      ms = parsed.ToUnixTimeMilliseconds();
      return Math.Abs(ms) <= MaxJsDateMs;
    }
    return false;
  }

  public static string FormatLocalDate(object value)
  {
    var loc = CultureInfo.CurrentCulture.Name;
    if (string.IsNullOrEmpty(loc)) loc = "en-US";
    return FormatDate(loc, value, null, _ => "Invalid Date");
  }

  public static string FormatDate(string locale, object? value, DateFormatOptions? options, Func<object?, string> formatRelative)
  {
    if (!TryParseTimestampMs(value, out var ms)) return "Invalid Date";
    if (options?.Relative == true) return formatRelative(ms);
    var dateStyle = MapDateStyle(options?.DateStyle);
    var timeStyle = MapDateStyle(options?.TimeStyle);
    if (Icu.Value is { } icu)
    {
      var locBuf = ToUtf8Z(locale);
      int status = 0;
      nint fmt;
      if (dateStyle == -1 && timeStyle == -1)
      {
        var pat = GetDefaultDatePattern(icu, locale);
        fmt = pat != null
          ? icu.UdatOpen(-2, -2, locBuf, null, 0, pat, pat.Length, ref status)
          : icu.UdatOpen(-1, 3, locBuf, null, 0, null, 0, ref status);
      }
      else
      {
        fmt = icu.UdatOpen(timeStyle, dateStyle, locBuf, null, 0, null, 0, ref status);
      }
      if (fmt != 0 && status <= 0)
      {
        try
        {
          var outBuf = new ushort[128];
          status = 0;
          var len = icu.UdatFormat(fmt, ms, outBuf, outBuf.Length, 0, ref status);
          if (status == UBufferOverflowError || len >= outBuf.Length)
          {
            outBuf = new ushort[len + 1];
            status = 0;
            len = icu.UdatFormat(fmt, ms, outBuf, outBuf.Length, 0, ref status);
          }
          if (status <= 0) return FromUChars(outBuf, len).Replace('\u202f', ' ');
        }
        finally { icu.UdatClose(fmt); }
      }
    }
    var dto = DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime();
    return dto.ToString("d", GetCulture(locale));
  }

  private static double JsRound(double value) => Math.Floor(value + 0.5);

  private static (int IcuUnit, double UnitMs) ResolveRelativeUnit(string unit)
  {
    var normalized = unit.EndsWith('s') ? unit[..^1] : unit;
    return normalized switch
    {
      "year" => (0, 31_536_000_000d),
      "quarter" => (1, 7_776_000_000d),
      "month" => (2, 2_592_000_000d),
      "week" => (3, 604_800_000d),
      "day" => (4, 86_400_000d),
      "hour" => (5, 3_600_000d),
      "minute" => (6, 60_000d),
      "second" => (7, 1_000d),
      _ => throw new ArgumentException($"Invalid relative time unit \"{unit}\".")
    };
  }

  public static string FormatRelativeTime(string locale, object? value, string? explicitUnit, bool preciseThresholds, long? nowMs = null)
  {
    if (!TryParseTimestampMs(value, out var tsMs)) return "Invalid Date";
    var now = nowMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    var diffMs = tsMs - now;
    int icuUnit;
    double amount;
    if (!string.IsNullOrEmpty(explicitUnit))
    {
      var (u, unitMs) = ResolveRelativeUnit(explicitUnit);
      icuUnit = u;
      amount = JsRound(diffMs / unitMs);
    }
    else if (preciseThresholds)
    {
      var absDiff = Math.Abs(diffMs);
      if (absDiff < 60_000d) { icuUnit = 7; amount = JsRound(diffMs / 1_000d); }
      else if (absDiff < 3_600_000d) { icuUnit = 6; amount = JsRound(diffMs / 60_000d); }
      else if (absDiff < 86_400_000d) { icuUnit = 5; amount = JsRound(diffMs / 3_600_000d); }
      else if (absDiff < 2_592_000_000d) { icuUnit = 4; amount = JsRound(diffMs / 86_400_000d); }
      else if (absDiff < 31_536_000_000d) { icuUnit = 2; amount = JsRound(diffMs / 2_592_000_000d); }
      else { icuUnit = 0; amount = JsRound(diffMs / 31_536_000_000d); }
    }
    else
    {
      var diffSeconds = JsRound(diffMs / 1_000d);
      var absDiffSeconds = Math.Abs(diffSeconds);
      if (absDiffSeconds < 60d) { icuUnit = 7; amount = diffSeconds; }
      else if (absDiffSeconds < 3_600d) { icuUnit = 6; amount = JsRound(diffSeconds / 60d); }
      else if (absDiffSeconds < 86_400d) { icuUnit = 5; amount = JsRound(diffSeconds / 3_600d); }
      else if (absDiffSeconds < 2_592_000d) { icuUnit = 4; amount = JsRound(diffSeconds / 86_400d); }
      else if (absDiffSeconds < 31_536_000d) { icuUnit = 2; amount = JsRound(diffSeconds / 2_592_000d); }
      else { icuUnit = 0; amount = JsRound(diffSeconds / 31_536_000d); }
    }
    if (Icu.Value is { } icu)
    {
      int status = 0;
      var fmt = icu.UrelOpen(ToUtf8Z(locale), 0, 0, UDispCtxCapitalizationNone, ref status);
      if (fmt != 0 && status <= 0)
      {
        try
        {
          var outBuf = new ushort[128];
          status = 0;
          var len = icu.UrelFormat(fmt, amount, icuUnit, outBuf, outBuf.Length, ref status);
          if (status == UBufferOverflowError || len >= outBuf.Length)
          {
            outBuf = new ushort[len + 1];
            status = 0;
            len = icu.UrelFormat(fmt, amount, icuUnit, outBuf, outBuf.Length, ref status);
          }
          if (status <= 0) return FromUChars(outBuf, len);
        }
        finally { icu.UrelClose(fmt); }
      }
    }
    return amount.ToString(CultureInfo.InvariantCulture);
  }

  public static string FormatList(string locale, IEnumerable<string> values, string? type = null)
  {
    var items = values as string[] ?? values.ToArray();
    if (items.Length == 0) return "";
    if (items.Length == 1) return items[0];
    var listType = type switch
    {
      null or "" or "conjunction" => 0,
      "disjunction" => 1,
      "unit" => 2,
      _ => throw new ArgumentException($"Invalid list format type \"{type}\".")
    };
    if (Icu.Value is { } icu)
    {
      int status = 0;
      var fmt = icu.UlistOpen(ToUtf8Z(locale), listType, 0, ref status);
      if (fmt != 0 && status <= 0)
      {
        var handles = new GCHandle[items.Length];
        try
        {
          var ptrs = new nint[items.Length];
          var lens = new int[items.Length];
          for (int i = 0; i < items.Length; i++)
          {
            var buf = ToUChars(items[i]);
            handles[i] = GCHandle.Alloc(buf, GCHandleType.Pinned);
            ptrs[i] = handles[i].AddrOfPinnedObject();
            lens[i] = items[i].Length;
          }
          var outBuf = new ushort[Math.Max(128, items.Sum(s => s.Length) + items.Length * 8)];
          status = 0;
          var len = icu.UlistFormat(fmt, ptrs, lens, items.Length, outBuf, outBuf.Length, ref status);
          if (status == UBufferOverflowError || len >= outBuf.Length)
          {
            outBuf = new ushort[len + 1];
            status = 0;
            len = icu.UlistFormat(fmt, ptrs, lens, items.Length, outBuf, outBuf.Length, ref status);
          }
          if (status <= 0) return FromUChars(outBuf, len);
        }
        finally
        {
          for (int i = 0; i < handles.Length; i++)
            if (handles[i].IsAllocated) handles[i].Free();
          icu.UlistClose(fmt);
        }
      }
    }
    return string.Join(", ", items);
  }
}
