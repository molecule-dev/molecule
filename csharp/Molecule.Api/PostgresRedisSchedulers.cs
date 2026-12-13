using System.Data;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cronos;
using Molecule.Core;
using Molecule.Core.Delegates;
using Npgsql;
using StackExchange.Redis;

namespace Molecule.Api;

#region BullMQ Cron Provider (@molecule/api-cron-bullmq)

public sealed record BullMqRedisConnectionOptions(
  string? Host = null,
  int? Port = null,
  string? Password = null,
  string? Username = null,
  int? Db = null,
  string? Url = null,
  bool? Tls = null,
  bool? RejectUnauthorized = null,
  string? ServerName = null,
  string? Ca = null);

public sealed record BullMqResolvedConnection(
  string Host,
  int Port,
  string? Username,
  string? Password,
  int? Db,
  bool UseTls,
  bool? RejectUnauthorized,
  string? ServerName,
  string? Ca);

public sealed record BullMqCronConfig(
  BullMqRedisConnectionOptions Connection,
  string QueueName = "molecule-cron",
  string? Timezone = null,
  Action<Exception>? OnError = null);

public sealed record BullMqRepeatOptions(
  string Pattern,
  string? Tz = null,
  int? Limit = null,
  DateTimeOffset? StartDate = null,
  DateTimeOffset? EndDate = null);

public sealed record BullMqSchedulerInfo(string Id, DateTimeOffset? Next = null);

public interface IBullMqCronBackend : IAsyncDisposable
{
  Task UpsertJobSchedulerAsync(string jobName, BullMqRepeatOptions repeatOptions);
  Task<bool> RemoveJobSchedulerAsync(string jobName);
  Task<BullMqSchedulerInfo?> GetJobSchedulerAsync(string jobName);
  Task<string?> GetKeyAsync(string key);
  Task SetKeyAsync(string key, string value);
  Task DeleteKeyAsync(string key);
  void SetWorkerProcessor(Func<string, Task> processor);
  void OnConnectionError(Action<string, Exception> handler);
}

public sealed class InMemoryBullMqCronBackend : IBullMqCronBackend
{
  private readonly Lock gate = new();
  private readonly Dictionary<string, (BullMqRepeatOptions Options, DateTimeOffset? Next)> schedulers = new(StringComparer.Ordinal);
  private readonly Dictionary<string, string> kv = new(StringComparer.Ordinal);
  private readonly TimeProvider clock;
  private Func<string, Task>? processor;
  private Action<string, Exception>? errorHandler;

  public bool Closed { get; private set; }

  public InMemoryBullMqCronBackend(TimeProvider? clock = null)
  {
    this.clock = clock ?? TimeProvider.System;
  }

  public IReadOnlyDictionary<string, BullMqRepeatOptions> RegisteredSchedulers
  {
    get
    {
      lock (gate) return schedulers.ToDictionary(kvp => kvp.Key, kvp => kvp.Value.Options, StringComparer.Ordinal);
    }
  }

  public IReadOnlyDictionary<string, string> StoreSnapshot
  {
    get
    {
      lock (gate) return new Dictionary<string, string>(kv, StringComparer.Ordinal);
    }
  }

  public void SetNextRun(string jobName, DateTimeOffset? next)
  {
    lock (gate)
    {
      if (schedulers.TryGetValue(jobName, out var existing))
        schedulers[jobName] = (existing.Options, next);
    }
  }

  public void SeedOrphanScheduler(string jobName, BullMqRepeatOptions options, DateTimeOffset? next = null)
  {
    lock (gate) schedulers[jobName] = (options, next);
  }

  public Task SimulateTickAsync(string jobName)
  {
    Func<string, Task>? proc;
    lock (gate) proc = processor;
    return proc != null ? proc(jobName) : Task.CompletedTask;
  }

  public void SimulateConnectionError(string source, Exception error)
  {
    Action<string, Exception>? handler;
    lock (gate) handler = errorHandler;
    handler?.Invoke(source, error);
  }

  public Task UpsertJobSchedulerAsync(string jobName, BullMqRepeatOptions repeatOptions)
  {
    var next = BullMqCronProvider.ComputeNextOccurrence(repeatOptions.Pattern, repeatOptions.Tz, clock.GetUtcNow());
    lock (gate) schedulers[jobName] = (repeatOptions, next);
    return Task.CompletedTask;
  }

  public Task<bool> RemoveJobSchedulerAsync(string jobName)
  {
    lock (gate) return Task.FromResult(schedulers.Remove(jobName));
  }

  public Task<BullMqSchedulerInfo?> GetJobSchedulerAsync(string jobName)
  {
    lock (gate)
    {
      return Task.FromResult(schedulers.TryGetValue(jobName, out var entry)
        ? new BullMqSchedulerInfo(jobName, entry.Next)
        : null);
    }
  }

  public Task<string?> GetKeyAsync(string key)
  {
    lock (gate) return Task.FromResult(kv.GetValueOrDefault(key));
  }

  public Task SetKeyAsync(string key, string value)
  {
    lock (gate) kv[key] = value;
    return Task.CompletedTask;
  }

  public Task DeleteKeyAsync(string key)
  {
    lock (gate) kv.Remove(key);
    return Task.CompletedTask;
  }

  public void SetWorkerProcessor(Func<string, Task> handler) { lock (gate) processor = handler; }

  public void OnConnectionError(Action<string, Exception> handler) { lock (gate) errorHandler = handler; }

  public ValueTask DisposeAsync()
  {
    lock (gate) Closed = true;
    return ValueTask.CompletedTask;
  }
}

public sealed class RedisBullMqCronBackend : IBullMqCronBackend
{
  private readonly BullMqResolvedConnection resolved;
  private readonly string queueName;
  private readonly TimeProvider clock;
  private readonly SemaphoreSlim connectGate = new(1, 1);
  private readonly Lock handlerGate = new();
  private IConnectionMultiplexer? ownedConnection;
  private IConnectionMultiplexer? connection;
  private Func<string, Task>? processor;
  private Action<string, Exception>? errorHandler;
  private bool disposed;

  public RedisBullMqCronBackend(
    BullMqResolvedConnection resolved,
    string queueName,
    IConnectionMultiplexer? existingConnection = null,
    TimeProvider? clock = null)
  {
    this.resolved = resolved;
    this.queueName = queueName;
    connection = existingConnection;
    this.clock = clock ?? TimeProvider.System;
  }

  private string RepeatHashKey => $"bull:{queueName}:repeat";

