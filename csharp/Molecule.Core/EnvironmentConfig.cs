using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class EnvironmentConfig(IDictionary<string, string?> environment) : IConfigProvider
{
  readonly Lock gate = new();
  public string? Get(string key, string? fallback = null) { lock (gate) return environment.TryGetValue(key, out var value) ? value ?? fallback : fallback; }
  public string GetRequired(string key) => Get(key) ?? throw new InvalidOperationException($"Required configuration '{key}' is not set.");
  public bool Has(string key) => Get(key) != null;
  public Dictionary<string, string?> GetAll() { lock (gate) return new(environment); }
  static string Stringify(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.Null => "null",
    JsonValueKind.Object => "[object Object]",
    JsonValueKind.Array => string.Join(",", value.EnumerateArray().Select(v => v.ValueKind == JsonValueKind.Null ? "" : Stringify(v))),
    JsonValueKind.String => value.GetString()!,
    _ => value.GetRawText()
  };
  public void Set(string key, object? value) { lock (gate) environment[key] = Stringify(JsonSerializer.SerializeToElement(value)); }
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
        if (item["required"]?.GetValue<bool>() == true) Error($"Required configuration '{key}' is not set.");
        continue;
      }
      var label = $"Configuration '{key}'";
      switch (item["type"]?.GetValue<string>())
      {
        case "number":
          var number = Config.ParseNumber(value);
          if (number == null) Error($"{label} must be a number.");
          else
          {
            if (item["min"] is { } min && number < min.Deserialize<double>()) Error($"{label} must be at least {min}.");
            if (item["max"] is { } max && number > max.Deserialize<double>()) Error($"{label} must be at most {max}.");
          }
          break;
        case "boolean":
          if (value.ToLowerInvariant() is not ("true" or "false" or "1" or "0")) Error($"{label} must be a boolean (true/false/1/0).");
          break;
        case "json":
          try { using var document = JsonDocument.Parse(value, new() { MaxDepth = 1024 }); }
          catch (JsonException) { Error($"{label} must be valid JSON."); }
          break;
      }
      if (item["pattern"]?.GetValue<string>() is { Length: > 0 } pattern && !Regex.IsMatch(value, pattern, RegexOptions.ECMAScript | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1))) Error($"{label} does not match pattern '{pattern}'.");
      if (item["enum"] is JsonArray values && !values.Any(x => x?.GetValueKind() == JsonValueKind.String && x.GetValue<string>() == value)) Error($"{label} must be one of: {string.Join(", ", values.Select(x => x?.ToString()))}.");
    }
    return new JsonObject { ["valid"] = errors.Count == 0, ["errors"] = errors, ["warnings"] = new JsonArray() };
  }
}
