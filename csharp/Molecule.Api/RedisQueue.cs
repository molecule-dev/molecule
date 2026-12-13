using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;
using StackExchange.Redis;

namespace Molecule.Api;

public sealed class RedisQueue(IConnectionMultiplexer connection, string prefix = "molecule:queue:", ILogSink? logger = null) : IMessageQueue, IAsyncDisposable
{
  readonly Dictionary<string, RedisChannelQueue> queues = [];
  public static ConfigurationOptions ConnectionOptions(IConfiguration config)
  {
    if (config["REDIS_CONNECTION"] is { Length: > 0 } explicitConfig) return ConfigurationOptions.Parse(explicitConfig);
    if (config["REDIS_URL"] is { Length: > 0 } url)
    {
      if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("redis" or "rediss")) throw new ArgumentException("Expected a redis or rediss URL.");
      var options = new ConfigurationOptions { Ssl = uri.Scheme == "rediss" };
      options.EndPoints.Add(uri.Host, uri.Port > 0 ? uri.Port : 6379);
      if (uri.UserInfo != "")
      {
        var credentials = uri.UserInfo.Split(':', 2);
        if (credentials.Length == 2 && credentials[0] != "") options.User = Uri.UnescapeDataString(credentials[0]);
        options.Password = Uri.UnescapeDataString(credentials[^1]);
      }
      if (uri.AbsolutePath.Length > 1) options.DefaultDatabase = int.Parse(uri.AbsolutePath.Trim('/'));
      return options;
    }
    var result = new ConfigurationOptions { Password = config["REDIS_PASSWORD"] };
    result.EndPoints.Add(config["REDIS_HOST"] ?? "localhost", config.GetValue("REDIS_PORT", 6379));
    return result;
  }
  public static void RegisterLifecycle(ProcessLifecycle lifecycle, Func<RedisQueue> resolve)
  {
    RedisQueue? initialized = null;
    lifecycle.RegisterReadinessCheck(new("queue", async () =>
    {
      initialized = resolve(); await initialized.PingAsync(); return new CheckResult();
    }, 1000, false, "Redis answers a queue command"));
    lifecycle.RegisterShutdownHook(new("queue", async _ => { if (initialized != null) await initialized.DisposeAsync(); }, 10, 10000));
  }
  public RedisChannelQueue Queue(string name)
  {
    if (!Regex.IsMatch(name, @"\A[a-zA-Z0-9._-]+\z") || !Regex.IsMatch(prefix, @"\A[a-zA-Z0-9:._-]+\z")) throw new ArgumentException("Invalid Redis queue name or prefix.");
    lock (queues)
    {
      if (!queues.TryGetValue(name, out var channel)) queues[name] = channel = new(connection.GetDatabase(), name, prefix + ":" + name + ":", logger);
      return channel;
    }
  }
  IQueue IQueueProvider.Queue(string name) => Queue(name);
  public string[] ListQueues() { lock (queues) return queues.Keys.ToArray(); }
  public Task<IManagedQueue> CreateQueueAsync(string name, QueueCreateOptions? options = null) => Task.FromResult<IManagedQueue>(Queue(name));
  public async Task DeleteQueueAsync(string name)
  {
    var channel = Queue(name);
    await channel.DisposeAsync();
    var database = connection.GetDatabase();
    try
    {
      foreach (var endpoint in connection.GetEndPoints())
      {
        var server = connection.GetServer(endpoint);
        if (server.IsReplica) continue;
        await foreach (var key in server.KeysAsync(database.Database, channel.Root + "*")) await database.KeyDeleteAsync(key);
      }
    }
    catch (Exception e) when (e is RedisConnectionException or RedisTimeoutException)
    {
      throw new InvalidOperationException($"Redis queue \"{name}\" is unreachable — check REDIS_URL (or REDIS_HOST/REDIS_PORT/REDIS_PASSWORD).", e);
    }
    lock (queues) queues.Remove(name);
  }
  public Task PingAsync() => connection.GetDatabase().PingAsync();
  public async Task SendAsync<T>(string queue, T message, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    await Queue(queue).SendAsync(new() { ["body"] = JsonSerializer.SerializeToNode(message) });
  }
  public async Task<T?> ReceiveAsync<T>(string queue, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    var channel = Queue(queue);
    if (await channel.Claim() is not { } job) return default;
    try
    {
      var value = job.Data["body"] is { } body ? body.Deserialize<T>() : default;
      await channel.Settle(job, false); return value;
    }
    catch { await channel.Settle(job, true); throw; }
  }
  public async ValueTask DisposeAsync()
  {
    RedisChannelQueue[] channels;
    lock (queues) { channels = queues.Values.ToArray(); queues.Clear(); }
    foreach (var channel in channels) await channel.DisposeAsync();
  }
}