  private async Task<IDatabase> GetDbAsync()
  {
    if (connection != null) return connection.GetDatabase();
    await connectGate.WaitAsync();
    try
    {
      if (connection != null) return connection.GetDatabase();
      var opts = new ConfigurationOptions
      {
        Ssl = resolved.UseTls,
        User = resolved.Username,
        Password = resolved.Password,
        AbortOnConnectFail = false,
      };
      opts.EndPoints.Add(resolved.Host, resolved.Port);
      if (resolved.Db is int db) opts.DefaultDatabase = db;
      if (resolved.ServerName != null) opts.SslHost = resolved.ServerName;

      var mux = await ConnectionMultiplexer.ConnectAsync(opts);
      mux.ConnectionFailed += (_, args) =>
      {
        Action<string, Exception>? handler;
        lock (handlerGate) handler = errorHandler;
        handler?.Invoke("queue", args.Exception ?? new IOException($"Redis connection failed ({args.FailureType})"));
      };
      ownedConnection = mux;
      connection = mux;
      return mux.GetDatabase();
    }
    finally
    {
      connectGate.Release();
    }
  }

  public async Task UpsertJobSchedulerAsync(string jobName, BullMqRepeatOptions repeatOptions)
  {
    var db = await GetDbAsync();
    var next = BullMqCronProvider.ComputeNextOccurrence(repeatOptions.Pattern, repeatOptions.Tz, clock.GetUtcNow());
    var payload = JsonSerializer.Serialize(new
    {
      pattern = repeatOptions.Pattern,
      tz = repeatOptions.Tz,
      limit = repeatOptions.Limit,
      startDate = repeatOptions.StartDate?.ToUnixTimeMilliseconds(),
      endDate = repeatOptions.EndDate?.ToUnixTimeMilliseconds(),
      next = next?.ToUnixTimeMilliseconds(),
    });
    await db.HashSetAsync(RepeatHashKey, jobName, payload);
  }

  public async Task<bool> RemoveJobSchedulerAsync(string jobName)
  {
    var db = await GetDbAsync();
    return await db.HashDeleteAsync(RepeatHashKey, jobName);
  }

  public async Task<BullMqSchedulerInfo?> GetJobSchedulerAsync(string jobName)
  {
    var db = await GetDbAsync();
    var raw = await db.HashGetAsync(RepeatHashKey, jobName);
    if (raw.IsNullOrEmpty) return null;
    try
    {
      using var doc = JsonDocument.Parse(raw.ToString());
      DateTimeOffset? next = null;
      if (doc.RootElement.TryGetProperty("next", out var nEl) && nEl.ValueKind == JsonValueKind.Number)
        next = DateTimeOffset.FromUnixTimeMilliseconds(nEl.GetInt64());
      return new BullMqSchedulerInfo(jobName, next);
    }
    catch (JsonException)
    {
      return new BullMqSchedulerInfo(jobName, null);
    }
  }

  public async Task<string?> GetKeyAsync(string key)
  {
    var db = await GetDbAsync();
    var val = await db.StringGetAsync(key);
    return val.IsNull ? null : val.ToString();
  }

  public async Task SetKeyAsync(string key, string value)
  {
    var db = await GetDbAsync();
    await db.StringSetAsync(key, value);
  }

  public async Task DeleteKeyAsync(string key)
  {
    var db = await GetDbAsync();
    await db.KeyDeleteAsync(key);
  }

  public void SetWorkerProcessor(Func<string, Task> handler) { lock (handlerGate) processor = handler; }

  public void OnConnectionError(Action<string, Exception> handler) { lock (handlerGate) errorHandler = handler; }

  public Task DispatchJobAsync(string jobName)
  {
    Func<string, Task>? proc;
    lock (handlerGate) proc = processor;
    return proc != null ? proc(jobName) : Task.CompletedTask;
  }

  public async ValueTask DisposeAsync()
  {
    if (disposed) return;
    disposed = true;
    if (ownedConnection != null)
    {
      await ownedConnection.CloseAsync();
      ownedConnection.Dispose();
      ownedConnection = null;
    }
    connectGate.Dispose();
  }
}

public sealed class BullMqCronProvider : ICronProvider, IAsyncDisposable
{
  private sealed class HandlerRecord(string name, string cron, Func<Task> handler, bool noOverlap)
  {
    public string Name { get; } = name;
    public string Cron { get; } = cron;
    public Func<Task> Handler { get; } = handler;
    public bool NoOverlap { get; } = noOverlap;
    public string Status { get; set; } = "active";
    public DateTimeOffset? LastRun { get; set; }
    public int RunCount { get; set; }
    public int Running { get; set; }
  }

  private readonly BullMqCronConfig config;
  private readonly BullMqResolvedConnection resolved;
  private readonly IBullMqCronBackend backend;
  private readonly ILogSink logger;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private readonly OrderedDictionary<string, HandlerRecord> handlers = [];

  public BullMqResolvedConnection ResolvedConnection => resolved;
  public string QueueName => config.QueueName;

  public BullMqCronProvider(
    BullMqCronConfig config,
    IBullMqCronBackend? backend = null,
    ILogSink? logger = null,
    TimeProvider? clock = null)
  {
    this.config = config;
    resolved = ResolveConnection(config.Connection);
    this.logger = logger ?? new ConsoleLogger();
    this.clock = clock ?? TimeProvider.System;
    this.backend = backend ?? new RedisBullMqCronBackend(resolved, config.QueueName, clock: this.clock);
    this.backend.SetWorkerProcessor(ProcessWorkerTickAsync);
    this.backend.OnConnectionError(HandleConnectionError);
  }

  public static string PauseKey(string queueName, string jobId) => $"{queueName}:cron-paused:{jobId}";

