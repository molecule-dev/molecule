using System.Collections.Concurrent;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class Pinecone(HttpClient client, string apiKey, string prefix = "mol-", string cloud = "aws", string region = "us-east-1", string defaultMetric = "cosine", bool waitUntilReady = true) : IVectorStore
{
  const string Indexes = "https://api.pinecone.io/indexes";
  const string Namespace = "__default__";
  readonly ConcurrentDictionary<string, string> hosts = new(), metrics = new();
  string Index(string collection) => Indexes + "/" + Uri.EscapeDataString(prefix + collection);
  async Task<JsonObject> Send(HttpMethod method, string url, object? body = null)
  {
    using var request = new HttpRequestMessage(method, url);
    request.Headers.Add("Api-Key", apiKey);
    request.Headers.Add("X-Pinecone-Api-Version", "2026-04");
    if (body != null) request.Content = JsonContent.Create(body);
    using var response = await client.SendAsync(request);
    response.EnsureSuccessStatusCode();
    var content = await response.Content.ReadAsStringAsync();
    return string.IsNullOrWhiteSpace(content) ? new() : JsonNode.Parse(content)!.AsObject();
  }
  async Task<string> Host(string collection)
  {
    if (hosts.TryGetValue(collection, out string? existing)) return existing;
    var index = await Send(HttpMethod.Get, Index(collection));
    var host = index["host"]?.ToString();
    if (host == null || !host.EndsWith(".pinecone.io", StringComparison.OrdinalIgnoreCase) || Uri.CheckHostName(host) != UriHostNameType.Dns) throw new InvalidDataException("Invalid Pinecone data plane hostname.");
    metrics.TryAdd(collection, index["metric"]?.ToString() == "dotproduct" ? "inner_product" : index["metric"]?.ToString() ?? defaultMetric);
    return hosts[collection] = "https://" + host;
  }
  public Task CreateCollectionAsync(string name, int dimension) => CreateCollectionAsync(name, dimension, defaultMetric);
  public async Task CreateCollectionAsync(string name, int dimension, string metric)
  {
    var info = await Send(HttpMethod.Post, Indexes, new { name = prefix + name, dimension, metric = metric == "inner_product" ? "dotproduct" : metric, spec = new { serverless = new { cloud, region } } });
    if (waitUntilReady)
    {
      for (int i = 0; info["status"]?["ready"]?.GetValue<bool>() != true; i++)
      {
        if (i >= 120) throw new TimeoutException("Pinecone index readiness timed out.");
        await Task.Delay(1000);
        info = await Send(HttpMethod.Get, Index(name));
      }
    }
    metrics[name] = metric; hosts.TryRemove(name, out _);
  }
  public async Task DeleteCollectionAsync(string name)
  {
    await Send(HttpMethod.Delete, Index(name));
    metrics.TryRemove(name, out _); hosts.TryRemove(name, out _);
  }
  public async Task<string[]> ListCollectionsAsync()
  {
    var response = await Send(HttpMethod.Get, Indexes);
    return (response["indexes"]?.AsArray() ?? []).Select(item => item!["name"]!.ToString()).Where(n => n.StartsWith(prefix, StringComparison.Ordinal)).Select(n => n[prefix.Length..]).Order(StringComparer.Ordinal).ToArray();
  }
  static object Vector(VectorRecord record)
  {
    JsonObject metadata = record.Metadata?.DeepClone().AsObject() ?? new();
    if (record.Content != null) metadata["_content"] = record.Content;
    return new { id = record.Id, values = record.Embedding, metadata };
  }
  public async Task UpsertAsync(string collection, VectorRecord[] records)
  {
    if (records.Length == 0) return;
    string host = await Host(collection);
    foreach (var batch in records.Chunk(100)) await Send(HttpMethod.Post, host + "/vectors/upsert", new { vectors = batch.Select(Vector), @namespace = Namespace });
  }
  static VectorRecord Record(JsonNode item)
  {
    var metadata = item["metadata"]?.DeepClone().AsObject();
    string? content = metadata?["_content"]?.ToString();
    metadata?.Remove("_content");
    return new(item["id"]!.ToString(), item["values"]?.Deserialize<double[]>() ?? [], metadata?.Count > 0 ? metadata : null, content);
  }
  public async Task<VectorMatch[]> QueryAsync(VectorQuery query)
  {
    var host = await Host(query.Collection);
    var body = new JsonObject { ["namespace"] = Namespace, ["topK"] = query.TopK, ["includeMetadata"] = true, ["includeValues"] = true, ["vector"] = JsonSerializer.SerializeToNode(query.Embedding) };
    if (query.Filter is { Length: > 0 } filters)
    {
      var conditions = filters.Select(f => new JsonObject { [f.Field] = new JsonObject { ["$" + f.Operator] = f.Value.DeepClone() } }).ToArray();
      body["filter"] = conditions.Length == 1 ? conditions[0] : new JsonObject { ["$and"] = new JsonArray(conditions) };
    }
    var response = await Send(HttpMethod.Post, host + "/query", body);
    List<VectorMatch> result = [];
    foreach (var item in response["matches"]?.AsArray() ?? [])
    {
      double score = item!["score"]?.GetValue<double>() ?? 0;
      if (metrics[query.Collection] == "euclidean") score = 1 / (1 + score);
      if (score < query.MinScore) continue;
      result.Add(new(Record(item), score));
    }
    return result.ToArray();
  }
  public async Task<VectorRecord[]> FetchAsync(string collection, string[] ids)
  {
    if (ids.Length == 0) return [];
    string query = string.Join("&", ids.Select(id => "ids=" + Uri.EscapeDataString(id)));
    var response = await Send(HttpMethod.Get, await Host(collection) + "/vectors/fetch?" + query + "&namespace=" + Namespace);
    return (response["vectors"]?.AsObject() ?? new()).Select(pair => Record(pair.Value!)).ToArray();
  }
  public async Task DeleteAsync(string collection, string[] ids)
  {
    if (ids.Length > 0) await Send(HttpMethod.Post, await Host(collection) + "/vectors/delete", new { ids, @namespace = Namespace });
  }
}
