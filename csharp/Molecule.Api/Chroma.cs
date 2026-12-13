using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Api;

public sealed class Chroma(HttpClient client, string prefix = "mol_") : IVectorStore
{
  private const string Collections = "api/v2/tenants/default_tenant/databases/default_database/collections";
  public async Task<Guid> CreateAsync(string collection)
  {
    using var response = await client.PostAsJsonAsync(Collections, new { name = collection });
    response.EnsureSuccessStatusCode();
    return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
  }
  public async Task UpsertAsync(Guid id, string[] ids, float[][] embeddings)
  {
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/upsert", new { ids, embeddings });
    response.EnsureSuccessStatusCode();
  }
  public async Task<string[]> NearestAsync(Guid id, float[] vector, int limit)
  {
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/query", new { query_embeddings = new[] { vector }, n_results = limit, include = new[] { "distances" } });
    response.EnsureSuccessStatusCode();
    return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("ids")[0].Deserialize<string[]>()!;
  }
  public async Task DropAsync(string collection)
  {
    using var response = await client.DeleteAsync(Collections + "/" + Uri.EscapeDataString(collection));
    response.EnsureSuccessStatusCode();
  }
  private string PathFor(string collection) => Collections + "/" + Uri.EscapeDataString(prefix + collection);
  private async Task<JsonObject> Collection(string collection) =>
    await client.GetFromJsonAsync<JsonObject>(PathFor(collection)) ?? throw new InvalidDataException("Missing collection.");
  public async Task CreateCollectionAsync(string name, int dimension, string metric = "cosine")
  {
    var space = metric switch { "cosine" => "cosine", "euclidean" => "l2", "inner_product" => "ip", _ => throw new ArgumentException("Unsupported distance metric.") };
    var metadata = new JsonObject { ["_mol_dimension"] = dimension, ["_mol_metric"] = metric, ["hnsw:space"] = space };
    using var response = await client.PostAsJsonAsync(Collections, new { name = prefix + name, metadata });
    response.EnsureSuccessStatusCode();
  }
  public Task DeleteCollectionAsync(string name) => DropAsync(prefix + name);
  public async Task<string[]> ListCollectionsAsync()
  {
    var collections = await client.GetFromJsonAsync<JsonObject[]>(Collections);
    return collections!.Select(item => item["name"]!.ToString()).Where(name => name.StartsWith(prefix, StringComparison.Ordinal)).Select(name => name[prefix.Length..]).Order(StringComparer.Ordinal).ToArray();
  }
  private static JsonObject Metadata(VectorRecord record)
  {
    var metadata = new JsonObject();
    if (record.Metadata != null)
      foreach (var (key, value) in record.Metadata)
        if (value?.GetValueKind() is JsonValueKind.Number or JsonValueKind.String or JsonValueKind.True or JsonValueKind.False) metadata[key] = value.DeepClone();
    if (record.Content != null) metadata["_content"] = record.Content;
    return metadata;
  }
  private static VectorRecord Record(JsonNode id, JsonNode? embedding, JsonNode? raw)
  {
    var metadata = raw?.DeepClone().AsObject() ?? new JsonObject();
    var content = metadata["_content"]?.ToString();
    metadata.Remove("_content");
    return new(id.ToString(), embedding?.Deserialize<double[]>() ?? [], metadata.Count == 0 ? null : metadata, content);
  }
  public async Task UpsertAsync(string collection, VectorRecord[] records)
  {
    if (records.Length == 0) return;
    var id = (await Collection(collection))["id"];
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/upsert", new { ids = records.Select(r => r.Id), embeddings = records.Select(r => r.Embedding), metadatas = records.Select(Metadata) });
    response.EnsureSuccessStatusCode();
  }
  public async Task<VectorRecord[]> FetchAsync(string collection, string[] ids)
  {
    if (ids.Length == 0) return [];
    var id = (await Collection(collection))["id"];
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/get", new { ids, include = new[] { "embeddings", "metadatas" } });
    response.EnsureSuccessStatusCode();
    var data = (await response.Content.ReadFromJsonAsync<JsonObject>())!;
    return data["ids"]!.AsArray().Select((key, i) => Record(key!, data["embeddings"]?[i], data["metadatas"]?[i])).ToArray();
  }
  public async Task DeleteAsync(string collection, string[] ids)
  {
    if (ids.Length == 0) return;
    var id = (await Collection(collection))["id"];
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/delete", new { ids });
    response.EnsureSuccessStatusCode();
  }
  private static JsonObject Where(VectorFilter[] filters)
  {
    var clauses = filters.Select(f =>
    {
      if (f.Operator is not ("eq" or "ne" or "in" or "gt" or "gte" or "lt" or "lte")) throw new ArgumentException("Unknown filter operator.");
      return new JsonObject { [f.Field] = new JsonObject { ["$" + f.Operator] = f.Value.DeepClone() } };
    }).ToArray();
    return clauses.Length == 1 ? clauses[0] : new JsonObject { ["$and"] = new JsonArray(clauses) };
  }
  public async Task<VectorMatch[]> QueryAsync(VectorQuery query)
  {
    var collection = await Collection(query.Collection);
    var id = collection["id"];
    var metric = collection["metadata"]?["_mol_metric"]?.ToString() ?? "cosine";
    var body = new JsonObject
    {
      ["query_embeddings"] = JsonSerializer.SerializeToNode(new[] { query.Embedding }),
      ["n_results"] = query.TopK,
      ["include"] = JsonSerializer.SerializeToNode(new[] { "embeddings", "metadatas", "distances" })
    };
    if (query.Filter is { Length: > 0 } filters) body["where"] = Where(filters);
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/query", body);
    response.EnsureSuccessStatusCode();
    var data = (await response.Content.ReadFromJsonAsync<JsonObject>())!;
    List<VectorMatch> matches = [];
    var keys = data["ids"]![0]!.AsArray();
    for (int i = 0; i < keys.Count; i++)
    {
      if (data["distances"]?[0]?[i] is not JsonValue value) continue;
      var distance = value.GetValue<double>();
      var score = metric switch { "euclidean" => 1 / (1 + distance), "inner_product" => -distance, _ => 1 - distance };
      if (score < query.MinScore) continue;
      matches.Add(new(Record(keys[i]!, data["embeddings"]?[0]?[i], data["metadatas"]?[0]?[i]), score));
    }
    return matches.ToArray();
  }
}
