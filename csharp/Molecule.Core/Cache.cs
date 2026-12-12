using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed record CacheOptions(int? Ttl = null, IReadOnlyList<string>? Tags = null);
public interface IAtomicCache : ICache
{
  Task<T> GetOrSetAsync<T>(string key, Func<Task<T>> factory, CacheOptions? options);
}
public sealed class Cache(Bonds registry) : ProviderFacade<ICache>(registry, "cache", "Cache provider not configured. Call setProvider() first.")
{
  public Task<T?> GetAsync<T>(string key) => GetProvider().GetAsync<T>(key);
  public Task SetAsync<T>(string key, T value, CacheOptions? options = null) => GetProvider().SetAsync(key, value, options);
  public Task<bool> DeleteAsync(string key) => GetProvider().DeleteAsync(key);
  public Task<bool> HasAsync(string key) => GetProvider().HasAsync(key);
  public async Task<T> GetOrSetAsync<T>(string key, Func<Task<T>> factory, CacheOptions? options = null)
  {
    var provider = GetProvider();
    if (provider is IAtomicCache native) return await native.GetOrSetAsync(key, factory, options);
    var cached = await provider.GetAsync<T>(key);
    if (cached is not null && (!typeof(T).IsValueType || !EqualityComparer<T>.Default.Equals(cached, default!))) return cached;
    if (await provider.HasAsync(key)) return cached!;
    var value = await factory();
    await provider.SetAsync(key, value, options);
    return value;
  }
}
