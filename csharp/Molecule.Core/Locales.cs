using System.Collections.Frozen;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Molecule.Core;

public sealed record LocaleDictionary(
    [property: JsonPropertyName("export")] string Export,
    [property: JsonPropertyName("messages")] IReadOnlyDictionary<string, string> Messages);

public static class Locales
{
  private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, FrozenDictionary<string, LocaleDictionary>> Cache = new();

  public static IReadOnlyDictionary<string, LocaleDictionary> Load(string package)
  {
    const string prefix = "@molecule/api-locales-";
    if (!package.StartsWith(prefix, StringComparison.Ordinal))
      throw new ArgumentException("Expected a Molecule locale package.", nameof(package));

    return Cache.GetOrAdd(package, static key =>
    {
      var name = key[prefix.Length..];
      using var stream = typeof(Locales).Assembly.GetManifestResourceStream($"Molecule.Locales.{name}.json")
              ?? throw new KeyNotFoundException(key);
      var dictionaries = JsonSerializer.Deserialize<Dictionary<string, LocaleDictionary>>(stream)
              ?? throw new InvalidDataException(key);
      return dictionaries.ToFrozenDictionary(pair => pair.Key,
              pair => pair.Value with { Messages = pair.Value.Messages.ToFrozenDictionary() });
    });
  }
}
