using System.Collections;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class EnvironmentConfig : IConfigProvider
{
  private readonly IDictionary<string, string?>? environment;
  private readonly Translation? translation;
  private readonly ITranslator? translator;
  private readonly Lock gate = new();

  public EnvironmentConfig(IDictionary<string, string?>? environment = null, Translation? translation = null)
  {
    this.environment = environment;
    this.translation = translation;
  }

  public EnvironmentConfig(ITranslator translator, IDictionary<string, string?>? environment = null)
  {
    this.translator = translator;
    this.environment = environment;
  }

  private string Localize(string key, IReadOnlyDictionary<string, string> values, string defaultValue)
  {
    if (translation != null) return translation.T(key, values, defaultValue);
    if (translator != null) return translator.T(key, values, defaultValue);
    return SimpleTranslator.Interpolate(defaultValue, values);
  }

  public string? Get(string key, string? fallback = null)
  {
    if (environment == null) return Environment.GetEnvironmentVariable(key) ?? fallback;
    lock (gate) return environment.TryGetValue(key, out var value) ? value ?? fallback : fallback;
  }

  public string GetRequired(string key) =>
    Get(key) ?? throw new InvalidOperationException(
      Localize("config.error.required", new Dictionary<string, string> { { "key", key } }, "Required configuration '{{key}}' is not set."));

  public bool Has(string key) => Get(key) != null;

  public Dictionary<string, string?> GetAll()
  {
    if (environment == null)
    {
      var snapshot = new Dictionary<string, string?>();
      foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
        snapshot[(string)entry.Key] = (string?)entry.Value;
      return snapshot;
    }
    lock (gate) return new(environment);
  }

  private static string Stringify(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.Null => "null",
    JsonValueKind.Object => "[object Object]",
    JsonValueKind.Array => string.Join(",", value.EnumerateArray().Select(v => v.ValueKind == JsonValueKind.Null ? "" : Stringify(v))),
    JsonValueKind.String => value.GetString()!,
    _ => value.GetRawText()
  };

  private static string ConvertValue(object? value) => value switch
  {
    null => "null",
    string text => text,
    bool boolean => boolean ? "true" : "false",
    double d => double.IsNaN(d) ? "NaN" : double.IsPositiveInfinity(d) ? "Infinity" : double.IsNegativeInfinity(d) ? "-Infinity" : d == 0 ? "0" : d.ToString(CultureInfo.InvariantCulture),
    float f => float.IsNaN(f) ? "NaN" : float.IsPositiveInfinity(f) ? "Infinity" : float.IsNegativeInfinity(f) ? "-Infinity" : f == 0 ? "0" : f.ToString(CultureInfo.InvariantCulture),
    JsonElement element => Stringify(element),
    _ => Stringify(JsonSerializer.SerializeToElement(value))
  };

  public void Set(string key, object? value)
  {
    var formatted = ConvertValue(value);
    if (environment == null)
    {
      Environment.SetEnvironmentVariable(key, formatted);
      return;
    }
    lock (gate) environment[key] = formatted;
  }

  public JsonObject Validate(JsonArray schema)
  {
    var errors = new JsonArray();
    foreach (var item in schema)
    {
      var key = item!["key"]!.GetValue<string>();
      void Error(string message) => errors.Add(new JsonObject { ["key"] = key, ["message"] = message });
      var value = Get(key);
      if (value == null)
      {
        if (item["required"]?.GetValue<bool>() == true)
          Error(Localize("config.error.required", new Dictionary<string, string> { { "key", key } }, "Required configuration '{{key}}' is not set."));
        continue;
      }
      switch (item["type"]?.GetValue<string>())
      {
        case "number":
          var number = Config.ParseNumber(value);
          if (number == null)
            Error(Localize("config.error.mustBeNumber", new Dictionary<string, string> { { "key", key } }, "Configuration '{{key}}' must be a number."));
          else
          {
            if (item["min"] is { } min && number < min.Deserialize<double>())
              Error(Localize("config.error.minValue", new Dictionary<string, string> { { "key", key }, { "min", min.Deserialize<double>().ToString(CultureInfo.InvariantCulture) } }, "Configuration '{{key}}' must be at least {{min}}."));
            if (item["max"] is { } max && number > max.Deserialize<double>())
              Error(Localize("config.error.maxValue", new Dictionary<string, string> { { "key", key }, { "max", max.Deserialize<double>().ToString(CultureInfo.InvariantCulture) } }, "Configuration '{{key}}' must be at most {{max}}."));
          }
          break;
        case "boolean":
          if (value.ToLowerInvariant() is not ("true" or "false" or "1" or "0"))
            Error(Localize("config.error.mustBeBoolean", new Dictionary<string, string> { { "key", key } }, "Configuration '{{key}}' must be a boolean (true/false/1/0)."));
          break;
        case "json":
          try { using var document = JsonDocument.Parse(value, new() { MaxDepth = 1024 }); }
          catch (JsonException)
          {
            Error(Localize("config.error.mustBeJson", new Dictionary<string, string> { { "key", key } }, "Configuration '{{key}}' must be valid JSON."));
          }
          break;
      }
      if (item["pattern"]?.GetValue<string>() is { Length: > 0 } pattern && !Regex.IsMatch(value, pattern, RegexOptions.ECMAScript | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1)))
        Error(Localize("config.error.patternMismatch", new Dictionary<string, string> { { "key", key }, { "pattern", pattern } }, "Configuration '{{key}}' does not match pattern '{{pattern}}'."));
      if (item["enum"] is JsonArray values && !values.Any(x => x?.GetValueKind() == JsonValueKind.String && x.GetValue<string>() == value))
        Error(Localize("config.error.invalidEnum", new Dictionary<string, string> { { "key", key }, { "values", string.Join(", ", values.Select(x => x?.ToString())) } }, "Configuration '{{key}}' must be one of: {{values}}."));
    }
    return new JsonObject { ["valid"] = errors.Count == 0, ["errors"] = errors, ["warnings"] = new JsonArray() };
  }
}
