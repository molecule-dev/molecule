using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IConfigProvider
{
  string? Get(string key, string? fallback = null);
  string GetRequired(string key);
  bool Has(string key);
  Dictionary<string, string?> GetAll() => [];
  void Set(string key, object? value) => throw new NotSupportedException("Current configuration provider does not support setting values.");
  JsonObject Validate(JsonArray schema) => throw new InvalidOperationException("Current configuration provider does not support validation.");
}

public sealed class Config(Bonds bonds)
{
  public void SetProvider(IConfigProvider provider) => bonds.Bond("config", provider);
  public bool HasProvider() => bonds.IsBonded("config");
  public IConfigProvider GetProvider()
  {
    try { return bonds.Require<IConfigProvider>("config"); }
    catch (InvalidOperationException e) { throw new InvalidOperationException("No configuration provider set. Call setProvider() first.", e); }
  }
  public string? Get(string key, string? fallback = null) => GetProvider().Get(key, fallback);
  public string? GetString(string key, string? fallback = null) => Get(key, fallback);
  public string GetRequired(string key) => GetProvider().GetRequired(key);
  public bool Has(string key) => GetProvider().Has(key);
  public bool? GetBoolean(string key, bool? fallback = null) => Get(key)?.ToLowerInvariant() switch
  {
    null => fallback,
    "true" or "1" or "yes" => true,
    _ => false
  };
  public double? GetNumber(string key, double? fallback = null)
  {
    return ParseNumber(Get(key), fallback);
  }
  public static double? ParseNumber(string? raw, double? fallback = null)
  {
    var value = raw?.Trim();
    if (value == null) return fallback;
    if (value.Length == 0) return 0;
    var radix = value.Length > 2 && value[0] == '0' ? char.ToLowerInvariant(value[1]) switch { 'x' => 16, 'o' => 8, 'b' => 2, _ => 0 } : 0;
    if (radix != 0)
    {
      double result = 0;
      foreach (var c in value[2..])
      {
        var digit = "0123456789abcdef".IndexOf(char.ToLowerInvariant(c));
        if (digit < 0 || digit >= radix) return fallback;
        result = result * radix + digit;
      }
      return result;
    }
    if (value.EndsWith("Infinity", StringComparison.OrdinalIgnoreCase) && value is not ("Infinity" or "-Infinity" or "+Infinity")) return fallback;
    return double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && !double.IsNaN(number) ? number : fallback;
  }
  public JsonNode? GetJson(string key, JsonNode? fallback = null)
  {
    var value = Get(key);
    if (value == null) return fallback;
    try { return JsonNode.Parse(value); } catch (JsonException) { return fallback; }
  }
  public JsonObject Validate(JsonArray schema) => GetProvider().Validate(schema);
}
