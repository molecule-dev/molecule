using Microsoft.Data.Sqlite;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using NpgsqlTypes;
using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Api;

public enum SqlDialect { Sqlite, PostgreSql, MySql }

public sealed record SqlitePoolOptions(
  string? Path = null,
  bool WalMode = true,
  bool ForeignKeys = true,
  int QueueWaitLimitMs = 30_000);

public sealed record PostgresPoolOptions(
  string? ConnectionString = null,
  string? Host = null,
  int? Port = null,
  string? Database = null,
  string? User = null,
  string? Password = null,
  int? Max = null,
  int? Min = null,
  int? ConnectionTimeoutMillis = null,
  int? IdleTimeoutMillis = null,
  PostgresSslOption? Ssl = null);

public sealed record MysqlPoolOptions(
  string? ConnectionString = null,
  string? Host = null,
  int? Port = null,
  string? Database = null,
  string? User = null,
  string? Password = null,
  int? Max = null,
  int? ConnectionTimeoutMillis = null,
  bool? Ssl = null,
  bool? SslRejectUnauthorized = null,
  string? SslCa = null)
{
  internal bool HasAnyValue() =>
    ConnectionString != null || Host != null || Port != null || Database != null ||
    User != null || Password != null || Max != null || ConnectionTimeoutMillis != null ||
    Ssl != null || SslRejectUnauthorized != null || SslCa != null;
}

