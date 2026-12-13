using StackExchange.Redis;
using Molecule.Core;

namespace Molecule.Api;

public sealed class RedisRateLimit : IRateLimit
{
  private readonly IConnectionMultiplexer connection;
  private readonly TimeProvider? clock;
  private readonly string prefix;
  private readonly bool failOpen;
  private readonly ILogger<RedisRateLimit>? logger;
  private readonly AnalyticsApi? analytics;
  private readonly Lock configGate = new();
  private volatile LimitOptions config = new();

  public RedisRateLimit(
    IConnectionMultiplexer connection,
    TimeProvider? clock = null,
    string prefix = "rl:",
    bool failOpen = false,
    ILogger<RedisRateLimit>? logger = null,
    AnalyticsApi? analytics = null)
  {
    this.connection = connection;
    this.clock = clock;
    this.prefix = prefix;
    this.failOpen = failOpen;
    this.logger = logger;
    this.analytics = analytics;
    if (analytics != null)
      connection.ConnectionFailed += (_, args) => _ = ReportFailure("connect", args.Exception);
  }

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

  private Task ReportFailure(string operation, Exception? cause) =>
    analytics?.TrackBondFailure(
      "rate-limit-redis",
      operation,
      new { name = cause?.GetType().Name ?? "Error" },
      $"Redis {operation} failed") ?? Task.CompletedTask;

  public static (bool Allowed, long Count) ValidateConsumeReply(RedisResult[]? reply, long cost, long max)
  {
    if (reply?.Length != 2) throw new InvalidDataException("Invalid Redis consume result");
    long flag;
    long count;
    try
    {
      flag = (long)reply[0];
      count = (long)reply[1];
    }
    catch (Exception e) { throw new InvalidDataException("Invalid Redis consume result", e); }
    if (flag is not (0 or 1) || count < 0 || (flag == 1 && (count < cost || count > max)))
      throw new InvalidDataException("Invalid Redis consume result");
    return (flag == 1, count);
  }

  private async Task<LimitResult> Apply(string key, long cost, LimitOptions? options, string operation)
  {
    var current = config;
    var limits = (options ?? current).Validate();
    if (cost > 1000 && cost <= limits.Max) throw new ArgumentException("A Redis rate limit operation can consume at most 1000 tokens");
    var now = Now;
    try
    {
      var reply = (RedisResult[]?)await connection.GetDatabase().ScriptEvaluateAsync(Script, [prefix + current.Key(key)], [now - limits.WindowMs, now, limits.Max, cost, limits.WindowMs, Guid.NewGuid().ToString()]);
      var (admitted, count) = ValidateConsumeReply(reply, cost, limits.Max);
      return limits.Result(cost == 0 ? count < limits.Max : admitted, count, now, now);
    }
    catch (Exception e) when (e is RedisException or TimeoutException or InvalidDataException or ObjectDisposedException)
    {
      await ReportFailure(operation, e);
      logger?.LogWarning("Redis rate-limit operation failed, failOpen={FailOpen}", failOpen);
      return limits.Result(failOpen && Math.Max(1, cost) <= limits.Max, failOpen ? 0 : limits.Max, now, now);
    }
  }
  public Task<LimitResult> Check(string key) => Apply(key, 0, null, "check");
  public Task<LimitResult> ConsumeRoute(string key, RouteLimits limits)
  {
    var current = config;
    return Consume(key, limits.Cost, current with { WindowMs = limits.WindowMs ?? current.WindowMs, Max = limits.Max ?? current.Max });
  }
  public Task<LimitResult> Consume(string key, long cost = 1, LimitOptions? options = null)
  {
    (options ?? config).Validate();
    LimitOptions.ValidateCost(cost);
    return Apply(key, cost, options, "consume");
  }
  public async Task Reset(string key)
  {
    try { await connection.GetDatabase().KeyDeleteAsync(prefix + config.Key(key)); }
    catch (Exception e)
    {
      await ReportFailure("reset", e);
      throw;
    }
  }
  public async Task<long> GetRemaining(string key) => (await Apply(key, 0, null, "getRemaining")).Remaining;
  public async Task Refund(string key, long cost = 1)
  {
    if (!LimitOptions.Refundable(cost)) return;
    try { await connection.GetDatabase().SortedSetRemoveRangeByRankAsync(prefix + config.Key(key), -cost, -1); }
    catch (Exception e) when (e is RedisException or TimeoutException or ObjectDisposedException)
    {
      await ReportFailure("refund", e);
      logger?.LogWarning("Redis refund failed. Token remains counted.");
    }
  }
  public void Configure(LimitOptions options)
  {
    lock (configGate) config = config.Merge(options);
  }
}