  public static BullMqResolvedConnection ResolveConnection(BullMqRedisConnectionOptions options)
  {
    var host = options.Host ?? "localhost";
    var port = options.Port ?? 6379;
    var username = options.Username;
    var password = options.Password;
    var db = options.Db;
    string? urlScheme = null;

    if (!string.IsNullOrEmpty(options.Url))
    {
      if (!Uri.TryCreate(options.Url, UriKind.Absolute, out var uri) ||
          uri.Scheme is not ("redis" or "rediss") ||
          string.IsNullOrEmpty(uri.Host))
      {
        throw new ArgumentException("BullMQ cron requires a redis or rediss connection URL.");
      }

      urlScheme = uri.Scheme;
      host = uri.Host.TrimStart('[').TrimEnd(']');
      if (uri.Port > 0) port = uri.Port;
      if (!string.IsNullOrEmpty(uri.UserInfo))
      {
        var colon = uri.UserInfo.IndexOf(':');
        if (colon >= 0)
        {
          var rawUser = uri.UserInfo[..colon];
          var rawPass = uri.UserInfo[(colon + 1)..];
          if (rawUser.Length > 0) username = Uri.UnescapeDataString(rawUser);
          if (rawPass.Length > 0) password = Uri.UnescapeDataString(rawPass);
        }
        else if (uri.UserInfo.Length > 0)
        {
          username = Uri.UnescapeDataString(uri.UserInfo);
        }
      }
      if (uri.AbsolutePath.Length > 1 && int.TryParse(uri.AbsolutePath[1..], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedDb))
        db = parsedDb;
    }

    var hasTlsDetails = options.RejectUnauthorized != null || options.ServerName != null || options.Ca != null;
    bool useTls;
    if (options.Tls == true || hasTlsDetails) useTls = true;
    else if (options.Tls == false) useTls = false;
    else useTls = string.Equals(urlScheme, "rediss", StringComparison.OrdinalIgnoreCase);

    return new BullMqResolvedConnection(
      host,
      port,
      username,
      password,
      db,
      useTls,
      options.RejectUnauthorized,
      options.ServerName,
      options.Ca);
  }

  internal static DateTimeOffset? ComputeNextOccurrence(string pattern, string? timezone, DateTimeOffset now)
  {
    var fields = pattern.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
    var format = fields.Length == 6 ? CronFormat.IncludeSeconds : CronFormat.Standard;
    if (!CronExpression.TryParse(pattern, format, out var expr)) return null;
    var tz = TimeZoneInfo.Utc;
    if (!string.IsNullOrEmpty(timezone))
    {
      try { tz = TimeZoneInfo.FindSystemTimeZoneById(timezone); }
      catch (TimeZoneNotFoundException) { }
    }
    return expr.GetNextOccurrence(now, tz);
  }

  private static string Iso(DateTimeOffset at) =>
    at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  private static string Diagnostic(Exception error) => error.GetType().Name;

  private void HandleConnectionError(string source, Exception error)
  {
    var target = $"{resolved.Host}:{resolved.Port}";
    logger.Write(
      Severity.Error,
      $"BullMQ cron {source} error — Redis unreachable at {target}? Cron jobs will not run until Redis is reachable.",
      new Dictionary<string, object> { ["errorType"] = Diagnostic(error) });

    if (config.OnError != null)
    {
      try { config.OnError(error); }
      catch (Exception failure)
      {
        logger.Write(Severity.Error, "BullMQ cron error callback failed", new Dictionary<string, object> { ["errorType"] = Diagnostic(failure) });
      }
    }
  }

  private async Task ProcessWorkerTickAsync(string jobName)
  {
    HandlerRecord? record;
    lock (gate) handlers.TryGetValue(jobName, out record);

    if (record == null)
    {
      logger.Write(
        Severity.Warn,
        $"BullMQ cron job '{jobName}' ticked but has no registered handler in this process — " +
        $"call schedule('{jobName}', ...) again on every boot to re-attach it after a restart.");
      return;
    }

    var paused = await backend.GetKeyAsync(PauseKey(config.QueueName, jobName));
    if (!string.IsNullOrEmpty(paused))
    {
      lock (gate) record.Status = "paused";
      return;
    }

    lock (gate)
    {
      record.Status = "active";
      if (record.NoOverlap && record.Running > 0)
      {
        logger.Write(
          Severity.Warn,
          $"BullMQ cron job '{jobName}' skipped: previous execution still running on this worker (noOverlap)");
        return;
      }
      record.Running++;
      record.RunCount++;
      record.LastRun = clock.GetUtcNow();
    }

    try
    {
      await record.Handler();
    }
    catch (Exception ex)
    {
      logger.Write(
        Severity.Error,
        $"Cron job handler threw for '{jobName}' — job marked failed",
        new Dictionary<string, object> { ["errorType"] = Diagnostic(ex), ["jobId"] = jobName });
      throw new InvalidOperationException("The scheduled cron handler failed.");
    }
    finally
    {
      lock (gate) record.Running--;
    }
  }