public sealed class SqlPool : ISqlPool, IAsyncDisposable
{
  const int StatementInMessageCap = 200;
  static readonly Regex LegacyParamPattern = new(@"@p\d+", RegexOptions.CultureInvariant);
  static readonly Regex MysqlCondComment = new(@"/\*M?!", RegexOptions.CultureInvariant);
  static readonly Regex MysqlTxHint = new(@"\b(?:BEGIN|START|AUTOCOMMIT|TRANSACTION)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex PostgresTxHint = new(@"\b(?:BEGIN|START)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  readonly SqlDialect dialect;
  readonly string connectionString;
  readonly DatabaseApi api;
  readonly AnalyticsApi? analytics;
  readonly ILogSink? logger;
  readonly bool sqliteFromEnv;
  readonly bool sqliteWalMode;
  readonly bool sqliteForeignKeys;
  readonly int sqliteQueueWaitLimitMs;
  readonly Lock sqliteGate = new();
  readonly ConditionalWeakTable<ISqlTransaction, object> ownTransactions = new();

  OpenedSqlite? sqliteOpened;
  SqliteOperationQueue? sqliteQueue;
  Task? sqliteEnding;
  int closed;
  int pgOpen;
  int pgInUse;
  int pgWaiting;

  public SqlPool(
    SqlDialect dialect,
    string connectionString,
    DatabaseApi api,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
    : this(dialect, connectionString, api, analytics, logger, sqliteFromEnv: false, sqliteWalMode: true, sqliteForeignKeys: true, sqliteQueueWaitLimitMs: 30_000)
  {
  }

  SqlPool(
    SqlDialect dialect,
    string connectionString,
    DatabaseApi api,
    AnalyticsApi? analytics,
    ILogSink? logger,
    bool sqliteFromEnv,
    bool sqliteWalMode,
    bool sqliteForeignKeys,
    int sqliteQueueWaitLimitMs)
  {
    this.dialect = dialect;
    this.connectionString = NormalizeConnectionString(dialect, connectionString);
    this.api = api;
    this.analytics = analytics;
    this.logger = logger;
    this.sqliteFromEnv = sqliteFromEnv;
    this.sqliteWalMode = sqliteWalMode;
    this.sqliteForeignKeys = sqliteForeignKeys;
    this.sqliteQueueWaitLimitMs = sqliteQueueWaitLimitMs;
  }

  public static IReadOnlyDictionary<string, SqlCapability> Capabilities(SqlDialect dialect) =>
    SqlMigrations.Capabilities(dialect);

  public static SqlPool CreateSqlite(
    DatabaseApi api,
    SqlitePoolOptions? options = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var fromEnv = options?.Path is null;
    var path = options?.Path ?? SqlMigrations.ConfiguredSqlitePath(env);
    var pool = new SqlPool(
      SqlDialect.Sqlite,
      path,
      api,
      analytics,
      logger,
      sqliteFromEnv: fromEnv,
      sqliteWalMode: options?.WalMode ?? true,
      sqliteForeignKeys: options?.ForeignKeys ?? true,
      sqliteQueueWaitLimitMs: options?.QueueWaitLimitMs ?? 30_000);
    pool.EnsureSqliteOpen();
    return pool;
  }

  public static SqlPool CreatePostgresql(
    DatabaseApi api,
    PostgresPoolOptions? options = null,
    Func<string, string?>? env = null,
    Secrets? secrets = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    NpgsqlConnectionStringBuilder builder;
    if (options == null)
    {
      var url = readEnv("DATABASE_URL");
      if (string.IsNullOrEmpty(url))
      {
        throw secrets?.ConfigNotConfiguredError("DATABASE_URL", "the PostgreSQL database connection")
          ?? new ConfigNotConfiguredException(
            "DATABASE_URL is not set — the PostgreSQL database connection is disabled. " +
            "PostgreSQL connection URL — Postgres connection string; locally, use the Docker Compose default. " +
            "Provisioned automatically in molecule.dev sandboxes.");
      }
      var ssl = PostgresSsl.DeriveSsl(url, readEnv, logger);
      builder = PostgresSsl.BuildConnectionStringBuilder(url, ssl, readEnv("PGSSLROOTCERT"));
      var maxPool = int.TryParse(readEnv("DATABASE_POOL_MAX"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) && parsed > 0
        ? parsed
        : 10;
      builder.MaxPoolSize = maxPool;
      builder.Timeout = 10;
      builder.ConnectionIdleLifetime = 30;
    }
    else
    {
      builder = !string.IsNullOrEmpty(options.ConnectionString)
        ? PostgresSsl.BuildConnectionStringBuilder(options.ConnectionString, options.Ssl)
        : new NpgsqlConnectionStringBuilder();
      if (!string.IsNullOrEmpty(options.Host)) builder.Host = options.Host;
      if (options.Port.HasValue) builder.Port = options.Port.Value;
      if (!string.IsNullOrEmpty(options.Database)) builder.Database = options.Database;
      if (!string.IsNullOrEmpty(options.User)) builder.Username = options.User;
      if (options.Password != null) builder.Password = options.Password;
      if (options.Max.HasValue) builder.MaxPoolSize = options.Max.Value;
      if (options.Min.HasValue) builder.MinPoolSize = options.Min.Value;
      if (options.ConnectionTimeoutMillis.HasValue) builder.Timeout = Math.Max(1, options.ConnectionTimeoutMillis.Value / 1000);
      if (options.IdleTimeoutMillis.HasValue) builder.ConnectionIdleLifetime = Math.Max(1, options.IdleTimeoutMillis.Value / 1000);
      if (options.Ssl != null && string.IsNullOrEmpty(options.ConnectionString))
      {
        builder.SslMode = !options.Ssl.Enabled
          ? SslMode.Disable
          : options.Ssl.RejectUnauthorized ? SslMode.VerifyFull : SslMode.Require;
      }
    }
    return new SqlPool(SqlDialect.PostgreSql, builder.ConnectionString, api, analytics, logger);
  }

  public static SqlPool CreateMysql(
    DatabaseApi api,
    MysqlPoolOptions? options = null,
    Func<string, string?>? env = null,
    Secrets? secrets = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    var connStr = options?.ConnectionString ?? readEnv("MYSQL_URL");
    var database = options?.Database ?? readEnv("MYSQL_DATABASE");
    var hasExplicit = options != null && options.HasAnyValue();
    if (string.IsNullOrEmpty(connStr) && string.IsNullOrEmpty(database) && !hasExplicit)
    {
      throw secrets?.ConfigNotConfiguredError("MYSQL_URL", "the MySQL database connection")
        ?? new ConfigNotConfiguredException(
          "MYSQL_URL is not set — the MySQL database connection is disabled. " +
          "MySQL connection URL — connection string for your database instance. Alternatively, " +
          "set the discrete MYSQL_HOST / MYSQL_PORT / MYSQL_DATABASE / MYSQL_USER / MYSQL_PASSWORD " +
          "vars instead — either form fully configures the connection on its own.");
    }

    MySqlConnectionStringBuilder builder;
    if (!string.IsNullOrEmpty(connStr))
    {
      builder = SqlMigrations.ParseMysqlConnectionString(connStr);
    }
    else
    {
      builder = new MySqlConnectionStringBuilder
      {
        Server = options?.Host ?? readEnv("MYSQL_HOST") ?? "localhost",
        Port = (uint)(options?.Port ?? (int.TryParse(readEnv("MYSQL_PORT"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var port) ? port : 3306)),
        Database = database ?? "",
        UserID = options?.User ?? readEnv("MYSQL_USER") ?? "root",
        Password = options?.Password ?? readEnv("MYSQL_PASSWORD") ?? "",
        MaximumPoolSize = (uint)(options?.Max ?? 10),
        ConnectionTimeout = (uint)Math.Max(1, (options?.ConnectionTimeoutMillis ?? 10_000) / 1000)
      };
    }

    if (options?.Ssl == true)
    {
      builder.SslMode = options.SslRejectUnauthorized == false ? MySqlSslMode.Required : MySqlSslMode.VerifyFull;
      if (!string.IsNullOrEmpty(options.SslCa)) builder.SslCa = options.SslCa;
    }

    return new SqlPool(SqlDialect.MySql, builder.ConnectionString, api, analytics, logger);
  }

  public static Action RegisterLifecycleIntegration(
    ProcessLifecycle lifecycle,
    SqlDialect dialect,
    Func<Task> ping,
    Func<Task> close,
    Func<bool> created)
  {
    var description = dialect switch
    {
      SqlDialect.MySql => "MySQL accepts a query",
      SqlDialect.PostgreSql => "PostgreSQL accepts a query",
      SqlDialect.Sqlite => "SQLite accepts a query",
      _ => "Database accepts a query"
    };
    var unregReady = lifecycle.RegisterReadinessCheck(new LifecycleCheck(
      Name: "database",
      Check: async () => { await ping(); return new CheckResult(true); },
      TimeoutMs: 2_000,
      Critical: true,
      Description: description));
    var unregShutdown = lifecycle.RegisterShutdownHook(new LifecycleHook(
      Name: "database-pool",
      Run: async _ => { if (created()) await close(); },
      Order: 40,
      TimeoutMs: 10_000));
    return () => { unregReady(); unregShutdown(); };
  }

  public Action RegisterLifecycle(ProcessLifecycle lifecycle) =>
    RegisterLifecycleIntegration(
      lifecycle,
      dialect,
      async () => { await Query("SELECT 1"); },
      End,
      () => Volatile.Read(ref closed) == 0);

  static string NormalizeConnectionString(SqlDialect dialect, string raw) => dialect switch
  {
    SqlDialect.PostgreSql when raw.StartsWith("postgres://", StringComparison.OrdinalIgnoreCase) || raw.StartsWith("postgresql://", StringComparison.OrdinalIgnoreCase)
      => PostgresSsl.BuildConnectionStringBuilder(raw).ConnectionString,
    SqlDialect.MySql when raw.StartsWith("mysql://", StringComparison.OrdinalIgnoreCase) || raw.StartsWith("mysql2://", StringComparison.OrdinalIgnoreCase)
      => SqlMigrations.ParseMysqlConnectionString(raw).ConnectionString,
    _ => raw
  };

  bool IsOwnTransaction(ISqlTransaction tx) =>
    ownTransactions.TryGetValue(tx, out _) || (sqliteQueue != null && sqliteQueue.OwnsTransaction(tx));

  void AssertOutsideTransaction()
  {
    if (api.GetActiveTransaction() is not { } active || !IsOwnTransaction(active)) return;
    throw new InvalidOperationException(dialect switch
    {
      SqlDialect.Sqlite => "Already inside a SQLite transaction. Use withTransaction() to join it.",
      SqlDialect.PostgreSql => "PostgreSQL: use pool.query() inside withTransaction(); nested checkouts would leave the transaction",
      SqlDialect.MySql => "MySQL: use pool.query() inside withTransaction(); nested checkouts would leave the transaction",
      _ => "Nested checkout inside active transaction."
    });
  }

  public SqlPoolStats? Stats() => dialect switch
  {
    SqlDialect.Sqlite => new SqlPoolStats(1, 1, 0),
    SqlDialect.PostgreSql => new SqlPoolStats(
      Volatile.Read(ref pgOpen),
      Math.Max(0, Volatile.Read(ref pgOpen) - Volatile.Read(ref pgInUse)),
      Volatile.Read(ref pgWaiting)),
    SqlDialect.MySql => null,
    _ => null
  };

  (OpenedSqlite Opened, SqliteOperationQueue Queue) EnsureSqliteOpen()
  {
    lock (sqliteGate)
    {
      ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
      if (sqliteOpened != null && sqliteQueue != null) return (sqliteOpened, sqliteQueue);
      try
      {
        var opened = SqlMigrations.OpenSqlite(connectionString, sqliteFromEnv, sqliteWalMode, sqliteForeignKeys);
        var queue = SqlMigrations.GetSqliteQueue(opened.Db);
        Interlocked.Increment(ref queue.Pools);
        sqliteOpened = opened;
        sqliteQueue = queue;
        return (opened, queue);
      }
      catch (Exception err)
      {
        _ = SqlMigrations.ReportFailure(analytics, SqlDialect.Sqlite, "connect", err);
        throw;
      }
    }
  }

  public async Task<SqlResult> Query(string text, params object?[] values)
  {
    if (api.GetActiveTransaction() is { } tx && IsOwnTransaction(tx)) return await tx.Query(text, values);
    if (dialect == SqlDialect.Sqlite) return await QuerySqliteStandalone(text, values);
    if (dialect == SqlDialect.PostgreSql) return await QueryPostgresStandalone(text, values);
    return await QueryMysqlStandalone(text, values);
  }

  public async Task<ISqlConnection> Connect()
  {
    AssertOutsideTransaction();
    ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
    if (dialect == SqlDialect.Sqlite)
    {
      var (opened, queue) = EnsureSqliteOpen();
      var unlock = await queue.Acquire(sqliteQueueWaitLimitMs);
      return new SqliteConnectionHandle(this, opened, unlock);
    }
    if (dialect == SqlDialect.PostgreSql)
    {
      var conn = await OpenPostgres();
      return new PostgresConnectionHandle(this, conn);
    }
    var mysql = await OpenMysql();
    return new MysqlConnectionHandle(this, mysql);
  }

  public async Task<ISqlTransaction> Transaction()
  {
    AssertOutsideTransaction();
    ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
    if (dialect == SqlDialect.Sqlite)
    {
      var (opened, queue) = EnsureSqliteOpen();
      var unlock = await queue.Acquire(sqliteQueueWaitLimitMs);
      try
      {
        await using var cmd = opened.Db.CreateCommand();
        cmd.CommandText = "BEGIN";
        await cmd.ExecuteNonQueryAsync();
      }
      catch (Exception err)
      {
        unlock();
        await SqlMigrations.ReportFailure(analytics, SqlDialect.Sqlite, "begin", err);
        throw;
      }
      var tx = new SqliteTransactionHandle(this, opened, unlock);
      queue.TrackTransaction(tx);
      ownTransactions.AddOrUpdate(tx, new object());
      return tx;
    }
    if (dialect == SqlDialect.PostgreSql)
    {
      var conn = await OpenPostgres();
      try
      {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "BEGIN";
        await cmd.ExecuteNonQueryAsync();
      }
      catch (Exception err)
      {
        await ClosePostgres(conn);
        await SqlMigrations.ReportFailure(analytics, SqlDialect.PostgreSql, "begin", err);
        throw;
      }
      var tx = new PostgresTransactionHandle(this, conn);
      ownTransactions.AddOrUpdate(tx, new object());
      return tx;
    }
    var mysql = await OpenMysql();
    try
    {
      await using var cmd = mysql.CreateCommand();
      cmd.CommandText = "BEGIN";
      await cmd.ExecuteNonQueryAsync();
    }
    catch (Exception err)
    {
      await CloseMysql(mysql);
      await SqlMigrations.ReportFailure(analytics, SqlDialect.MySql, "begin", err);
      throw;
    }
    var mysqlTx = new MysqlTransactionHandle(this, mysql);
    ownTransactions.AddOrUpdate(mysqlTx, new object());
    return mysqlTx;
  }

  public Task End()
  {
    AssertOutsideTransaction();
    Interlocked.Exchange(ref closed, 1);
    if (dialect != SqlDialect.Sqlite) return Task.CompletedTask;
    lock (sqliteGate)
    {
      if (sqliteEnding != null) return sqliteEnding;
      if (sqliteOpened == null || sqliteQueue == null) return sqliteEnding = Task.CompletedTask;
      var opened = sqliteOpened;
      var queue = sqliteQueue;
      sqliteEnding = EndSqliteAsync(opened, queue);
      return sqliteEnding;
    }
  }

  async Task EndSqliteAsync(OpenedSqlite opened, SqliteOperationQueue queue)
  {
    var release = await queue.Acquire(waitLimitMs: 0);
    try
    {
      if (Interlocked.Decrement(ref queue.Pools) <= 0 && opened.Db.State != ConnectionState.Closed)
      {
        try { opened.CloseDatabase(); }
        catch (Exception err)
        {
          await SqlMigrations.ReportFailure(analytics, SqlDialect.Sqlite, "close", err);
          throw;
        }
      }
    }
    finally
    {
      release();
    }
  }

  public async ValueTask DisposeAsync()
  {
    if (Volatile.Read(ref closed) != 0 && sqliteEnding == null) return;
    if (api.GetActiveTransaction() is { } active && IsOwnTransaction(active)) return;
    await End();
  }

  // --- SQLite internals ---

  async Task<SqlResult> QuerySqliteStandalone(string text, object?[] values)
  {
    ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
    var (opened, queue) = EnsureSqliteOpen();
    var release = await queue.Acquire(sqliteQueueWaitLimitMs);
    try
    {
      var result = await RunSqliteStatement(opened.Db, text, values);
      if (SqlMigrations.IsSqliteInTransaction(opened.Db))
      {
        await RollbackOpenSqliteTransaction(opened);
        throw new InvalidOperationException("Use pool.connect() or withTransaction() to open a SQLite transaction.");
      }
      return result;
    }
    finally
    {
      release();
    }
  }

  async Task RollbackOpenSqliteTransaction(OpenedSqlite opened)
  {
    if (!SqlMigrations.IsSqliteInTransaction(opened.Db)) return;
    try
    {
      await using var cmd = opened.Db.CreateCommand();
      cmd.CommandText = "ROLLBACK";
      await cmd.ExecuteNonQueryAsync();
    }
    catch (Exception error)
    {
      await SqlMigrations.ReportFailure(analytics, SqlDialect.Sqlite, "rollback", error);
      try { opened.CloseDatabase(); }
      catch (Exception closeError)
      {
        await SqlMigrations.ReportFailure(analytics, SqlDialect.Sqlite, "close", closeError);
        throw new AggregateException("SQLite rollback and close failed.", error, closeError);
      }
      throw;
    }
  }

  async Task<SqlResult> RunSqliteStatement(SqliteConnection db, string text, object?[] values)
  {
    var converted = SqlMigrations.ConvertSqlitePlaceholders(text, values);
    string commandSql;
    object?[] boundValues;
    if (converted.Values.Length == 0 && values.Length > 0 && LegacyParamPattern.IsMatch(SqlMigrations.MaskSqliteSql(text)))
    {
      commandSql = text;
      boundValues = values;
    }
    else
    {
      int idx = 0;
      commandSql = SqlMigrations.RewriteSqlCode(converted.Text, code =>
      {
        if (!code.Contains('?')) return code;
        StringBuilder sb = new(code.Length + 8);
        foreach (char c in code)
        {
          if (c == '?') sb.Append("@p").Append(++idx);
          else sb.Append(c);
        }
        return sb.ToString();
      });
      boundValues = converted.Values;
    }

    try
    {
      await using var command = db.CreateCommand();
      command.CommandText = commandSql;
      for (int i = 0; i < boundValues.Length; i++)
      {
        var coerced = SqlMigrations.CoerceSqliteParam(boundValues[i]);
        command.Parameters.AddWithValue("@p" + (i + 1), coerced ?? DBNull.Value);
      }
      await using var reader = await command.ExecuteReaderAsync();
      var rows = new JsonArray();
      var fields = new JsonArray();
      List<SqliteColumnMeta> metas = new(reader.FieldCount);
      for (int i = 0; i < reader.FieldCount; i++)
      {
        var name = reader.GetName(i);
        var type = reader.GetDataTypeName(i);
        fields.Add(new JsonObject { ["name"] = name });
        metas.Add(new SqliteColumnMeta(name, type));
      }
      while (await reader.ReadAsync())
      {
        var row = new JsonObject();
        for (int i = 0; i < reader.FieldCount; i++)
        {
          var value = reader.GetValue(i);
          row[reader.GetName(i)] = value is DBNull ? null : JsonSerializer.SerializeToNode(value);
        }
        rows.Add(row);
      }
      SqlMigrations.NormalizeSqliteRows(rows, metas);
      return new(rows, reader.FieldCount > 0 ? rows.Count : Math.Max(reader.RecordsAffected, 0), fields);
    }
    catch (Exception err)
    {
      await SqlMigrations.ReportFailure(analytics, SqlDialect.Sqlite, "query", err);
      if (err.Data["sql"] is string { Length: > 0 }) throw;
      var oneLine = Regex.Replace(converted.Text, @"\s+", " ").Trim();
      if (oneLine.Length > StatementInMessageCap) oneLine = oneLine[..StatementInMessageCap];
      if (err is SqliteException sq)
      {
        var wrapped = new SqliteException($"{sq.Message} — in: {oneLine}", sq.SqliteErrorCode, sq.SqliteExtendedErrorCode);
        wrapped.Data["sql"] = converted.Text;
        throw wrapped;
      }
      var generic = new InvalidOperationException($"{err.Message} — in: {oneLine}", err);
      generic.Data["sql"] = converted.Text;
      throw generic;
    }
  }

  sealed class SqliteConnectionHandle(SqlPool pool, OpenedSqlite opened, Action unlock) : ISqlConnection
  {
    int released;
    public Task<SqlResult> Query(string text, params object?[] values)
    {
      if (Volatile.Read(ref released) != 0) throw new InvalidOperationException("SQLite connection has been released.");
      return pool.RunSqliteStatement(opened.Db, text, values);
    }
    public async ValueTask DisposeAsync()
    {
      if (Interlocked.Exchange(ref released, 1) != 0) return;
      try { await pool.RollbackOpenSqliteTransaction(opened); }
      finally { unlock(); }
    }
  }

  sealed class SqliteTransactionHandle(SqlPool pool, OpenedSqlite opened, Action unlock) : ISqlTransaction
  {
    int finished;

    void AssertActive()
    {
      if (Volatile.Read(ref finished) != 0 || !SqlMigrations.IsSqliteInTransaction(opened.Db))
        throw new InvalidOperationException("SQLite transaction is no longer active.");
    }

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      AssertActive();
      return pool.RunSqliteStatement(opened.Db, text, values);
    }

    public async Task Commit()
    {
      if (Volatile.Read(ref finished) != 0)
        throw new InvalidOperationException("SQLite transaction is no longer active.");
      try
      {
        AssertActive();
        await using var cmd = opened.Db.CreateCommand();
        cmd.CommandText = "COMMIT";
        await cmd.ExecuteNonQueryAsync();
      }
      catch (Exception error)
      {
        await SqlMigrations.ReportFailure(pool.analytics, SqlDialect.Sqlite, "commit", error);
        try { await Rollback(); }
        catch (Exception cleanupError)
        {
          throw new AggregateException("SQLite commit and rollback failed.", error, cleanupError);
        }
        throw;
      }
      Interlocked.Exchange(ref finished, 1);
      unlock();
    }

    public async Task Rollback()
    {
      if (Interlocked.Exchange(ref finished, 1) != 0) return;
      try { await pool.RollbackOpenSqliteTransaction(opened); }
      finally { unlock(); }
    }

    public async ValueTask DisposeAsync() => await Rollback();
  }

  // --- PostgreSQL internals ---

  async Task<NpgsqlConnection> OpenPostgres()
  {
    ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
    var connection = new NpgsqlConnection(connectionString);
    Interlocked.Increment(ref pgWaiting);
    try
    {
      await connection.OpenAsync();
    }
    catch (Exception err)
    {
      await connection.DisposeAsync();
      await SqlMigrations.ReportFailure(analytics, SqlDialect.PostgreSql, "connect", err);
      throw;
    }
    finally
    {
      Interlocked.Decrement(ref pgWaiting);
    }
    Interlocked.Increment(ref pgOpen);
    Interlocked.Increment(ref pgInUse);

    try
    {
      await using var cfg = connection.CreateCommand();
      cfg.CommandText = "SET statement_timeout = '30s'; SET idle_in_transaction_session_timeout = '60s';";
      await cfg.ExecuteNonQueryAsync();
    }
    catch (Exception err)
    {
      await SqlMigrations.ReportFailure(analytics, SqlDialect.PostgreSql, "configure", err);
      logger?.Write(Severity.Warn, "Failed to set statement timeouts on new database connection", new { error = err.Message });
    }
    return connection;
  }

  async Task ClosePostgres(NpgsqlConnection connection)
  {
    Interlocked.Decrement(ref pgInUse);
    Interlocked.Decrement(ref pgOpen);
    await connection.DisposeAsync();
  }

  static object CoercePostgresParam(object? value, out bool inferText)
  {
    inferText = false;
    switch (value)
    {
      case null:
        return DBNull.Value;
      case string s:
        inferText = true;
        return s;
      case JsonElement e:
        switch (e.ValueKind)
        {
          case JsonValueKind.Null or JsonValueKind.Undefined: return DBNull.Value;
          case JsonValueKind.True: return true;
          case JsonValueKind.False: return false;
          case JsonValueKind.String: inferText = true; return e.GetString()!;
          case JsonValueKind.Number: return e.TryGetInt64(out var n) ? n : e.GetDouble();
          default: inferText = true; return JsonSerializer.Serialize(e, SqlMigrations.CompactJson);
        }
      case JsonValue v:
        switch (v.GetValueKind())
        {
          case JsonValueKind.Null or JsonValueKind.Undefined: return DBNull.Value;
          case JsonValueKind.True: return true;
          case JsonValueKind.False: return false;
          case JsonValueKind.String: inferText = true; return v.GetValue<string>();
          case JsonValueKind.Number: return v.TryGetValue<long>(out var n) ? n : v.GetValue<double>();
          default: inferText = true; return v.ToJsonString(SqlMigrations.CompactJson);
        }
      case JsonNode node:
        inferText = true;
        return node.ToJsonString(SqlMigrations.CompactJson);
      case bool or byte or sbyte or short or ushort or int or uint or long or ulong or float or double or decimal or DateTime or DateTimeOffset or Guid or Array or BigInteger:
        return value;
      default:
        inferText = true;
        return JsonSerializer.Serialize(value, SqlMigrations.CompactJson);
    }
  }

  static JsonNode? ReadPostgresValue(DbDataReader reader, int ordinal)
  {
    var value = reader.GetValue(ordinal);
    if (value is DBNull) return null;
    var typeName = reader.GetDataTypeName(ordinal).ToLowerInvariant();
    return value switch
    {
      string s when typeName is "json" or "jsonb" => JsonNode.Parse(s),
      DateTime dt => JsonValue.Create((dt.Kind == DateTimeKind.Local ? dt.ToUniversalTime() : DateTime.SpecifyKind(dt, DateTimeKind.Utc))
        .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)),
      DateTimeOffset dto => JsonValue.Create(dto.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)),
      Guid g => JsonValue.Create(g.ToString()),
      _ => JsonSerializer.SerializeToNode(value)
    };
  }

  async Task<SqlResult> RunPostgresQuery(NpgsqlConnection connection, string text, object?[] values)
  {
    try
    {
      await using var command = connection.CreateCommand();
      command.CommandText = text;
      for (int i = 0; i < values.Length; i++)
      {
        var parameter = command.CreateParameter();
        parameter.Value = CoercePostgresParam(values[i], out bool inferText);
        if (inferText) parameter.NpgsqlDbType = NpgsqlDbType.Unknown;
        command.Parameters.Add(parameter);
      }
      await using var reader = await command.ExecuteReaderAsync();
      var rows = new JsonArray();
      var fields = new JsonArray();
      for (int i = 0; i < reader.FieldCount; i++) fields.Add(new JsonObject { ["name"] = reader.GetName(i) });
      while (await reader.ReadAsync())
      {
        var row = new JsonObject();
        for (int i = 0; i < reader.FieldCount; i++) row[reader.GetName(i)] = ReadPostgresValue(reader, i);
        rows.Add(row);
      }
      return new(rows, reader.FieldCount > 0 ? rows.Count : Math.Max(reader.RecordsAffected, 0), fields);
    }
    catch (Exception err)
    {
      await SqlMigrations.ReportFailure(analytics, SqlDialect.PostgreSql, "query", err);
      throw;
    }
  }

  static async Task<bool> IsPostgresInTransaction(NpgsqlConnection connection)
  {
    try
    {
      await using var probe = connection.CreateCommand();
      probe.CommandText = "SAVEPOINT _mol_tx_probe; RELEASE SAVEPOINT _mol_tx_probe;";
      await probe.ExecuteNonQueryAsync();
      return true;
    }
    catch (PostgresException ex) when (ex.SqlState == "25P01")
    {
      return false;
    }
    catch (PostgresException ex) when (ex.SqlState == "25P02")
    {
      return true;
    }
  }

  static async Task SafePostgresRollback(NpgsqlConnection connection)
  {
    try
    {
      await using var rb = connection.CreateCommand();
      rb.CommandText = "ROLLBACK";
      await rb.ExecuteNonQueryAsync();
    }
    catch (Exception) { }
  }

  async Task<SqlResult> QueryPostgresStandalone(string text, object?[] values)
  {
    var connection = await OpenPostgres();
    try
    {
      var result = await RunPostgresQuery(connection, text, values);
      if (PostgresTxHint.IsMatch(SqlMigrations.MaskSqliteSql(text)) && await IsPostgresInTransaction(connection))
      {
        await SafePostgresRollback(connection);
        throw new InvalidOperationException("Use pool.connect() or withTransaction() for a PostgreSQL transaction");
      }
      return result;
    }
    catch
    {
      await SafePostgresRollback(connection);
      throw;
    }
    finally
    {
      await ClosePostgres(connection);
    }
  }

  sealed class PostgresConnectionHandle(SqlPool pool, NpgsqlConnection connection) : ISqlConnection
  {
    int released;
    public Task<SqlResult> Query(string text, params object?[] values)
    {
      if (Volatile.Read(ref released) != 0) throw new InvalidOperationException("PostgreSQL: query on a released connection");
      return pool.RunPostgresQuery(connection, text, values);
    }
    public async ValueTask DisposeAsync()
    {
      if (Interlocked.Exchange(ref released, 1) != 0) return;
      try { await SafePostgresRollback(connection); }
      finally { await pool.ClosePostgres(connection); }
    }
  }

  sealed class PostgresTransactionHandle(SqlPool pool, NpgsqlConnection connection) : ISqlTransaction
  {
    readonly Lock gate = new();
    string? outcome;
    Task completion = Task.CompletedTask;

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      lock (gate)
      {
        if (outcome != null) throw new InvalidOperationException("PostgreSQL: query on a finished transaction");
      }
      return pool.RunPostgresQuery(connection, text, values);
    }

    async Task Send(string command)
    {
      try
      {
        if (command == "COMMIT")
        {
          try
          {
            await using var probe = connection.CreateCommand();
            probe.CommandText = "SELECT 1";
            await probe.ExecuteScalarAsync();
          }
          catch (PostgresException ex) when (ex.SqlState == "25P02")
          {
            await SafePostgresRollback(connection);
            throw new InvalidOperationException("PostgreSQL rolled back an aborted transaction during commit", ex);
          }
        }
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = command;
        await cmd.ExecuteNonQueryAsync();
      }
      catch (Exception error)
      {
        await SafePostgresRollback(connection);
        await SqlMigrations.ReportFailure(pool.analytics, SqlDialect.PostgreSql, command.ToLowerInvariant(), error);
        throw;
      }
      finally
      {
        await pool.ClosePostgres(connection);
      }
    }

    Task Finish(string command)
    {
      lock (gate)
      {
        if (outcome == command) return completion;
        if (outcome != null && command == "COMMIT")
          return Task.FromException(new InvalidOperationException("PostgreSQL: transaction was rolled back"));
        if (outcome != null)
          return completion.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.ExecuteSynchronously);
        outcome = command;
        completion = Send(command);
        return completion;
      }
    }

