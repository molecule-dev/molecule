using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

/// <summary>Wire representations shared with JavaScript providers.</summary>
internal static class WireFormat
{
  internal static readonly JsonSerializerOptions Compact = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  internal static string Encode(string path) => Uri.EscapeDataString(path).Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
  internal static string Iso(DateTimeOffset at) => at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  internal static JsonNode? ConvertValue(object? value)
  {
    HashSet<object> seen = new(ReferenceEqualityComparer.Instance);
    JsonNode? Convert(object? v, int depth)
    {
      if (depth > 128) throw new JsonException();
      if (v is null) return null;
      if (v is System.Numerics.BigInteger big) return big.ToString(CultureInfo.InvariantCulture);
      if (v is Exception error)
      {
        JsonObject info = new() { ["name"] = error.GetType().Name, ["message"] = error.Message };
        if (error.StackTrace != null) info["stack"] = error.StackTrace;
        if (error.InnerException != null) info["cause"] = Convert(error.InnerException, depth + 1);
        return info;
      }
      if (v is string || v.GetType().IsValueType) return JsonSerializer.SerializeToNode(v);
      if (!seen.Add(v)) return "[Circular]";
      if (v is JsonNode n) return n.DeepClone();
      JsonObject result = new();
      if (v is System.Collections.IDictionary map)
      {
        foreach (System.Collections.DictionaryEntry e in map) result[e.Key.ToString()!] = Convert(e.Value, depth + 1);
      }
      else if (v is System.Collections.IEnumerable list)
      {
        JsonArray array = [];
        foreach (var item in list) array.Add(Convert(item, depth + 1));
        return array;
      }
      else
      {
        foreach (var p in v.GetType().GetProperties(System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public))
        {
          if (p.CanRead && p.GetIndexParameters().Length == 0) result[p.Name] = Convert(p.GetValue(v), depth + 1);
        }
      }
      return result;
    }
    return Convert(value, 0);
  }
}
