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