  private static DateTimeOffset? ParseOptionalDate(JsonElement opts, string property)
  {
    if (!opts.TryGetProperty(property, out var el)) return null;
    if (el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var ms))
      return DateTimeOffset.FromUnixTimeMilliseconds(ms);
    if (el.ValueKind == JsonValueKind.String &&
        DateTimeOffset.TryParse(el.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dt))
      return dt;
    return null;
  }

  public async Task<string> Schedule(string name, string cron, Func<Task> handler, JsonElement? options = null)
  {
    string? tz = config.Timezone;
    int? maxRuns = null;
    DateTimeOffset? startDate = null;
    DateTimeOffset? endDate = null;
    bool noOverlap = false;
    bool runOnInit = false;

    if (options is { ValueKind: JsonValueKind.Object } opts)
    {
      if (opts.TryGetProperty("timezone", out var tzEl) && tzEl.ValueKind == JsonValueKind.String)
        tz = tzEl.GetString();
      if (opts.TryGetProperty("maxRuns", out var maxEl) && maxEl.ValueKind == JsonValueKind.Number)
        maxRuns = maxEl.GetInt32();
      startDate = ParseOptionalDate(opts, "startDate");
      endDate = ParseOptionalDate(opts, "endDate");
      if (opts.TryGetProperty("noOverlap", out var ovEl) && ovEl.ValueKind == JsonValueKind.True)
        noOverlap = true;
      if (opts.TryGetProperty("runOnInit", out var initEl) && initEl.ValueKind == JsonValueKind.True)
        runOnInit = true;
    }

    var record = new HandlerRecord(name, cron, handler, noOverlap);
    await backend.UpsertJobSchedulerAsync(name, new BullMqRepeatOptions(cron, tz, maxRuns, startDate, endDate));

    lock (gate) handlers[name] = record;

    if (runOnInit)
    {
      lock (gate)
      {
        record.RunCount++;
        record.LastRun = clock.GetUtcNow();
        record.Running++;
      }
      try
      {
        await handler();
      }
      catch (Exception ex)
      {
        logger.Write(
          Severity.Error,
          $"Cron job handler threw for '{name}' during runOnInit",
          new Dictionary<string, object> { ["errorType"] = Diagnostic(ex), ["jobId"] = name });
        throw;
      }
      finally
      {
        lock (gate) record.Running--;
      }
    }

    return name;
  }

  public async Task Cancel(string jobId)
  {
    bool hasLocal;
    lock (gate) hasLocal = handlers.ContainsKey(jobId);

    var removed = await backend.RemoveJobSchedulerAsync(jobId);
    if (!hasLocal && !removed)
      throw new InvalidOperationException($"Cron job not found: {jobId}");

    await backend.DeleteKeyAsync(PauseKey(config.QueueName, jobId));
    lock (gate) handlers.Remove(jobId);
  }

  public async Task<JsonElement[]> List()
  {
    KeyValuePair<string, HandlerRecord>[] snapshot;
    lock (gate) snapshot = handlers.ToArray();

    var results = new JsonElement[snapshot.Length];
    for (int i = 0; i < snapshot.Length; i++)
    {
      var (id, record) = snapshot[i];
      var paused = await backend.GetKeyAsync(PauseKey(config.QueueName, id));
      var scheduler = await backend.GetJobSchedulerAsync(id);
      var isPaused = !string.IsNullOrEmpty(paused);

      DateTimeOffset? lastRun;
      int runCount;
      lock (gate)
      {
        record.Status = isPaused ? "paused" : "active";
        lastRun = record.LastRun;
        runCount = record.RunCount;
      }

      var obj = new JsonObject
      {
        ["id"] = id,
        ["name"] = record.Name,
        ["cron"] = record.Cron,
        ["status"] = isPaused ? "paused" : "active",
        ["runCount"] = runCount,
      };
      if (lastRun.HasValue) obj["lastRun"] = Iso(lastRun.Value);
      if (!isPaused && scheduler?.Next is { } nextRun) obj["nextRun"] = Iso(nextRun);

      results[i] = JsonSerializer.SerializeToElement(obj);
    }
    return results;
  }

  public async Task Pause(string jobId)
  {
    HandlerRecord record;
    lock (gate)
    {
      if (!handlers.TryGetValue(jobId, out var found))
        throw new InvalidOperationException($"Cron job not found: {jobId}");
      record = found;
    }

    await backend.SetKeyAsync(PauseKey(config.QueueName, jobId), "1");
    lock (gate) record.Status = "paused";
  }

  public async Task Resume(string jobId)
  {
    HandlerRecord record;
    lock (gate)
    {
      if (!handlers.TryGetValue(jobId, out var found))
        throw new InvalidOperationException($"Cron job not found: {jobId}");
      record = found;
    }

    await backend.DeleteKeyAsync(PauseKey(config.QueueName, jobId));
    lock (gate) record.Status = "active";
  }

  public async Task RunNow(string jobId)
  {
    HandlerRecord record;
    lock (gate)
    {
      if (!handlers.TryGetValue(jobId, out var found))
        throw new InvalidOperationException($"Cron job not found: {jobId}");
      record = found;
      record.RunCount++;
      record.LastRun = clock.GetUtcNow();
      record.Running++;
    }

    try
    {
      await record.Handler();
    }
    catch (Exception ex)
    {
      logger.Write(
        Severity.Error,
        $"Cron job handler threw for '{jobId}' during runNow",
        new Dictionary<string, object> { ["errorType"] = Diagnostic(ex), ["jobId"] = jobId });
      throw;
    }
    finally
    {
      lock (gate) record.Running--;
    }
  }

  public async Task Close() => await backend.DisposeAsync();

  public ValueTask DisposeAsync() => backend.DisposeAsync();
}

#endregion

#region Shared Dedicated PostgreSQL Advisory Client

public interface IPostgresAdvisoryClient : IAsyncDisposable
{
  Task<SqlResult> QueryAsync(string sql, object?[]? values = null, int? timeoutMs = null);
  event Action<Exception>? OnError;
  event Action? OnEnd;
}

public sealed class NpgsqlAdvisoryClient : IPostgresAdvisoryClient
{
  private readonly NpgsqlConnection connection;
  private bool disposed;

  public event Action<Exception>? OnError;
  public event Action? OnEnd;

  private NpgsqlAdvisoryClient(NpgsqlConnection connection)
  {
    this.connection = connection;
    this.connection.StateChange += (_, args) =>
    {
      if (args.CurrentState == ConnectionState.Broken)
        OnError?.Invoke(new IOException("PostgreSQL advisory-lock connection broken."));
      else if (args.CurrentState == ConnectionState.Closed && !disposed)
        OnEnd?.Invoke();
    };
  }

  public static async Task<NpgsqlAdvisoryClient> ConnectAsync(
    string connectionString,
    PostgresSslOption? ssl = null,
    int connectTimeoutSeconds = 10)
  {
    var builder = PostgresSsl.BuildConnectionStringBuilder(connectionString, ssl);
    builder.Pooling = false;
    builder.Timeout = connectTimeoutSeconds;
    var conn = new NpgsqlConnection(builder.ConnectionString);
    await conn.OpenAsync();
    return new NpgsqlAdvisoryClient(conn);
  }

  public async Task<SqlResult> QueryAsync(string sql, object?[]? values = null, int? timeoutMs = null)
  {
    await using var cmd = connection.CreateCommand();
    cmd.CommandText = sql;
    if (timeoutMs.HasValue && timeoutMs.Value > 0)
      cmd.CommandTimeout = Math.Max(1, (int)Math.Ceiling(timeoutMs.Value / 1000.0));
    if (values != null)
    {
      foreach (var val in values)
      {
        var p = cmd.CreateParameter();
        p.Value = val ?? DBNull.Value;
        cmd.Parameters.Add(p);
      }
    }

    await using var reader = await cmd.ExecuteReaderAsync();
    var rows = new JsonArray();
    while (await reader.ReadAsync())
    {
      var row = new JsonObject();
      for (int i = 0; i < reader.FieldCount; i++)
      {
        row[reader.GetName(i)] = reader.IsDBNull(i)
          ? null
          : JsonSerializer.SerializeToNode(reader.GetValue(i));
      }
      rows.Add(row);
    }
    return new SqlResult(rows, reader.FieldCount > 0 ? rows.Count : Math.Max(reader.RecordsAffected, 0));
  }

  public async ValueTask DisposeAsync()
  {
    if (disposed) return;
    disposed = true;
    try { await connection.CloseAsync(); } catch (Exception) { }
    await connection.DisposeAsync();
    OnEnd?.Invoke();
  }
}

#endregion

#region PostgreSQL Coordinated Scheduler (@molecule/api-scheduler-postgresql)

public interface ISchedulerTaskRunLock
{
  Task<bool> RunExclusiveAsync(string taskName, Func<Task> run, int? holdMs = null);
  Task CloseAsync() => Task.CompletedTask;
}