public sealed class RedisChannelQueue(IDatabase db, string name, string root, ILogSink? logger = null) : IManagedQueue, IAsyncDisposable
{
  public string Name => name;
  internal string Root => root;
  readonly CancellationTokenSource lifetime = new();
  readonly List<Task> workers = [];
  readonly ConcurrentDictionary<JsonObject, bool> active = new(ReferenceEqualityComparer.Instance);
  internal sealed record Job(JsonObject Data, string Token, string Id);
  // BullMQ stores the newest item at the head. Peeking reads from the head, workers claim from the tail.
  const string Script = """
    local q = KEYS[1]
    local op = ARGV[1]
    local t = redis.call('TIME')
    local now = tonumber(t[1])*1000 + math.floor(tonumber(t[2])/1000)
    local wait, active, delayed = q..'wait', q..'active', q..'delayed'
    local function read(id)
      local data = redis.call('HMGET',q..id,'data','timestamp','atm')
      return {id,data[1],data[2],data[3] or '0'}
    end
    if op=='send' then
      for i=2,#ARGV,4 do
        local id=ARGV[i]
        local seq=redis.call('INCR',q..'id')
        if redis.call('EXISTS',q..id)==0 then
          local delay=tonumber(ARGV[i+2])
          redis.call('HSET',q..id,'name','message','data',ARGV[i+1],'opts',ARGV[i+3],'timestamp',now,'priority',0,'delay',delay)
          if delay>0 then
            redis.call('ZADD',delayed,(now+delay)*4096+seq%4096,id)
            redis.call('ZADD',q..'marker','LT',now+delay,'1')
          else
            redis.call('LPUSH',wait,id)
            redis.call('ZADD',q..'marker',0,'0')
          end
        end
      end
      return 1
    end
    if op=='size' then return redis.call('LLEN',wait)+redis.call('LLEN',active)+redis.call('ZCARD',delayed) end
    if op=='peek' then
      local rows={}
      for _,id in ipairs(redis.call('LRANGE',wait,0,tonumber(ARGV[2])-1)) do table.insert(rows,read(id)) end
      return rows
    end
    if op=='ack' then
      local id=ARGV[2]
      if redis.call('LREM',wait,0,id)>0 then redis.call('DEL',q..id) end
      return 1
    end
    if op=='purge' then
      for _,id in ipairs(redis.call('LRANGE',wait,0,-1)) do redis.call('DEL',q..id) end
      redis.call('DEL',wait)
      return 1
    end
    if op=='claim' then
      for _,id in ipairs(redis.call('ZRANGEBYSCORE',delayed,'-inf',(now+1)*4096-1,'LIMIT',0,256)) do
        redis.call('ZREM',delayed,id)
        redis.call('HSET',q..id,'delay',0)
        redis.call('LPUSH',wait,id)
      end
      for _,id in ipairs(redis.call('LRANGE',active,0,-1)) do
        if redis.call('EXISTS',q..id..':lock')==0 then
          redis.call('LREM',active,1,id)
          redis.call('RPUSH',wait,id)
        end
      end
      local id=redis.call('RPOPLPUSH',wait,active)
      if not id then return false end
      redis.call('SET',q..id..':lock',ARGV[2],'PX',30000)
      redis.call('HSET',q..id,'processedOn',now)
      redis.call('HINCRBY',q..id,'ats',1)
      return read(id)
    end
    local id=ARGV[2]
    local lock=q..id..':lock'
    if redis.call('GET',lock)~=ARGV[3] then return 0 end
    if op=='renew' then return redis.call('PEXPIRE',lock,30000) end
    redis.call('DEL',lock)
    redis.call('LREM',active,1,id)
    local attempt=redis.call('HINCRBY',q..id,'atm',1)
    if op=='retry' and attempt<3 then
      local delay=1000*2^(attempt-1)
      redis.call('HSET',q..id,'delay',delay)
      redis.call('ZADD',delayed,(now+delay)*4096,id)
      redis.call('ZADD',q..'marker','LT',now+delay,'1')
    else
      local state=op=='retry' and 'failed' or 'completed'
      redis.call('HSET',q..id,'finishedOn',now)
      redis.call('ZADD',q..state,now,id)
    end
    return 1
    """;
  async Task<RedisResult> Run(params RedisValue[] args)
  {
    try { return await db.ScriptEvaluateAsync(Script, [root], args); }
    catch (Exception e) when (e is RedisConnectionException or RedisTimeoutException) { throw new InvalidOperationException($"Redis queue \"{name}\" is unreachable — check REDIS_URL (or REDIS_HOST/REDIS_PORT/REDIS_PASSWORD).", e); }
  }
  public async Task<string> SendAsync(JsonObject message) => (await SendBatchAsync([message]))[0];
  public async Task<string[]> SendBatchAsync(IEnumerable<JsonObject> batch)
  {
    List<string> ids = [];
    List<RedisValue> args = ["send"];
    foreach (var message in batch)
    {
      var id = message["id"]?.ToString() ?? message["deduplicationId"]?.ToString() ?? Guid.NewGuid().ToString();
      if (id == "" || id.Contains(':') || id is "id" or "meta" or "wait" or "active" or "marker" or "delayed" or "failed" or "completed" or "events" or "paused" or "stalled" or "prioritized") throw new ArgumentException("Invalid Redis queue job id.");
      var envelope = new JsonObject { ["__molecule_queue_envelope"] = 1, ["body"] = message["body"]?.DeepClone() };
      if (message["attributes"] is { } attrs) envelope["attributes"] = attrs.DeepClone();
      long delay = checked((long)Math.Max(0, (message["delaySeconds"]?.Deserialize<double>() ?? 0) * 1000));
      var options = JsonSerializer.Serialize(new { jobId = id, attempts = 3, delay, backoff = new { type = "exponential", delay = 1000 } });
      ids.Add(id);
      args.AddRange([id, envelope.ToJsonString(), delay, options]);
    }
    if (ids.Count > 0) await Run(args.ToArray());
    return ids.ToArray();
  }
  static JsonObject Decode(RedisResult row)
  {
    var fields = (RedisResult[])row!;
    var raw = JsonNode.Parse(fields![1].ToString());
    var envelope = raw as JsonObject;
    if (envelope?["__molecule_queue_envelope"] is not JsonValue ver || ver.GetValueKind() != JsonValueKind.Number || !ver.TryGetValue<int>(out var version) || version != 1)
      envelope = null;
    var delivery = new JsonObject
    {
      ["id"] = fields[0].ToString(),
      ["receiptHandle"] = fields[0].ToString(),
      ["body"] = (envelope == null ? raw : envelope["body"])?.DeepClone(),
      ["receiveCount"] = (int)fields[3] + 1
    };
    if (!fields[2].IsNull && long.TryParse(fields[2].ToString(), out var ts) && ts != 0)
      delivery["sentTimestamp"] = DateTimeOffset.FromUnixTimeMilliseconds(ts).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
    if (envelope?["attributes"] is { } attrs) delivery["attributes"] = attrs.DeepClone();
    return delivery;
  }
  public async Task<JsonArray> ReceiveAsync(JsonObject? options = null)
  {
    if (options?["visibilityTimeout"]?.Deserialize<double>() is > 0)
    {
      logger?.Write(
        Severity.Warn,
        $"Redis queue \"{name}\".receive({{ visibilityTimeout }}) has no effect — receive() is a PEEK (getJobs('waiting')), not a lease. The job is not locked, so a concurrently running subscribe() worker can pick up and process the same job. Use subscribe() for real single-consumer delivery.");
    }
    int max = options?["maxMessages"]?.GetValue<int>() ?? 10;
    if (max <= 0) return [];
    var rows = (RedisResult[]?)await Run("peek", max) ?? [];
    return new JsonArray(rows.Select(Decode).ToArray());
  }
  public async Task AckAsync(JsonObject delivery)
  {
    if (!active.ContainsKey(delivery)) await Run("ack", delivery["receiptHandle"]!.ToString());
  }
  public Task NackAsync(JsonObject delivery)
  {
    active.TryUpdate(delivery, true, false); return Task.CompletedTask;
  }
  public async Task<int> SizeAsync() => (int)await Run("size");
  public async Task PurgeAsync() => await Run("purge");
  internal async Task<Job?> Claim()
  {
    string token = Guid.NewGuid().ToString("N");
    var row = await Run("claim", token);
    if (row.IsNull) return null; var data = Decode(row); return new(data, token, data["id"]!.ToString());
  }
  internal Task Settle(Job job, bool retry) => Run(retry ? "retry" : "complete", job.Id, job.Token);
  async Task Renew(Job job, CancellationToken cancel)
  {
    using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
    try { while (await timer.WaitForNextTickAsync(cancel)) if ((int)await Run("renew", job.Id, job.Token) == 0) return; }
    catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
  }
  async Task Work(Func<JsonObject, Task> handler, CancellationToken cancel)
  {
    try
    {
      while (!cancel.IsCancellationRequested)
      {
        Job? job;
        try { job = await Claim(); }
        catch (Exception e) when (e is InvalidOperationException or RedisException && !cancel.IsCancellationRequested)
        {
          logger?.Write(Severity.Error, "BullMQ worker error");
          await Task.Delay(100, cancel);
          continue;
        }
        if (job == null) { await Task.Delay(50, cancel); continue; }
        active[job.Data] = false;
        using var stop = new CancellationTokenSource();
        var renew = Renew(job, stop.Token);
        try { await handler(job.Data); }
        catch (Exception) { active[job.Data] = true; }
        finally
        {
          stop.Cancel();
          active.TryRemove(job.Data, out bool failed);
          await renew;
          await Settle(job, failed);
        }
      }
    }
    catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
  }
  public Action Subscribe(Func<JsonObject, Task> handler, JsonObject? options = null)
  {
    var source = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
    var count = Math.Max(1, options?["maxMessages"]?.GetValue<int>() ?? 1);
    lock (workers) for (int i = 0; i < count; i++) workers.Add(Work(handler, source.Token));
    return source.Cancel;
  }
  public async ValueTask DisposeAsync()
  {
    lifetime.Cancel();
    Task[] pending;
    lock (workers) pending = workers.ToArray();
    await Task.WhenAll(pending);
    lifetime.Dispose();
  }
}
