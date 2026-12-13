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
  string[] ListQueues();
  Task<IManagedQueue> CreateQueueAsync(string name, QueueCreateOptions? options = null);
  Task DeleteQueueAsync(string name);
  Task SendAsync<T>(string queue, T message, CancellationToken cancel = default);
  Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default);
}

public sealed record Mail(string From, string To, string Subject, string Text);
public interface IEmailTransport
{
  Task SendAsync(Mail mail, CancellationToken cancel = default);
  async Task<EmailSendResult> SendMail(EmailMessage message)
  {
    if (message.To.Length != 1 || message.Cc != null || message.Bcc != null || message.ReplyTo != null ||
        message.Headers != null || message.Attachments != null || message.Html != null || message.Text == null ||
        message.From.Name != null || message.To[0].Name != null)
      throw new NotSupportedException("This transport requires a single recipient and plain text.");
    await SendAsync(new(message.From.Address, message.To[0].Address, message.Subject, message.Text));
    return new([message.To[0].Address], []);
  }
}
public interface IAnalytics : IAnalyticsEvents
{
  Task IAnalyticsEvents.Track(AnalyticsEvent item) => TrackAsync(item.Name, item.UserId ?? item.AnonymousId ?? "", item.Properties ?? new Dictionary<string, object>());
  Task IAnalyticsEvents.Identify(AnalyticsUser user) => TrackAsync("$identify", user.UserId, new Dictionary<string, object> { { "user", user } });
  Task IAnalyticsEvents.Page(AnalyticsPage page) => TrackAsync("$pageview", page.UserId ?? page.AnonymousId ?? "", new Dictionary<string, object> { { "page", page } });
  Task Group(string groupId, IReadOnlyDictionary<string, object>? traits = null) => Task.FromException(new InvalidOperationException("Analytics provider does not support group()."));
  Task Reset() => Task.CompletedTask;
  Task Flush() => Task.CompletedTask;
  Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default) =>
    Track(new AnalyticsEvent(name, properties, UserId: userId));
}
public interface ISecrets
{
  string Name => "secrets";
  async Task<Dictionary<string, string?>> GetManyAsync(string[] keys, CancellationToken cancel = default)
  {
    Dictionary<string, string?> result = [];
    foreach (var key in keys) result[key] = await GetAsync(key, cancel);
    return result;
  }
  Task SetAsync(string key, string value, CancellationToken cancel = default) => Task.FromException(new NotSupportedException("Secrets provider does not support set()."));
  Task DeleteAsync(string key, CancellationToken cancel = default) => Task.FromException(new NotSupportedException("Secrets provider does not support delete()."));
  Task<bool> IsAvailable(CancellationToken cancel = default) => Task.FromResult(true);
  async Task SyncToEnv(string[] keys, CancellationToken cancel = default)
  {
    foreach (var (key, value) in await GetManyAsync(keys, cancel))
      if (value != null) Environment.SetEnvironmentVariable(key, value);
  }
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
  Task CreateCollectionAsync(string name, int dimension) => CreateCollectionAsync(name, dimension, "cosine");
  Task CreateCollectionAsync(string name, int dimension, string metric = "cosine");
  Task DeleteCollectionAsync(string name);
  Task<string[]> ListCollectionsAsync();
  Task UpsertAsync(string collection, VectorRecord[] records);
  Task<VectorMatch[]> QueryAsync(VectorQuery query);
  Task<VectorRecord[]> FetchAsync(string collection, string[] ids);
  Task DeleteAsync(string collection, string[] ids);
}

public sealed class UploadRefusedException(string type) : Exception($"Files of type {type} cannot be uploaded.")
{
  public int Status => 415;
  public string ErrorKey => "uploads.error.fileTypeBlocked";
}

public interface IUploads
{
  Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default);
  Task<string> UploadAsync(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default) => UploadAsync(stream, info.MimeType, allowActiveTypes, cancel);
  Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default);
  Task DeleteFileAsync(string id, CancellationToken cancel = default);
  Task AbortUpload(string id, CancellationToken cancel = default) =>
    this is IUploadAbortById abortable ? abortable.AbortUpload(id) : Task.CompletedTask;
}
