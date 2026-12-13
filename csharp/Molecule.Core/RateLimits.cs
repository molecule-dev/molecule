using Microsoft.AspNetCore.Http;
using System.Globalization;
namespace Molecule.Core;

public sealed record LimitOptions(long WindowMs = 60000, long Max = 100, string? KeyPrefix = null, bool SkipFailedRequests = false, bool SkipSuccessfulRequests = false)
{
  public LimitOptions Validate()
  {
    if (WindowMs <= 0 || WindowMs > 9007199254740991 || Max < 0 || Max > 9007199254740991) throw new ArgumentException("Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer");
    return this;
  }
  public LimitOptions Merge(LimitOptions options) => (options with { KeyPrefix = options.KeyPrefix ?? KeyPrefix }).Validate();
  public static void ValidateCost(long cost)
  {
    if (cost <= 0 || cost > 9007199254740991) throw new ArgumentException("Rate limit cost must be a positive safe integer");
  }
  public static bool Refundable(long cost) => cost > 9007199254740991 ? throw new ArgumentException("Refund cost must be a safe integer") : cost > 0;
  public string Key(string key) => string.IsNullOrEmpty(KeyPrefix) ? key : KeyPrefix + ":" + key;
  public LimitResult Result(bool allowed, long consumed, long start, long now) => new(allowed, Math.Max(0, Max - consumed), Max, DateTimeOffset.FromUnixTimeMilliseconds(start + WindowMs), allowed ? null : Math.Max(1, (long)Math.Ceiling((start + WindowMs - now) / 1000d)));
}
public sealed record LimitResult(bool Allowed, long Remaining, long Total, DateTimeOffset ResetAt, long? RetryAfter = null)
{
  public void SetHeaders(HttpResponse response)
  {
    response.Headers["RateLimit-Limit"] = Total.ToString(CultureInfo.InvariantCulture);
    response.Headers["RateLimit-Remaining"] = Remaining.ToString(CultureInfo.InvariantCulture);
    response.Headers["RateLimit-Reset"] = Math.Ceiling(ResetAt.ToUnixTimeMilliseconds() / 1000d).ToString(CultureInfo.InvariantCulture);
    if (!Allowed) response.Headers.RetryAfter = (RetryAfter ?? 1).ToString(CultureInfo.InvariantCulture);
  }
}
public sealed record RouteLimits(long? WindowMs = null, long? Max = null, long Cost = 1);
public interface IRateLimit
{
  Task<LimitResult> Check(string key);
  Task<LimitResult> Consume(string key, long cost = 1, LimitOptions? options = null);
  Task<LimitResult> ConsumeRoute(string key, RouteLimits limits);
  Task Reset(string key);
  Task<long> GetRemaining(string key);
  Task Refund(string key, long cost = 1);
  void Configure(LimitOptions options);
}
public sealed class RateLimits(Bonds bonds) : IRateLimit
{
  private readonly ProviderAccess<IRateLimit> access = new(bonds, "rate-limit", "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider).");
  public IRateLimit GetProvider() => access.RequireProvider();
  public bool HasProvider() => access.HasProvider();
  public void SetProvider(IRateLimit value) => access.SetProvider(value);
  public Task<LimitResult> Check(string key) => GetProvider().Check(key);
  public Task<LimitResult> Consume(string key, long cost = 1, LimitOptions? options = null) => GetProvider().Consume(key, cost, options);
  public Task<LimitResult> ConsumeRoute(string key, RouteLimits limits) => GetProvider().ConsumeRoute(key, limits);
  public Task Reset(string key) => GetProvider().Reset(key);
  public Task<long> GetRemaining(string key) => GetProvider().GetRemaining(key);
  public Task Refund(string key, long cost = 1) => GetProvider().Refund(key, cost);
  public void Configure(LimitOptions options) => GetProvider().Configure(options);
  public Func<HttpContext, RequestDelegate, Task> Middleware(LimitOptions? options = null) => async (http, next) =>
  {
    var provider = GetProvider();
    var key = (options?.KeyPrefix ?? "") + (http.Connection.RemoteIpAddress?.ToString() ?? "unknown");
    var result = await provider.Consume(key, 1, options);
    result.SetHeaders(http.Response);
    if (!result.Allowed)
    {
      http.Response.StatusCode = 429;
      await http.Response.WriteAsJsonAsync(new { error = new Translation(bonds).T("rateLimit.error.tooManyRequests", defaultValue: "Too many requests. Please try again later.") });
      return;
    }
    if (options is { SkipFailedRequests: true } or { SkipSuccessfulRequests: true })
      http.Response.OnCompleted(async () =>
      {
        if (http.Response.StatusCode >= 400 ? options.SkipFailedRequests : options.SkipSuccessfulRequests)
          try { await provider.Refund(key); } catch (Exception) {/* Keep the consumed token on provider failure. */}
      });
    await next(http);
  };
}
public sealed class MemoryRateLimit(TimeProvider? clock = null) : IRateLimit
{
  private readonly OrderedDictionary<string, Bucket> store = [];
  private sealed record Bucket(long Start, long Consumed, LimitOptions Options);
  private LimitOptions config = new();
  private long Now => (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  private Bucket Get(string key, LimitOptions options, long now)
  {
    if (store.TryGetValue(key, out var existing))
    {
      if (now - existing.Start < existing.Options.WindowMs) return existing;
      store.Remove(key);
    }
    if (store.Count >= 10000)
    {
      var earliest = store.GetAt(0).Value;
      foreach (var (candidate, bucket) in store)
      {
        if (now - bucket.Start >= bucket.Options.WindowMs)
        {
          store.Remove(candidate);
          return new(now, 0, options);
        }
        if (bucket.Start + bucket.Options.WindowMs < earliest.Start + earliest.Options.WindowMs) earliest = bucket;
      }
      return new(earliest.Start, options.Max, options with { WindowMs = earliest.Options.WindowMs });
    }
    return new(now, 0, options);
  }
  public Task<LimitResult> Check(string key)
  {
    lock (store)
    {
      var now = Now;
      var bucket = Get(config.Key(key), config, now);
      return Task.FromResult(bucket.Options.Result(bucket.Consumed < bucket.Options.Max, bucket.Consumed, bucket.Start, now));
    }
  }
  public Task<LimitResult> Consume(string key, long cost = 1, LimitOptions? options = null) => ConsumeRoute(key, new(options?.WindowMs, options?.Max, cost));
  public Task<LimitResult> ConsumeRoute(string key, RouteLimits limits)
  {
    LimitOptions.ValidateCost(limits.Cost);
    lock (store)
    {
      LimitOptions Resolve(LimitOptions prior) => prior with { WindowMs = limits.WindowMs ?? prior.WindowMs, Max = limits.Max ?? prior.Max };
      var fullKey = config.Key(key);
      var now = Now;
      var bucket = Get(fullKey, Resolve(config).Validate(), now);
      var settings = Resolve(bucket.Options);
      var allowed = bucket.Consumed + limits.Cost <= settings.Max;
      if (allowed) store[fullKey] = bucket = bucket with { Consumed = bucket.Consumed + limits.Cost, Options = settings };
      return Task.FromResult(settings.Result(allowed, bucket.Consumed, bucket.Start, now));
    }
  }
  public Task Reset(string key) { lock (store) store.Remove(config.Key(key)); return Task.CompletedTask; }
  public async Task<long> GetRemaining(string key) => (await Check(key)).Remaining;
  public Task Refund(string key, long cost = 1)
  {
    if (!LimitOptions.Refundable(cost)) return Task.CompletedTask;
    lock (store)
    {
      var full = config.Key(key);
      if (store.TryGetValue(full, out var bucket) && Now - bucket.Start < bucket.Options.WindowMs)
      {
        if (cost >= bucket.Consumed) store.Remove(full);
        else store[full] = bucket with { Consumed = bucket.Consumed - cost };
      }
    }
    return Task.CompletedTask;
  }
  public void Configure(LimitOptions options) { lock (store) config = config.Merge(options); }
}
