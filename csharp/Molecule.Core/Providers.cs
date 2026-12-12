namespace Molecule.Core;

public interface ICache
{
  Task<T?> GetAsync<T>(string key);
  Task SetAsync<T>(string key, T value, int ttlSeconds = 0);
  Task SetAsync<T>(string key, T value, CacheOptions? options) => SetAsync(key, value, options?.Ttl ?? 0);
  Task<bool> DeleteAsync(string key);
  Task<bool> HasAsync(string key);
}

public interface IMessageQueue : IQueueProvider
{
  IQueue IQueueProvider.Queue(string name) => new NamedQueue(this, name);
  Task SendAsync<T>(string queue, T message, CancellationToken cancel = default);
  Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default);
}

public sealed record Mail(string From, string To, string Subject, string Text);
public interface IEmailTransport
{
  Task SendAsync(Mail mail, CancellationToken cancel = default);
}
public interface IAnalytics
{
  Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default);
}
public interface ISecrets
{
  Task<string?> GetAsync(string name, CancellationToken cancel = default);
}

public sealed record SearchDocument(string Id, string Title);
public interface ISearch
{
  Task CreateAsync(string index);
  Task IndexAsync(string index, SearchDocument document);
  Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query);
  Task DropAsync(string index);
}

public sealed record VectorRecord(string Id, double[] Embedding, System.Text.Json.Nodes.JsonObject? Metadata = null, string? Content = null);
public sealed record VectorMatch(VectorRecord Record, double Score);
public sealed record VectorFilter(string Field, string Operator, System.Text.Json.Nodes.JsonNode Value);
public sealed record VectorQuery(string Collection, double[] Embedding, int TopK = 10, double? MinScore = null, VectorFilter[]? Filter = null);
public interface IVectorStore
{
  Task CreateCollectionAsync(string name, int dimension, string metric = "cosine");
  Task DeleteCollectionAsync(string name);
  Task<string[]> ListCollectionsAsync();
  Task UpsertAsync(string collection, VectorRecord[] records);
  Task<VectorMatch[]> QueryAsync(VectorQuery query);
  Task<VectorRecord[]> FetchAsync(string collection, string[] ids);
  Task DeleteAsync(string collection, string[] ids);
  Task<Guid> CreateAsync(string collection);
  Task UpsertAsync(Guid id, string[] ids, float[][] embeddings);
  Task<string[]> NearestAsync(Guid id, float[] vector, int limit);
  Task DropAsync(string collection);
}

public sealed class UploadRefusedException(string type) : Exception($"Files of type {type} cannot be uploaded.")
{
  public int Status => 415;
  public string ErrorKey => "uploads.error.fileTypeBlocked";
}

public interface IUploads
{
  Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default);
  Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default);
  Task DeleteFileAsync(string id, CancellationToken cancel = default);
}