public sealed record PostgresTaskRunLockOptions(
  string? ConnectionString = null,
  int LockClassId = 8675311,
  bool RunUncoordinatedOnLockError = false,
  Func<string, Task<IPostgresAdvisoryClient>>? Connect = null);

public sealed class PostgresTaskRunLock : ISchedulerTaskRunLock
{
  private readonly PostgresTaskRunLockOptions options;
  private readonly TimeProvider clock;
  private readonly ILogSink logger;
  private readonly Func<string, string?> env;
  private readonly Lock gate = new();
  private readonly Dictionary<int, ITimer?> leases = [];
  private IPostgresAdvisoryClient? client;
  private Task<IPostgresAdvisoryClient>? opening;
  private bool closed;

  public PostgresTaskRunLock(
    PostgresTaskRunLockOptions? options = null,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
  {
    this.options = options ?? new PostgresTaskRunLockOptions();
    this.clock = clock ?? TimeProvider.System;
    this.logger = logger ?? new ConsoleLogger();
    this.env = env ?? Environment.GetEnvironmentVariable;
  }

  private async Task<IPostgresAdvisoryClient> OpenClientAsync()
  {
    var connStr = options.ConnectionString ?? env("DATABASE_URL");
    if (string.IsNullOrEmpty(connStr))
    {
      throw new InvalidOperationException(
        "The PostgreSQL scheduler needs DATABASE_URL (or an explicit connectionString): a per-task " +
        "advisory lock is how one scheduled run happens across every API instance.");
    }

    var next = options.Connect != null
      ? await options.Connect(connStr)
      : await NpgsqlAdvisoryClient.ConnectAsync(connStr);

    next.OnError += error =>
    {
      logger.Write(Severity.Warn, "Scheduler lock connection error", new { errorType = error.GetType().Name });
      lock (gate) { if (ReferenceEquals(client, next)) client = null; }
    };
    next.OnEnd += () =>
    {
      lock (gate) { if (ReferenceEquals(client, next)) client = null; }
    };

    lock (gate) client = next;
    return next;
  }

  private Task<IPostgresAdvisoryClient> GetClientAsync()
  {
    lock (gate)
    {
      if (client != null) return Task.FromResult(client);
      if (opening == null)
      {
        opening = OpenClientAsync().ContinueWith(t =>
        {
          lock (gate) opening = null;
          return t.GetAwaiter().GetResult();
        }, TaskScheduler.Default);
      }
      return opening;
    }
  }

  private async Task ReleaseTaskLockAsync(IPostgresAdvisoryClient conn, int key, string taskName)
  {
    try
    {
      await conn.QueryAsync("SELECT pg_advisory_unlock($1, $2)", [options.LockClassId, key]);
    }
    catch (Exception ex)
    {
      lock (gate) { if (ReferenceEquals(client, conn)) client = null; }
      try { await conn.DisposeAsync(); } catch (Exception) { }
      logger.Write(Severity.Debug, $"Scheduler task '{taskName}' lock release failed", new { errorType = ex.GetType().Name });
    }
  }

  public async Task<bool> RunExclusiveAsync(string taskName, Func<Task> run, int? holdMs = null)
  {
    var key = PostgresSchedulerProvider.AdvisoryKeyForTask(taskName);
    lock (gate)
    {
      if (closed || leases.ContainsKey(key)) return false;
      leases[key] = null;
    }

    IPostgresAdvisoryClient? conn = null;
    try
    {
      try
      {
        conn = await GetClientAsync();
        if (closed) return false;
        var res = await conn.QueryAsync("SELECT pg_try_advisory_lock($1, $2) AS locked", [options.LockClassId, key]);
        var locked = res.Rows.FirstOrDefault()?.AsObject()["locked"]?.GetValueKind() == JsonValueKind.True;
        if (closed || !locked) return false;
      }
      catch (Exception ex)
      {
        if (conn != null)
        {
          lock (gate) { if (ReferenceEquals(client, conn)) client = null; }
          try { await conn.DisposeAsync(); } catch (Exception) { }
        }
        if (closed) return false;
        if (options.RunUncoordinatedOnLockError)
        {
          logger.Write(Severity.Warn, $"Scheduler task '{taskName}' ran without a lock", new { errorType = ex.GetType().Name });
          await run();
          return true;
        }
        logger.Write(Severity.Warn, $"Scheduler task '{taskName}' skipped: lock unavailable", new { errorType = ex.GetType().Name });
        return false;
      }

      try
      {
        await run();
      }
      catch
      {
        await ReleaseTaskLockAsync(conn, key, taskName);
        throw;
      }

      var hold = Math.Max(0, holdMs ?? 0);
      if (closed || hold == 0)
      {
        if (!closed) await ReleaseTaskLockAsync(conn, key, taskName);
      }
      else
      {
        var heldConn = conn;
        ITimer? timer = null;
        timer = clock.CreateTimer(_ =>
        {
          _ = ReleaseTaskLockAsync(heldConn, key, taskName).ContinueWith(_ =>
          {
            lock (gate)
            {
              leases.Remove(key);
              timer?.Dispose();
            }
          }, TaskScheduler.Default);
        }, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        lock (gate) leases[key] = timer;
        timer.Change(TimeSpan.FromMilliseconds(hold), Timeout.InfiniteTimeSpan);
      }
      return true;
    }
    finally
    {
      lock (gate)
      {
        if (leases.TryGetValue(key, out var t) && t is null)
          leases.Remove(key);
      }
    }
  }

  public async Task CloseAsync()
  {
    Task<IPostgresAdvisoryClient>? pendingOpen;
    IPostgresAdvisoryClient? current;
    lock (gate)
    {
      closed = true;
      foreach (var timer in leases.Values) timer?.Dispose();
      leases.Clear();
      pendingOpen = opening;
      current = client;
      client = null;
    }

    if (pendingOpen != null)
    {
      try { await pendingOpen; }
      catch (Exception ex) { logger.Write(Severity.Debug, "Scheduler lock connection ended before startup", new { errorType = ex.GetType().Name }); }
    }

    lock (gate)
    {
      current ??= client;
      client = null;
    }

    if (current != null)
    {
      try { await current.DisposeAsync(); }
      catch (Exception ex) { logger.Write(Severity.Debug, "Scheduler lock connection close failed", new { errorType = ex.GetType().Name }); }
    }
  }
}

public sealed record PostgresSchedulerOptions(
  double StaggerMs = 2000,
  int LockClassId = 8675311,
  string? ConnectionString = null,
  Func<string, Task<IPostgresAdvisoryClient>>? Connect = null,
  bool RunUncoordinatedOnLockError = false,
  ISchedulerTaskRunLock? Lock = null);

public sealed class PostgresSchedulerProvider : ISchedulerProvider, IDisposable
{
  private sealed class TaskEntry(ScheduledTask task)
  {
    public ScheduledTask Task { get; } = task;
    public ITimer? StaggerTimer { get; set; }
    public ITimer? IntervalTimer { get; set; }
    public DateTimeOffset? LastRunAt { get; set; }
    public DateTimeOffset? NextRunAt { get; set; }
    public bool IsRunning { get; set; }
    public string? LastError { get; set; }
    public long? DurationMs { get; set; }
    public int TotalRuns { get; set; }
    public int TotalFailures { get; set; }
    public DateTimeOffset? LastSuccessAt { get; set; }

    public void StopTimers()
    {
      StaggerTimer?.Dispose();
      StaggerTimer = null;
      IntervalTimer?.Dispose();
      IntervalTimer = null;
      NextRunAt = null;
    }

    private static string? Iso(DateTimeOffset? value) =>
      value.HasValue ? value.Value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture) : null;

    public JsonElement Status() => JsonSerializer.SerializeToElement(new
    {
      name = Task.Name,
      lastRunAt = Iso(LastRunAt),
      nextRunAt = Iso(NextRunAt),
      isRunning = IsRunning,
      lastError = LastError,
      durationMs = DurationMs,
      totalRuns = TotalRuns,
      totalFailures = TotalFailures,
      lastSuccessAt = Iso(LastSuccessAt),
      enabled = Task.Enabled != false,
    });
  }

  private readonly PostgresSchedulerOptions options;
  private readonly TimeProvider clock;
  private readonly ILogSink logger;
  private readonly Func<string, string?> env;
  private readonly Lock gate = new();
  private readonly OrderedDictionary<string, TaskEntry> tasks = [];
  private readonly HashSet<string> active = new(StringComparer.Ordinal);
  private readonly HashSet<Task> pending = [];
  private ISchedulerTaskRunLock currentLock;
  private bool started;
  private long taskIndex;

  public PostgresSchedulerProvider(
    PostgresSchedulerOptions? options = null,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
  {
    this.options = options ?? new PostgresSchedulerOptions();
    if (!double.IsFinite(this.options.StaggerMs) || this.options.StaggerMs < 0)
      throw new ArgumentException("The scheduler stagger must be nonnegative and finite");
    this.clock = clock ?? TimeProvider.System;
    this.logger = logger ?? new ConsoleLogger();
    this.env = env ?? Environment.GetEnvironmentVariable;
    currentLock = BuildLock();
  }

  public static int AdvisoryKeyForTask(string taskName)
  {
    uint hash = 0x811c9dc5u;
    foreach (char c in taskName)
    {
      hash ^= c;
      hash = unchecked(hash * 0x01000193u);
    }
    return (int)(hash >> 1);
  }

  public static int HoldWindowMs(double intervalMs)
  {
    if (!double.IsFinite(intervalMs) || intervalMs <= 0) return 0;
    var margin = Math.Max(1, Math.Min(250, (int)Math.Floor(intervalMs * 0.1)));
    return Math.Max(0, (int)Math.Floor(intervalMs) - margin);
  }

  private ISchedulerTaskRunLock BuildLock() =>
    options.Lock ?? new PostgresTaskRunLock(
      new PostgresTaskRunLockOptions(
        options.ConnectionString,
        options.LockClassId,
        options.RunUncoordinatedOnLockError,
        options.Connect),
      clock,
      logger,
      env);

  private async Task RunTaskAsync(TaskEntry entry, ISchedulerTaskRunLock runLock)
  {
    var name = entry.Task.Name;
    lock (gate)
    {
      if (!active.Add(name))
      {
        logger.Write(Severity.Warn, $"Scheduler task '{name}' skipped: previous execution still running");
        return;
      }
      entry.IsRunning = true;
    }

    var startTs = clock.GetTimestamp();
    var ran = false;
    try
    {
      await runLock.RunExclusiveAsync(
        name,
        async () =>
        {
          ran = true;
          await entry.Task.Handler();
          lock (gate)
          {
            entry.LastError = null;
            entry.LastSuccessAt = clock.GetUtcNow();
          }
        },
        HoldWindowMs(entry.Task.IntervalMs));
    }
    catch (Exception ex)
    {
      var errorType = ex.GetType() == typeof(Exception) ? "Error" : ex.GetType().Name;
      lock (gate)
      {
        entry.LastError = ex.Message;
        entry.TotalFailures++;
      }
      logger.Write(Severity.Error, $"Scheduler task '{name}' failed: {errorType}");
    }
    finally
    {
      lock (gate)
      {
        entry.IsRunning = false;
        active.Remove(name);
        if (ran)
        {
          entry.DurationMs = (long)clock.GetElapsedTime(startTs).TotalMilliseconds;
          entry.TotalRuns++;
          entry.LastRunAt = clock.GetUtcNow();
        }
      }
    }
  }

  private async Task RunIfCurrentAsync(TaskEntry entry, ISchedulerTaskRunLock runLock)
  {
    bool shouldRun;
    lock (gate) shouldRun = started && ReferenceEquals(currentLock, runLock) && tasks.GetValueOrDefault(entry.Task.Name) == entry;
    if (shouldRun) await RunTaskAsync(entry, runLock);
  }

  private void StartTaskLocked(TaskEntry entry, long staggerIndex)
  {
    if (entry.IntervalTimer != null || entry.StaggerTimer != null) return;
    var delay = TimeSpan.FromMilliseconds(staggerIndex * options.StaggerMs);
    var period = TimeSpan.FromMilliseconds(Math.Max(1, entry.Task.IntervalMs));

    void Tick()
    {
      ISchedulerTaskRunLock runLock;
      lock (gate)
      {
        if (!started || tasks.GetValueOrDefault(entry.Task.Name) != entry) return;
        entry.NextRunAt = clock.GetUtcNow() + period;
        runLock = currentLock;
      }
      var task = RunIfCurrentAsync(entry, runLock);
      lock (gate) pending.Add(task);
      _ = task.ContinueWith(t => { lock (gate) pending.Remove(t); }, TaskScheduler.Default);
    }

    ITimer? stagger = null;
    stagger = clock.CreateTimer(_ =>
    {
      lock (gate)
      {
        if (!ReferenceEquals(entry.StaggerTimer, stagger)) return;
        entry.StaggerTimer?.Dispose();
        entry.StaggerTimer = null;
        if (!started || tasks.GetValueOrDefault(entry.Task.Name) != entry) return;
        entry.IntervalTimer = clock.CreateTimer(__ => Tick(), null, period, period);
      }
      Tick();
    }, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);

    entry.StaggerTimer = stagger;
    entry.NextRunAt = clock.GetUtcNow() + delay;
    stagger.Change(delay, Timeout.InfiniteTimeSpan);
  }

  public void Schedule(ScheduledTask task)
  {
    if (!double.IsFinite(task.IntervalMs) || task.IntervalMs <= 0)
      throw new ArgumentException("A scheduled task interval must be positive and finite");

    lock (gate)
    {
      if (tasks.TryGetValue(task.Name, out var existing)) existing.StopTimers();
      var entry = new TaskEntry(task);
      tasks[task.Name] = entry;
      if (started && task.Enabled != false)
      {
        var enabledCount = Math.Max(1, tasks.Values.Count(e => e.Task.Enabled != false));
        StartTaskLocked(entry, taskIndex % enabledCount);
        taskIndex++;
      }
    }
  }

  public bool Unschedule(string name)
  {
    lock (gate)
    {
      if (!tasks.TryGetValue(name, out var entry)) return false;
      entry.StopTimers();
      tasks.Remove(name);
      return true;
    }
  }

  public JsonElement? GetStatus(string name)
  {
    lock (gate) return tasks.TryGetValue(name, out var entry) ? entry.Status() : null;
  }

  public JsonElement[] GetAllStatuses()
  {
    lock (gate) return tasks.Values.Select(e => e.Status()).ToArray();
  }

  public void Start()
  {
    lock (gate)
    {
      if (started) return;
      started = true;
      taskIndex = 0;
      var enabledCount = tasks.Values.Count(e => e.Task.Enabled != false);
      var modulus = Math.Max(1, enabledCount);
      foreach (var entry in tasks.Values)
      {
        if (entry.Task.Enabled != false)
        {
          StartTaskLocked(entry, taskIndex % modulus);
          taskIndex++;
        }
      }
      logger.Write(Severity.Debug, $"Scheduler started with {enabledCount} enabled task(s)");
    }
  }

  public void Stop()
  {
    ISchedulerTaskRunLock previous;
    Task[] inFlight;
    lock (gate)
    {
      if (!started) return;
      started = false;
      foreach (var entry in tasks.Values) entry.StopTimers();
      previous = currentLock;
      currentLock = BuildLock();
      inFlight = pending.ToArray();
    }

    _ = Task.Run(async () =>
    {
      try
      {
        if (inFlight.Length > 0) await Task.WhenAll(inFlight);
      }
      catch (Exception) { }
      try
      {
        await previous.CloseAsync();
      }
      catch (Exception ex)
      {
        logger.Write(Severity.Error, $"Scheduler lock cleanup failed: {ex.GetType().Name}");
      }
    });

    logger.Write(Severity.Debug, "Scheduler stopped");
  }

  public void Dispose() => Stop();
}

#endregion

#region PostgreSQL Instance Leadership (@molecule/api-instance-leadership-postgresql)

public interface ILeaderLockSession
{
  Task<bool> TryLockAsync();
  Task ReleaseAsync();
  void OnLost(Action handler);
}

public delegate Task<ILeaderLockSession> LeaderLockFactory();

public sealed record PostgresLeaderLockOptions(
  long LockId = 8675310,
  string? ConnectionString = null,
  PostgresSslOption? Ssl = null,
  Func<string, PostgresSslOption?, Task<IPostgresAdvisoryClient>>? Connect = null);

public sealed class PgLeaderLockSession : ILeaderLockSession
{
  private readonly IPostgresAdvisoryClient client;
  private readonly long lockId;
  private readonly TimeProvider clock;
  private readonly ILogSink logger;
  private readonly Lock gate = new();
  private Action? lostHandler;
  private bool lost;
  private bool configured;
  private ITimer? heartbeat;
  private int heartbeatInFlight;

  public PgLeaderLockSession(
    IPostgresAdvisoryClient client,
    long lockId,
    TimeProvider? clock = null,
    ILogSink? logger = null)
  {
    this.client = client;
    this.lockId = lockId;
    this.clock = clock ?? TimeProvider.System;
    this.logger = logger ?? new ConsoleLogger();

    this.client.OnError += error =>
    {
      this.logger.Write(Severity.Warn, "Leadership lock connection error", new { error = error.Message });
      MarkLost();
    };
    this.client.OnEnd += MarkLost;
  }

  private void MarkLost()
  {
    Action? handler;
    lock (gate)
    {
      if (lost) return;
      lost = true;
      heartbeat?.Dispose();
      heartbeat = null;
      handler = lostHandler;
    }
    handler?.Invoke();
  }

  private async Task<SqlResult> QueryBoundedAsync(string text, object?[]? values = null)
  {
    try
    {
      return await client.QueryAsync(text, values, timeoutMs: 5000);
    }
    catch
    {
      MarkLost();
      try { await client.DisposeAsync(); } catch (Exception) { }
      throw;
    }
  }

  public async Task<bool> TryLockAsync()
  {
    lock (gate) { if (lost) return false; }

    if (!configured)
    {
      await QueryBoundedAsync("SET idle_session_timeout = '15s'");
      configured = true;
    }

    var res = await QueryBoundedAsync("SELECT pg_try_advisory_lock($1) AS locked", [lockId]);
    var acquired = !lost && res.Rows.FirstOrDefault()?.AsObject()["locked"]?.GetValueKind() == JsonValueKind.True;

    if (acquired)
    {
      lock (gate)
      {
        if (!lost && heartbeat == null)
        {
          var interval = TimeSpan.FromMilliseconds(5000);
          heartbeat = clock.CreateTimer(_ =>
          {
            if (lost || Interlocked.CompareExchange(ref heartbeatInFlight, 1, 0) != 0) return;
            _ = QueryBoundedAsync("SELECT 1")
              .ContinueWith(t =>
              {
                if (t.IsFaulted)
                  logger.Write(Severity.Warn, "Leadership heartbeat failed", new { error = t.Exception?.GetBaseException().Message });
                Interlocked.Exchange(ref heartbeatInFlight, 0);
              }, TaskScheduler.Default);
          }, null, interval, interval);
        }
      }
    }

    return acquired;
  }

  public async Task ReleaseAsync()
  {
    bool wasLost;
    lock (gate)
    {
      heartbeat?.Dispose();
      heartbeat = null;
      wasLost = lost;
    }

    if (!wasLost)
    {
      try
      {
        await QueryBoundedAsync("SELECT pg_advisory_unlock($1)", [lockId]);
      }
      catch (Exception ex)
      {
        logger.Write(Severity.Debug, "Leadership advisory unlock failed; the session end releases it", new { error = ex.Message });
      }
    }

    try { await client.DisposeAsync(); } catch (Exception) { }
  }

  public void OnLost(Action handler)
  {
    bool alreadyLost;
    lock (gate)
    {
      lostHandler = handler;
      alreadyLost = lost;
    }
    if (alreadyLost) handler();
  }
}

public sealed record PostgresLeadershipProviderOptions(
  LeaderLockFactory CreateSession,
  Func<int>? RetryMs = null,
  long LockId = 0);

public sealed class PostgresInstanceLeadershipProvider : ILeadershipProvider, IAsyncDisposable
{
  private readonly PostgresLeadershipProviderOptions options;
  private readonly TimeProvider clock;
  private readonly ILogSink logger;
  private readonly Lock gate = new();
  private bool leader;
  private bool released;
  private bool attemptInFlight;
  private ILeaderLockSession? session;
  private ITimer? retryTimer;
  private LeadershipOptions? acquireOptions;

  public PostgresInstanceLeadershipProvider(
    PostgresLeadershipProviderOptions options,
    TimeProvider? clock = null,
    ILogSink? logger = null)
  {
    this.options = options;
    this.clock = clock ?? TimeProvider.System;
    this.logger = logger ?? new ConsoleLogger();
  }

  public PostgresInstanceLeadershipProvider(
    PostgresLeaderLockOptions pgOptions,
    int retryMs = 2000,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
    : this(
      new PostgresLeadershipProviderOptions(
        CreatePostgresLockFactory(pgOptions, clock, logger, env),
        () => retryMs,
        pgOptions.LockId),
      clock,
      logger)
  {
  }

  public static LeaderLockFactory CreatePostgresLockFactory(
    PostgresLeaderLockOptions options,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? env = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    return async () =>
    {
      var connStr = options.ConnectionString ?? readEnv("DATABASE_URL");
      if (string.IsNullOrEmpty(connStr))
      {
        throw new InvalidOperationException(
          "Instance leadership needs DATABASE_URL (or an explicit connectionString): a PostgreSQL " +
          "session advisory lock is how one API instance is elected leader across every Machine.");
      }

      var client = options.Connect != null
        ? await options.Connect(connStr, options.Ssl)
        : await NpgsqlAdvisoryClient.ConnectAsync(connStr, options.Ssl);
      return new PgLeaderLockSession(client, options.LockId, clock, logger);
    };
  }

  private int ResolveRetryMs()
  {
    var raw = options.RetryMs?.Invoke() ?? 2000;
    return Math.Max(50, raw);
  }

  private async Task InvokeCallbackAsync(Func<Task> callback, string failureMessage)
  {
    try { await callback(); }
    catch (Exception ex) { logger.Write(Severity.Error, failureMessage, new { error = ex.Message }); }
  }

  private void ScheduleRetryLocked()
  {
    if (released || retryTimer != null) return;
    var delay = TimeSpan.FromMilliseconds(ResolveRetryMs());
    ITimer? timer = null;
    timer = clock.CreateTimer(_ =>
    {
      lock (gate)
      {
        if (!ReferenceEquals(retryTimer, timer)) return;
        retryTimer?.Dispose();
        retryTimer = null;
      }
      _ = TryAcquireAsync();
    }, null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    retryTimer = timer;
    timer.Change(delay, Timeout.InfiniteTimeSpan);
  }

  private async Task TryAcquireAsync()
  {
    LeadershipOptions? acq;
    ILeaderLockSession? currentSession;
    lock (gate)
    {
      if (released || leader || attemptInFlight || acquireOptions == null) return;
      attemptInFlight = true;
      acq = acquireOptions;
      currentSession = session;
    }

    try
    {
      if (currentSession == null)
      {
        currentSession = await options.CreateSession();
        var boundSession = currentSession;
        boundSession.OnLost(() =>
        {
          bool wasLeader;
          LeadershipOptions? opts;
          lock (gate)
          {
            wasLeader = leader;
            leader = false;
            if (ReferenceEquals(session, boundSession)) session = null;
            opts = acquireOptions;
            ScheduleRetryLocked();
          }
          if (wasLeader)
          {
            logger.Write(Severity.Warn, "Lost platform leadership — stopping singleton subsystems", new { retryMs = ResolveRetryMs() });
            if (opts?.OnLost != null)
              _ = InvokeCallbackAsync(opts.OnLost, "Leader-lost shutdown failed");
          }
        });

        lock (gate)
        {
          if (released)
          {
            _ = boundSession.ReleaseAsync();
            return;
          }
          session = boundSession;
        }
      }

      var acquired = await currentSession.TryLockAsync();
      if (!acquired)
      {
        lock (gate) ScheduleRetryLocked();
        return;
      }

      lock (gate)
      {
        if (released) return;
        leader = true;
        retryTimer?.Dispose();
        retryTimer = null;
      }

      logger.Write(Severity.Info, "Acquired platform leadership — starting singleton subsystems", new { lockId = options.LockId });
      _ = InvokeCallbackAsync(acq.OnAcquired, "Leader-only startup failed");
    }
    catch (Exception ex)
    {
      logger.Write(Severity.Warn, "Leadership lock attempt failed (will retry)", new { error = ex.Message, retryMs = ResolveRetryMs() });
      ILeaderLockSession? stale;
      lock (gate)
      {
        stale = session;
        session = null;
        ScheduleRetryLocked();
      }
      if (stale != null)
      {
        try { await stale.ReleaseAsync(); } catch (Exception) { }
      }
    }
    finally
    {
      lock (gate) attemptInFlight = false;
    }
  }

  public bool IsLeader()
  {
    lock (gate) return leader;
  }

  public string State()
  {
    lock (gate)
    {
      if (released) return "stopped";
      return leader ? "leader" : "follower";
    }
  }

  public void Acquire(LeadershipOptions nextOptions)
  {
    lock (gate)
    {
      if (leader || session != null || released) return;
      acquireOptions = nextOptions;
    }
    _ = TryAcquireAsync();
  }

  public async Task Release()
  {
    ILeaderLockSession? current;
    lock (gate)
    {
      released = true;
      retryTimer?.Dispose();
      retryTimer = null;
      leader = false;
      current = session;
      session = null;
    }
    if (current != null) await current.ReleaseAsync();
  }

  public ValueTask DisposeAsync() => new(Release());
}

#endregion