    public Task Commit() => Finish("COMMIT");
    public Task Rollback() => Finish("ROLLBACK");

    public async ValueTask DisposeAsync()
    {
      Task toWait;
      lock (gate)
      {
        if (outcome != null) return;
        outcome = "ROLLBACK";
        completion = Send("ROLLBACK");
        toWait = completion;
      }
      try { await toWait; }
      catch (Exception) { }
    }
  }

  // --- MySQL internals ---

  async Task<MySqlConnection> OpenMysql()
  {
    ObjectDisposedException.ThrowIf(Volatile.Read(ref closed) != 0, this);
    var connection = new MySqlConnection(connectionString);
    try
    {
      await connection.OpenAsync();
      return connection;
    }
    catch (Exception err)
    {
      await connection.DisposeAsync();
      await SqlMigrations.ReportFailure(analytics, SqlDialect.MySql, "connect", err);
      throw;
    }
  }

  static ValueTask CloseMysql(MySqlConnection connection) => connection.DisposeAsync();

  static async Task<MysqlSyntax> ReadMysqlSyntax(MySqlConnection connection, AnalyticsApi? analytics)
  {
    try
    {
      await using var cmd = connection.CreateCommand();
      cmd.CommandText = "SELECT @@SESSION.sql_mode AS mode, VERSION() AS version";
      await using var reader = await cmd.ExecuteReaderAsync();
      if (!await reader.ReadAsync()) return new(true, false, 80000, false);
      var modeText = reader.IsDBNull(0) ? "" : reader.GetString(0);
      var versionText = reader.IsDBNull(1) ? "8.0.0" : reader.GetString(1);
      var modes = modeText.Split(',', StringSplitOptions.RemoveEmptyEntries);
      var parts = versionText.Split(['.', '-']);
      int major = parts.Length > 0 && int.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var ma) ? ma : 8;
      int minor = parts.Length > 1 && int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var mi) ? mi : 0;
      int patch = parts.Length > 2 && int.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out var pa) ? pa : 0;
      return new(
        BackslashEscapes: !modes.Contains("NO_BACKSLASH_ESCAPES", StringComparer.OrdinalIgnoreCase),
        AnsiQuotes: modes.Contains("ANSI_QUOTES", StringComparer.OrdinalIgnoreCase),
        Version: major * 10000 + minor * 100 + patch,
        Maria: versionText.Contains("MariaDB", StringComparison.OrdinalIgnoreCase));
    }
    catch (Exception err)
    {
      await SqlMigrations.ReportFailure(analytics, SqlDialect.MySql, "configure", err);
      throw;
    }
  }

  static JsonNode? ReadMysqlValue(DbDataReader reader, int ordinal, bool isBoolCol)
  {
    var value = reader.GetValue(ordinal);
    if (value is DBNull) return null;
    if (isBoolCol)
    {
      return value switch
      {
        bool b => JsonValue.Create(b),
        sbyte sb => JsonValue.Create(sb != 0),
        byte by => JsonValue.Create(by != 0),
        short sh => JsonValue.Create(sh != 0),
        int i => JsonValue.Create(i != 0),
        long l => JsonValue.Create(l != 0),
        _ => JsonSerializer.SerializeToNode(value)
      };
    }
    var typeName = reader.GetDataTypeName(ordinal).ToUpperInvariant();
    return value switch
    {
      string s when typeName == "JSON" => JsonNode.Parse(s),
      DateTime dt => JsonValue.Create((dt.Kind == DateTimeKind.Local ? dt.ToUniversalTime() : DateTime.SpecifyKind(dt, DateTimeKind.Utc))
        .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)),
      DateTimeOffset dto => JsonValue.Create(dto.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)),
      _ => JsonSerializer.SerializeToNode(value)
    };
  }

  async Task<SqlResult> RunMysqlQuery(MySqlConnection connection, string sql, object?[] values, bool standalone)
  {
    MysqlSyntax? syntax = null;
    if ((sql.Contains('\\') || MysqlCondComment.IsMatch(sql)) && (sql.Contains('?') || sql.Contains('$')))
      syntax = await ReadMysqlSyntax(connection, analytics);

    var converted = SqlMigrations.ConvertMysqlPlaceholders(sql, values, SqlMigrations.EscapeMysqlIdentifier, syntax);
    string commandSql;
    object?[] boundValues;
    if (converted.Values.Length == 0 && values.Length > 0 && LegacyParamPattern.IsMatch(SqlMigrations.MaskSql(sql, true, syntax)))
    {
      commandSql = sql;
      boundValues = values;
    }
    else
    {
      int idx = 0;
      commandSql = SqlMigrations.MapSql(converted.Text, code =>
      {
        if (!code.Contains('?')) return code;
        StringBuilder sb = new(code.Length + 8);
        foreach (char c in code)
        {
          if (c == '?') sb.Append("@p").Append(++idx);
          else sb.Append(c);
        }
        return sb.ToString();
      }, span => span, syntax);
      boundValues = converted.Values;
    }

    var rows = new JsonArray();
    var fields = new JsonArray();
    int fieldCount;
    int recordsAffected;
    try
    {
      await using var command = connection.CreateCommand();
      command.CommandText = commandSql;
      for (int i = 0; i < boundValues.Length; i++)
      {
        var coerced = SqlMigrations.CoerceMysqlParam(boundValues[i]);
        command.Parameters.AddWithValue("@p" + (i + 1), coerced ?? DBNull.Value);
      }
      await using var reader = await command.ExecuteReaderAsync();
      fieldCount = reader.FieldCount;
      var schema = fieldCount > 0 ? reader.GetColumnSchema() : null;
      var isBoolCols = new bool[fieldCount];
      for (int i = 0; i < fieldCount; i++)
      {
        var name = reader.GetName(i);
        var typeName = reader.GetDataTypeName(i).ToUpperInvariant();
        isBoolCols[i] = typeName is "BOOL" or "BOOLEAN" or "TINYINT(1)" ||
                        (schema != null && i < schema.Count && typeName == "TINYINT" && schema[i].ColumnSize == 1);
        fields.Add(new JsonObject { ["name"] = name });
      }
      while (await reader.ReadAsync())
      {
        var row = new JsonObject();
        for (int i = 0; i < fieldCount; i++) row[reader.GetName(i)] = ReadMysqlValue(reader, i, isBoolCols[i]);
        rows.Add(row);
      }
      recordsAffected = reader.RecordsAffected;
    }
    catch (Exception err)
    {
      await SqlMigrations.ReportFailure(analytics, SqlDialect.MySql, "query", err);
      throw;
    }

    if (standalone && fieldCount == 0 && MysqlTxHint.IsMatch(SqlMigrations.MaskSql(sql, true, syntax)))
    {
      bool inTx = false;
      bool autocommit = true;
      bool readOnly = false;
      await using (var probe = connection.CreateCommand())
      {
        probe.CommandText = "SELECT @@autocommit, @@transaction_read_only";
        await using var probeReader = await probe.ExecuteReaderAsync();
        if (await probeReader.ReadAsync())
        {
          autocommit = Convert.ToInt64(probeReader.GetValue(0), CultureInfo.InvariantCulture) != 0;
          readOnly = Convert.ToInt64(probeReader.GetValue(1), CultureInfo.InvariantCulture) != 0;
        }
      }
      if (autocommit)
      {
        try
        {
          await using var txProbe = connection.CreateCommand();
          txProbe.CommandText = readOnly ? "SET TRANSACTION READ ONLY" : "SET TRANSACTION READ WRITE";
          await txProbe.ExecuteNonQueryAsync();
        }
        catch (MySqlException ex) when (ex.Number == 1568)
        {
          inTx = true;
        }
      }
      if (inTx || !autocommit)
      {
        await SafeMysqlReset(connection);
        throw new InvalidOperationException("Use pool.connect() or withTransaction() for a MySQL transaction");
      }
    }

    return new(rows, fieldCount > 0 ? rows.Count : Math.Max(recordsAffected, 0), fields);
  }

  static async Task SafeMysqlReset(MySqlConnection connection)
  {
    try
    {
      await using var reset = connection.CreateCommand();
      reset.CommandText = "ROLLBACK; SET autocommit = 1;";
      await reset.ExecuteNonQueryAsync();
    }
    catch (Exception) { }
  }

  async Task<SqlResult> QueryMysqlStandalone(string text, object?[] values)
  {
    var connection = await OpenMysql();
    try
    {
      return await RunMysqlQuery(connection, text, values, standalone: true);
    }
    catch
    {
      await SafeMysqlReset(connection);
      throw;
    }
    finally
    {
      await CloseMysql(connection);
    }
  }

  sealed class MysqlConnectionHandle(SqlPool pool, MySqlConnection connection) : ISqlConnection
  {
    int released;
    public Task<SqlResult> Query(string text, params object?[] values)
    {
      if (Volatile.Read(ref released) != 0) throw new InvalidOperationException("MySQL: query on a released connection");
      return pool.RunMysqlQuery(connection, text, values, standalone: false);
    }
    public async ValueTask DisposeAsync()
    {
      if (Interlocked.Exchange(ref released, 1) != 0) return;
      try { await SafeMysqlReset(connection); }
      finally { await CloseMysql(connection); }
    }
  }

  sealed class MysqlTransactionHandle(SqlPool pool, MySqlConnection connection) : ISqlTransaction
  {
    readonly Lock gate = new();
    string? outcome;
    Task completion = Task.CompletedTask;

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      lock (gate)
      {
        if (outcome != null) throw new InvalidOperationException("MySQL: query on a finished transaction");
      }
      return pool.RunMysqlQuery(connection, text, values, standalone: false);
    }

    async Task Send(string command)
    {
      try
      {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = command;
        await cmd.ExecuteNonQueryAsync();
      }
      catch (Exception error)
      {
        await SafeMysqlReset(connection);
        await SqlMigrations.ReportFailure(pool.analytics, SqlDialect.MySql, command.ToLowerInvariant(), error);
        throw;
      }
      finally
      {
        await CloseMysql(connection);
      }
    }

    Task Finish(string command)
    {
      lock (gate)
      {
        if (outcome == command) return completion;
        if (outcome != null && command == "COMMIT")
          return Task.FromException(new InvalidOperationException("MySQL: transaction was rolled back"));
        if (outcome != null)
          return completion.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.ExecuteSynchronously);
        outcome = command;
        completion = Send(command);
        return completion;
      }
    }

    public Task Commit() => Finish("COMMIT");
    public Task Rollback() => Finish("ROLLBACK");

    public async ValueTask DisposeAsync()
    {
      Task toWait;
      lock (gate)
      {
        if (outcome != null) return;
        outcome = "ROLLBACK";
        completion = Send("ROLLBACK");
        toWait = completion;
      }
      try { await toWait; }
      catch (Exception) { }
    }
  }
}
