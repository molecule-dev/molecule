using StackExchange.Redis;
using Molecule.Core;

namespace Molecule.Api;

public sealed class RedisRateLimit(IConnectionMultiplexer connection, TimeProvider? clock = null, string prefix = "rl:", bool failOpen = false, ILogger<RedisRateLimit>? logger = null) : IRateLimit
{
  private volatile LimitOptions config = new();
  private long Now => (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  private const string Script = """
    redis.call('ZREMRANGEBYSCORE',KEYS[1],0,ARGV[1])
    local used=redis.call('ZCARD',KEYS[1])
    local cost=tonumber(ARGV[4])
    if cost==0 then return {0,used} end
    if used+cost>tonumber(ARGV[3]) then return {0,used} end
    for i=1,cost do
      redis.call('ZADD',KEYS[1],ARGV[2],ARGV[6]..':'..i)
    end
    redis.call('PEXPIRE',KEYS[1],ARGV[5])
    return {1,used+cost}
    """;
  private async Task<LimitResult> Apply(string key, long cost, LimitOptions? options)
  {
    var current = config;
    var limits = (options ?? current).Validate();
    if (cost > 1000 && cost <= limits.Max) throw new ArgumentException("A Redis rate limit operation can consume at most 1000 tokens");
    var now = Now;
    try
    {
      var reply = (RedisResult[]?)await connection.GetDatabase().ScriptEvaluateAsync(Script, [prefix + current.Key(key)], [now - limits.WindowMs, now, limits.Max, cost, limits.WindowMs, Guid.NewGuid().ToString()]);
      if (reply?.Length != 2 || (long)reply[0] is not (0 or 1) || (long)reply[1] < 0) throw new InvalidDataException("Invalid Redis consume result");
      var count = (long)reply[1];
      return limits.Result(cost == 0 ? count < limits.Max : (long)reply[0] == 1, count, now, now);
    }
    catch (Exception e) when (e is RedisException or TimeoutException or InvalidDataException or ObjectDisposedException)
    {
      logger?.LogWarning("Redis rate-limit operation failed, failOpen={FailOpen}", failOpen);
      return limits.Result(failOpen && Math.Max(1, cost) <= limits.Max, failOpen ? 0 : limits.Max, now, now);
    }
  }
  public Task<LimitResult> Check(string key) => Apply(key, 0, null);
  public Task<LimitResult> ConsumeRoute(string key, RouteLimits limits)
  {
    var current = config;
    return Consume(key, limits.Cost, current with { WindowMs = limits.WindowMs ?? current.WindowMs, Max = limits.Max ?? current.Max });
  }
  public Task<LimitResult> Consume(string key, long cost = 1, LimitOptions? options = null)
  {
    (options ?? config).Validate();
    LimitOptions.ValidateCost(cost);
    return Apply(key, cost, options);
  }
  public Task Reset(string key) => connection.GetDatabase().KeyDeleteAsync(prefix + config.Key(key));
  public async Task<long> GetRemaining(string key) => (await Check(key)).Remaining;
  public async Task Refund(string key, long cost = 1)
  {
    if (!LimitOptions.Refundable(cost)) return;
    try { await connection.GetDatabase().SortedSetRemoveRangeByRankAsync(prefix + config.Key(key), -cost, -1); }
    catch (Exception e) when (e is RedisException or TimeoutException or ObjectDisposedException) { logger?.LogWarning("Redis refund failed. Token remains counted."); }
  }
  public void Configure(LimitOptions options) => config = options.Validate();
}
