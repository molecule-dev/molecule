namespace Molecule.Core;

public interface ICache
{
  Task<T?> GetAsync<T>(string key);
  Task SetAsync<T>(string key, T value, int ttlSeconds = 0);
  Task<bool> DeleteAsync(string key);
  Task<bool> HasAsync(string key);
}

public interface IMessageQueue
{
  Task SendAsync<T>(string queue, T message, CancellationToken cancel = default);
  Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default);
}
