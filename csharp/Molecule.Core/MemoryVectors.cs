using System.Text.Json;
using System.Text.Json.Nodes;
namespace Molecule.Core;

public sealed class MemoryVectors : IVectorStore
{
  private sealed record Collection(int Dimension, string Metric)
  {
    public readonly OrderedDictionary<string, VectorRecord> Records = new(StringComparer.Ordinal);
  }
  private readonly Dictionary<string, Collection> collections = new(StringComparer.Ordinal);
  private Collection Get(string name) => collections.GetValueOrDefault(name) ?? throw new InvalidOperationException($"Collection \"{name}\" does not exist");

  public Task CreateCollectionAsync(string name, int dimension, string metric = "cosine")
  {
    lock (collections)
    {
      if (collections.TryGetValue(name, out var existing) && existing.Dimension != dimension)
        throw new InvalidOperationException($"Collection \"{name}\" already exists with dimension {existing.Dimension}, cannot recreate with dimension {dimension}");
      collections.TryAdd(name, new(dimension, metric == "" ? "cosine" : metric));
    }
    return Task.CompletedTask;
  }
  public Task DeleteCollectionAsync(string name) { lock (collections) collections.Remove(name); return Task.CompletedTask; }
  public Task<string[]> ListCollectionsAsync() { lock (collections) return Task.FromResult(collections.Keys.Order(StringComparer.Ordinal).ToArray()); }
  private static VectorRecord Copy(VectorRecord item) => item with { Embedding = [.. item.Embedding], Metadata = item.Metadata?.DeepClone().AsObject() };
  public Task UpsertAsync(string collection, VectorRecord[] records)
  {
    lock (collections)
    {
      var target = Get(collection);
      foreach (var row in records)
        if (row.Embedding.Length != target.Dimension)
          throw new InvalidOperationException($"Embedding for record \"{row.Id}\" has length {row.Embedding.Length}, expected {target.Dimension} for collection \"{collection}\"");
      foreach (var row in records) target.Records[row.Id] = Copy(row);
    }
    return Task.CompletedTask;
  }
  public Task<VectorRecord[]> FetchAsync(string collection, string[] ids)
  {
    lock (collections)
    {
      if (!collections.TryGetValue(collection, out var target)) return Task.FromResult(Array.Empty<VectorRecord>());
      return Task.FromResult(ids.Where(target.Records.ContainsKey).Select(id => Copy(target.Records[id])).ToArray());
    }
  }
  public Task DeleteAsync(string collection, string[] ids)
  {
    lock (collections) if (collections.TryGetValue(collection, out var target)) foreach (var id in ids) target.Records.Remove(id);
    return Task.CompletedTask;
  }
  private static bool Pass(JsonObject? metadata, VectorFilter filter)
  {
    if (metadata == null || !metadata.TryGetPropertyValue(filter.Field, out var value)) return false;
    bool Numeric(Func<double, double, bool> compare) => value?.GetValueKind() == JsonValueKind.Number && compare(value.Deserialize<double>(), filter.Value.Deserialize<double>());
    return filter.Operator switch
    {
      "eq" => JsonNode.DeepEquals(value, filter.Value),
      "ne" => !JsonNode.DeepEquals(value, filter.Value),
      "in" => filter.Value.AsArray().Any(v => JsonNode.DeepEquals(value, v)),
      "gt" => Numeric((a, b) => a > b),
      "gte" => Numeric((a, b) => a >= b),
      "lt" => Numeric((a, b) => a < b),
      "lte" => Numeric((a, b) => a <= b),
      _ => throw new InvalidOperationException($"Unsupported filter operator: \"{filter.Operator}\"")
    };
  }
  private static double Score(double[] a, double[] b, string metric)
  {
    double dot = 0, distance = 0, aa = 0, bb = 0;
    for (int i = 0; i < a.Length; i++)
    {
      double y = i < b.Length ? b[i] : double.NaN;
      dot += a[i] * y; aa += a[i] * a[i];
      var d = a[i] - y; distance += d * d;
    }
    foreach (var y in b) bb += y * y;
    var magnitude = Math.Sqrt(aa) * Math.Sqrt(bb);
    return metric switch
    {
      "inner_product" => dot,
      "euclidean" => 1 / (1 + Math.Sqrt(distance)),
      "cosine" => magnitude == 0 ? 0.5 : (dot / magnitude + 1) / 2,
      _ => throw new ArgumentException("Unsupported metric", nameof(metric))
    };
  }
  public Task<VectorMatch[]> QueryAsync(VectorQuery query)
  {
    lock (collections)
    {
      var target = Get(query.Collection);
      var matches = target.Records.Values.Where(r => query.Filter == null || query.Filter.All(f => Pass(r.Metadata, f)))
        .Select(r => new VectorMatch(r, Score(query.Embedding, r.Embedding, target.Metric)))
        .Where(m => query.MinScore == null || !(m.Score < query.MinScore))
        .OrderByDescending(m => m.Score).ToArray();
      return Task.FromResult(matches.Take(query.TopK < 0 ? matches.Length + query.TopK : query.TopK).Select(m => m with { Record = Copy(m.Record) }).ToArray());
    }
  }
}
