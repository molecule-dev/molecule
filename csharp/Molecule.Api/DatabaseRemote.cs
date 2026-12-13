using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Molecule.Core;
using MySqlConnector;
using Npgsql;

namespace Molecule.Api;

public sealed record RemoteDbConnection(
  string Url,
  string Type,
  bool Readonly = false,
  int PoolSize = 4);

public sealed record RunQueryOptions(int TimeoutMs = 30_000, int MaxRows = 1_000);

public sealed record QueryColumn(string Name, string? DataType = null);

public sealed record RemoteQueryResult(
  IReadOnlyList<QueryColumn> Columns,
  IReadOnlyList<Dictionary<string, object?>> Rows,
  int RowCount,
  long ExecutionTimeMs,
  bool Truncated = false);

public sealed record ColumnSchema(
  string Name,
  string DataType,
  bool Nullable,
  bool PrimaryKey,
  string? DefaultValue = null);

public sealed record IndexSchema(string Name, IReadOnlyList<string> Columns, bool Unique);

public sealed record ForeignKeySchema(
  string Name,
  IReadOnlyList<string> Columns,
  string ReferencedTable,
  IReadOnlyList<string> ReferencedColumns,
  string? ReferencedSchema = null);

public sealed record TableSchema(
  string Schema,
  string Name,
  IReadOnlyList<ColumnSchema> Columns,
  IReadOnlyList<IndexSchema> Indexes,
  IReadOnlyList<ForeignKeySchema> ForeignKeys);

public sealed record SchemaInfo(string Name);

public sealed record TableInfo(string Schema, string Name, string Type);

public sealed record ServerTls(bool RejectUnauthorized, string? ExpectedHost = null);

public sealed record ServerTarget(string ConnectionString, ServerTls? Ssl = null);

public delegate Task<IReadOnlyList<Molecule.Core.ResolvedAddress>> RemoteHostResolver(string hostname);

public sealed record ConnectRemoteOptions(
  bool AllowPrivateNetworks = false,
  IReadOnlyList<string>? SqliteRoots = null,
  RemoteHostResolver? Resolve = null);

public sealed class RemoteDbException(string code, string message, Exception? inner = null)
  : Exception(message, inner)
{
  public string Code { get; } = code;
}

public interface IRemoteDb : IAsyncDisposable
{
  string Type { get; }
  bool Readonly { get; }
  Task<IReadOnlyList<SchemaInfo>> ListSchemasAsync();
  Task<IReadOnlyList<TableInfo>> ListTablesAsync(string? schema = null);
  Task<TableSchema> DescribeTableAsync(string schemaName, string tableName);
  Task<RemoteQueryResult> RunQueryAsync(string sql, IReadOnlyList<object?>? parameters = null, RunQueryOptions? options = null);
  Task DisconnectAsync();
}

public static partial class DatabaseRemote
{
  private static readonly HashSet<string> PgTlsModes = new(StringComparer.Ordinal)
  {
    "disable", "prefer", "require", "verify-ca", "verify-full"
  };

  private static readonly HashSet<string> MutatingVerbs = new(StringComparer.Ordinal)
  {
    "INSERT", "UPDATE", "DELETE", "REPLACE", "MERGE", "TRUNCATE",
    "CREATE", "DROP", "ALTER", "RENAME", "GRANT", "REVOKE",
    "CALL", "EXEC", "EXECUTE", "COPY", "LOAD", "IMPORT",
    "ATTACH", "DETACH", "VACUUM", "REINDEX", "CLUSTER", "COMMENT",
    "LOCK", "NOTIFY"
  };

  private static readonly HashSet<string> ReadVerbs = new(StringComparer.Ordinal)
  {
    "SELECT", "WITH", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "PRAGMA", "VALUES", "TABLE"
  };

  [GeneratedRegex(@"^[A-Za-z_]+")]
  private static partial Regex LeadingVerbRegex();

  private static RemoteDbException Invalid(string message) => new("invalid-config", message);

  private static RemoteDbException Refused() => new(
    "refused-target",
    "This database is at a private, loopback or link-local address, so it was not connected. " +
    "Pass `allowPrivateNetworks: true` to connectRemote to reach databases inside your own network.");

  public static bool IsMutating(string sql)
  {
    var stripped = StripLeadingCommentsAndWhitespace(sql);
    if (stripped.Length == 0) return false;
    var match = LeadingVerbRegex().Match(stripped);
    if (!match.Success) return false;
    var verb = match.Value.ToUpperInvariant();
    if (MutatingVerbs.Contains(verb)) return true;
    return !ReadVerbs.Contains(verb);
  }

  private static string StripLeadingCommentsAndWhitespace(string sql)
  {
    var i = 0;
    while (i < sql.Length)
    {
      var ch = sql[i];
      if (ch is ' ' or '\t' or '\n' or '\r') { i++; continue; }
      if (ch == '-' && i + 1 < sql.Length && sql[i + 1] == '-')
      {
        var nl = sql.IndexOf('\n', i + 2);
        if (nl == -1) return "";
        i = nl + 1;
        continue;
      }
      if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
      {
        var end = sql.IndexOf("*/", i + 2, StringComparison.Ordinal);
        if (end == -1) return "";
        i = end + 2;
        continue;
      }
      break;
    }
    return sql[i..];
  }

  private static bool IsJsonObject(string value)
  {
    if (!value.StartsWith('{')) return false;
    try
    {
      using var doc = JsonDocument.Parse(value);
      return doc.RootElement.ValueKind == JsonValueKind.Object;
    }
    catch
    {
      return false;
    }
  }

  private static async Task<IReadOnlyList<Molecule.Core.ResolvedAddress>> DefaultResolveAsync(string hostname)
  {
    var addrs = await Dns.GetHostAddressesAsync(hostname);
    return addrs.Select(ip => new Molecule.Core.ResolvedAddress(
      ip.ToString(),
      ip.AddressFamily == AddressFamily.InterNetworkV6 ? 6 : 4)).ToArray();
  }

  public static async Task<ServerTarget> ServerTargetAsync(
    string url,
    string engine,
    bool allowPrivateNetworks = false,
    RemoteHostResolver? resolve = null)
  {
    if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || string.IsNullOrEmpty(parsed.Scheme))
    {
      throw Invalid("connection.url must be a URL that names one server, such as postgresql://user:password@host:5432/database.");
    }

    string[] allowedSchemes = engine switch
    {
      "postgresql" => ["postgres", "postgresql"],
      "mysql" => ["mysql", "mariadb"],
      _ => throw new RemoteDbException("unsupported-type", $"Unsupported remote database type: {engine}")
    };

    var scheme = parsed.Scheme.ToLowerInvariant();
    if (!allowedSchemes.Contains(scheme, StringComparer.Ordinal))
    {
      var shown = string.Join(" or ", allowedSchemes.Select(s => $"\"{s}://\""));
      throw Invalid(
        $"connection.url must start with {shown}. " +
        (engine == "postgresql"
          ? "The Postgres driver opens a socket on this machine for a \"socket://\" URL, so no other scheme is accepted."
          : "No other scheme is accepted."));
    }

    string host;
    try
    {
      var rawHost = parsed.Host;
      if (rawHost.StartsWith('[') && rawHost.EndsWith(']')) rawHost = rawHost[1..^1];
      host = Uri.UnescapeDataString(rawHost);
    }
    catch
    {
      throw Invalid("connection.url must name a server host.");
    }

    if (host.Contains(','))
      throw Invalid("connection.url names several servers. This utility connects to one, so use a URL with a single server.");
    if (host.Length == 0 || host.Contains('/') || host.Contains('\\'))
      throw Invalid("connection.url must name a server host. A path or a Unix socket is not accepted.");

    List<(string Key, string Value)> settings = [];
    HashSet<string> seen = new(StringComparer.Ordinal);
    ServerTls? ssl = null;

    var rawQuery = parsed.Query.TrimStart('?');
    if (rawQuery.Length > 0)
    {
      foreach (var pair in rawQuery.Split('&', StringSplitOptions.RemoveEmptyEntries))
      {
        var eq = pair.IndexOf('=');
        var key = Uri.UnescapeDataString((eq >= 0 ? pair[..eq] : pair).Replace('+', ' '));
        var value = eq >= 0 ? Uri.UnescapeDataString(pair[(eq + 1)..].Replace('+', ' ')) : "";
        if (!seen.Add(key))
          throw Invalid($"connection.url carries \"{key}\" more than once.");

        if (engine == "postgresql" && key == "sslmode" && PgTlsModes.Contains(value))
        {
          if (value == "verify-full") ssl = new ServerTls(true, host);
          else settings.Add((key, value));
        }
        else if (engine == "mysql" && key == "ssl" && (value is "true" or "false" || IsJsonObject(value)))
        {
          settings.Add((key, value));
        }
        else
        {
          throw Invalid(
            $"connection.url carries a setting this utility does not pass to the driver: \"{key}\". " +
            (engine == "postgresql" ? "Only sslmode is kept." : "Only ssl is kept.") +
            " Put anything else in the database user's own settings.");
        }
      }
    }

    Molecule.Core.ResolvedAddress? address = null;
    if (!allowPrivateNetworks)
    {
      IReadOnlyList<Molecule.Core.ResolvedAddress> addresses;
      if (IPAddress.TryParse(host, out var literal))
      {
        addresses = [new Molecule.Core.ResolvedAddress(host, literal.AddressFamily == AddressFamily.InterNetworkV6 ? 6 : 4)];
      }
      else
      {
        try
        {
          addresses = await (resolve ?? DefaultResolveAsync)(host);
        }
        catch (Exception ex)
        {
          throw new RemoteDbException("connection-failed", $"Could not resolve {host}: {ex.Message}", ex);
        }
      }
      if (addresses.Count == 0 || !Uptime.IsDialable(addresses)) throw Refused();
      address = addresses[0];
    }

    var hostPart = address != null
      ? (address.Family == 6 ? $"[{address.Address}]" : address.Address)
      : parsed.Host;
    var userInfo = string.IsNullOrEmpty(parsed.UserInfo) ? "" : $"{parsed.UserInfo}@";
    var portPart = parsed.IsDefaultPort ? "" : $":{parsed.Port}";
    var pathPart = string.IsNullOrEmpty(parsed.AbsolutePath) ? "" : parsed.AbsolutePath;
    var queryPart = settings.Count > 0
      ? "?" + string.Join('&', settings.Select(s => $"{Uri.EscapeDataString(s.Key)}={Uri.EscapeDataString(s.Value)}"))
      : "";
    var rebuilt = $"{scheme}://{userInfo}{hostPart}{portPart}{pathPart}{queryPart}";
    return new ServerTarget(rebuilt, ssl);
  }

  public static string SqliteFileWithin(string url, IReadOnlyList<string> roots)
  {
    if (url == ":memory:") return url;
    if (roots is null || roots.Count == 0)
    {
      throw Invalid(
        "SQLite files are refused until the app names the directories they may live in. " +
        "Pass `sqliteRoots` to connectRemote.");
    }
    var file = RealPath(Path.GetFullPath(url));
    var sep = Path.DirectorySeparatorChar;
    var inside = roots.Any(root =>
    {
      var basePath = RealPath(Path.GetFullPath(root));
      return file == basePath || file.StartsWith(basePath + sep, StringComparison.Ordinal);
    });
    if (!inside)
      throw Invalid("The SQLite file is outside the directories named in `sqliteRoots`.");
    return file;
  }

  private static string RealPath(string file)
  {
    if (File.Exists(file) || Directory.Exists(file))
    {
      var info = File.Exists(file)
        ? (FileSystemInfo)new FileInfo(file)
        : new DirectoryInfo(file);
      var target = info.ResolveLinkTarget(returnFinalTarget: true);
      return target?.FullName ?? Path.GetFullPath(file);
    }
    var dir = Path.GetDirectoryName(file);
    if (string.IsNullOrEmpty(dir) || dir == file) return file;
    return Path.Combine(RealPath(dir), Path.GetFileName(file));
  }

  public static string QuoteIdentifier(string name) => $"\"{name.Replace("\"", "\"\"", StringComparison.Ordinal)}\"";

  public static async Task<IRemoteDb> ConnectRemoteAsync(RemoteDbConnection connection, ConnectRemoteOptions? options = null)
  {
    options ??= new ConnectRemoteOptions();
    if (string.IsNullOrEmpty(connection.Url))
      throw Invalid("connection.url is required");

    switch (connection.Type)
    {
      case "sqlite":
        {
          var file = SqliteFileWithin(connection.Url, options.SqliteRoots ?? []);
          try
          {
            var csb = new SqliteConnectionStringBuilder { DataSource = file };
            if (connection.Readonly && file != ":memory:") csb.Mode = SqliteOpenMode.ReadOnly;
            var conn = new SqliteConnection(csb.ToString());
            await conn.OpenAsync();
            return new SqliteRemoteDb(conn, connection.Readonly);
          }
          catch (RemoteDbException) { throw; }
          catch (Exception ex)
          {
            throw new RemoteDbException("connection-failed", $"SQLite open failed: {ex.Message}", ex);
          }
        }

      case "postgresql":
        {
          var target = await ServerTargetAsync(connection.Url, "postgresql", options.AllowPrivateNetworks, options.Resolve);
          try
          {
            var uri = new Uri(target.ConnectionString);
            var userPass = uri.UserInfo.Split(':', 2);
            var csb = new NpgsqlConnectionStringBuilder
            {
              Host = uri.Host.Trim('[', ']'),
              Port = uri.IsDefaultPort ? 5432 : uri.Port,
              Database = uri.AbsolutePath.TrimStart('/'),
              Username = userPass.Length > 0 ? Uri.UnescapeDataString(userPass[0]) : "",
              Password = userPass.Length > 1 ? Uri.UnescapeDataString(userPass[1]) : "",
              MaxPoolSize = connection.PoolSize
            };
            var ds = NpgsqlDataSource.Create(csb.ConnectionString);
            await using var probe = await ds.OpenConnectionAsync();
            return new PostgresRemoteDb(ds, connection.Readonly);
          }
          catch (RemoteDbException) { throw; }
          catch (Exception ex)
          {
            throw new RemoteDbException("connection-failed", $"Postgres connect failed: {ex.Message}", ex);
          }
        }

      case "mysql":
        {
          var target = await ServerTargetAsync(connection.Url, "mysql", options.AllowPrivateNetworks, options.Resolve);
          try
          {
            var uri = new Uri(target.ConnectionString);
            var userPass = uri.UserInfo.Split(':', 2);
            var dbName = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/'));
            var csb = new MySqlConnectionStringBuilder
            {
              Server = uri.Host.Trim('[', ']'),
              Port = (uint)(uri.IsDefaultPort ? 3306 : uri.Port),
              Database = dbName,
              UserID = userPass.Length > 0 ? Uri.UnescapeDataString(userPass[0]) : "",
              Password = userPass.Length > 1 ? Uri.UnescapeDataString(userPass[1]) : "",
              MaximumPoolSize = (uint)Math.Max(1, connection.PoolSize)
            };
            var ds = new MySqlDataSource(csb.ConnectionString);
            await using var probe = await ds.OpenConnectionAsync();
            await using var cmd = probe.CreateCommand();
            cmd.CommandText = "SELECT 1";
            await cmd.ExecuteScalarAsync();
            return new MysqlRemoteDb(ds, dbName, connection.Readonly);
          }
          catch (RemoteDbException) { throw; }
          catch (Exception ex)
          {
            throw new RemoteDbException("connection-failed", $"MySQL connect failed: {ex.Message}", ex);
          }
        }

      default:
        throw new RemoteDbException("unsupported-type", $"Unsupported remote database type: {connection.Type}");
    }
  }

  private static object? NormalizeDbValue(object? val) => val is DBNull ? null : val;

  private sealed class SqliteRemoteDb(SqliteConnection conn, bool readOnly) : IRemoteDb
  {
    private bool connected = true;
    public string Type => "sqlite";
    public bool Readonly => readOnly;

    private void EnsureConnected()
    {
      if (!connected) throw new RemoteDbException("not-connected", "RemoteDb has been disconnected");
    }

    public async Task<RemoteQueryResult> RunQueryAsync(string sql, IReadOnlyList<object?>? parameters = null, RunQueryOptions? options = null)
    {
      EnsureConnected();
      if (readOnly && IsMutating(sql))
        throw new RemoteDbException("readonly-violation", "RemoteDb opened in readonly mode rejected a mutating statement");

      options ??= new RunQueryOptions();
      var sw = Stopwatch.StartNew();
      try
      {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = Math.Max(1, (int)Math.Ceiling(options.TimeoutMs / 1000.0));
        if (parameters != null)
        {
          for (var i = 0; i < parameters.Count; i++)
            cmd.Parameters.AddWithValue($"$p{i + 1}", parameters[i] ?? DBNull.Value);
          if (sql.Contains('?'))
          {
            var idx = 0;
            cmd.CommandText = Regex.Replace(sql, @"\?", _ => $"$p{++idx}");
          }
        }

        await using var reader = await cmd.ExecuteReaderAsync();
        if (reader.FieldCount > 0)
        {
          List<QueryColumn> columns = [];
          for (var i = 0; i < reader.FieldCount; i++)
          {
            var dt = reader.GetDataTypeName(i);
            columns.Add(new QueryColumn(reader.GetName(i), string.IsNullOrEmpty(dt) ? null : dt));
          }
          List<Dictionary<string, object?>> rows = [];
          var truncated = false;
          while (await reader.ReadAsync())
          {
            if (rows.Count >= options.MaxRows) { truncated = true; break; }
            var row = new Dictionary<string, object?>(StringComparer.Ordinal);
            for (var i = 0; i < reader.FieldCount; i++)
              row[columns[i].Name] = NormalizeDbValue(reader.GetValue(i));
            rows.Add(row);
          }
          sw.Stop();
          return new RemoteQueryResult(columns, rows, rows.Count, sw.ElapsedMilliseconds, truncated);
        }
        var affected = reader.RecordsAffected >= 0 ? reader.RecordsAffected : 0;
        sw.Stop();
        return new RemoteQueryResult([], [], affected, sw.ElapsedMilliseconds, false);
      }
      catch (RemoteDbException) { throw; }
      catch (Exception ex)
      {
        throw new RemoteDbException("query-failed", $"SQLite query failed: {ex.Message}", ex);
      }
    }

    public Task<IReadOnlyList<SchemaInfo>> ListSchemasAsync()
    {
      EnsureConnected();
      return Task.FromResult<IReadOnlyList<SchemaInfo>>([new SchemaInfo("main")]);
    }

    public async Task<IReadOnlyList<TableInfo>> ListTablesAsync(string? schema = null)
    {
      EnsureConnected();
      var res = await RunQueryAsync("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name");
      return res.Rows
        .Where(r => r["name"] is string n && !n.StartsWith("sqlite_", StringComparison.Ordinal))
        .Select(r => new TableInfo("main", Convert.ToString(r["name"], CultureInfo.InvariantCulture)!, Convert.ToString(r["type"], CultureInfo.InvariantCulture) == "view" ? "view" : "table"))
        .ToArray();
    }

    public async Task<TableSchema> DescribeTableAsync(string schemaName, string tableName)
    {
      EnsureConnected();
      var exists = await RunQueryAsync("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?", [tableName]);
      if (exists.Rows.Count == 0)
        throw new RemoteDbException("table-not-found", $"Table not found: main.{tableName}");

      var colsRes = await RunQueryAsync($"PRAGMA table_info({QuoteIdentifier(tableName)})");
      var columns = colsRes.Rows.Select(r => new ColumnSchema(
        Name: Convert.ToString(r["name"], CultureInfo.InvariantCulture)!,
        DataType: Convert.ToString(r["type"], CultureInfo.InvariantCulture) ?? "",
        Nullable: Convert.ToInt64(r["notnull"], CultureInfo.InvariantCulture) == 0,
        PrimaryKey: Convert.ToInt64(r["pk"], CultureInfo.InvariantCulture) > 0,
        DefaultValue: r["dflt_value"] is null ? null : Convert.ToString(r["dflt_value"], CultureInfo.InvariantCulture))).ToArray();

      var idxList = await RunQueryAsync($"PRAGMA index_list({QuoteIdentifier(tableName)})");
      List<IndexSchema> indexes = [];
      foreach (var r in idxList.Rows)
      {
        var idxName = Convert.ToString(r["name"], CultureInfo.InvariantCulture)!;
        var idxInfo = await RunQueryAsync($"PRAGMA index_info({QuoteIdentifier(idxName)})");
        indexes.Add(new IndexSchema(
          idxName,
          idxInfo.Rows.Select(i => Convert.ToString(i["name"], CultureInfo.InvariantCulture)!).ToArray(),
          Convert.ToInt64(r["unique"], CultureInfo.InvariantCulture) == 1));
      }

      var fkRes = await RunQueryAsync($"PRAGMA foreign_key_list({QuoteIdentifier(tableName)})");
      var fkMap = new Dictionary<string, (List<string> Cols, string RefTable, List<string> RefCols)>(StringComparer.Ordinal);
      foreach (var r in fkRes.Rows)
      {
        var id = Convert.ToString(r["id"], CultureInfo.InvariantCulture)!;
        if (!fkMap.TryGetValue(id, out var entry))
        {
          entry = ([], Convert.ToString(r["table"], CultureInfo.InvariantCulture)!, []);
          fkMap[id] = entry;
        }
        entry.Cols.Add(Convert.ToString(r["from"], CultureInfo.InvariantCulture)!);
        entry.RefCols.Add(Convert.ToString(r["to"], CultureInfo.InvariantCulture)!);
      }

      var fks = fkMap.Select(kv => new ForeignKeySchema($"fk_{kv.Key}", kv.Value.Cols, kv.Value.RefTable, kv.Value.RefCols)).ToArray();
      return new TableSchema("main", tableName, columns, indexes, fks);
    }

    public async Task DisconnectAsync()
    {
      if (!connected) return;
      connected = false;
      await conn.DisposeAsync();
    }

    public ValueTask DisposeAsync() => new(DisconnectAsync());
  }

  private sealed class PostgresRemoteDb(NpgsqlDataSource ds, bool readOnly) : IRemoteDb
  {
    private bool connected = true;
    public string Type => "postgresql";
    public bool Readonly => readOnly;

    private void EnsureConnected()
    {
      if (!connected) throw new RemoteDbException("not-connected", "RemoteDb has been disconnected");
    }

    public async Task<RemoteQueryResult> RunQueryAsync(string sql, IReadOnlyList<object?>? parameters = null, RunQueryOptions? options = null)
    {
      EnsureConnected();
      if (readOnly && IsMutating(sql))
        throw new RemoteDbException("readonly-violation", "RemoteDb opened in readonly mode rejected a mutating statement");

      options ??= new RunQueryOptions();
      var sw = Stopwatch.StartNew();
      try
      {
        await using var conn = await ds.OpenConnectionAsync();
        await using (var setTimeout = conn.CreateCommand())
        {
          setTimeout.CommandText = $"SET statement_timeout = {Math.Max(1, options.TimeoutMs)}";
          await setTimeout.ExecuteNonQueryAsync();
        }
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = Math.Max(1, (int)Math.Ceiling(options.TimeoutMs / 1000.0));
        if (parameters != null)
          foreach (var p in parameters)
            cmd.Parameters.AddWithValue(p ?? DBNull.Value);

        await using var reader = await cmd.ExecuteReaderAsync();
        return await ReadAllAsync(reader, options.MaxRows, sw);
      }
      catch (RemoteDbException) { throw; }
      catch (Exception ex)
      {
        var code = ex.Message.Contains("timeout", StringComparison.OrdinalIgnoreCase) ? "timeout" : "query-failed";
        throw new RemoteDbException(code, $"Postgres query failed: {ex.Message}", ex);
      }
    }

    public async Task<IReadOnlyList<SchemaInfo>> ListSchemasAsync()
    {
      var res = await RunQueryAsync(
        "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%' ORDER BY nspname");
      return res.Rows.Select(r => new SchemaInfo(Convert.ToString(r["nspname"], CultureInfo.InvariantCulture)!)).ToArray();
    }

    public async Task<IReadOnlyList<TableInfo>> ListTablesAsync(string? schema = null)
    {
      var res = await RunQueryAsync(
        "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
        [schema ?? "public"]);
      return res.Rows.Select(r => new TableInfo(
        Convert.ToString(r["table_schema"], CultureInfo.InvariantCulture)!,
        Convert.ToString(r["table_name"], CultureInfo.InvariantCulture)!,
        Convert.ToString(r["table_type"], CultureInfo.InvariantCulture) == "VIEW" ? "view" : "table")).ToArray();
    }

    public async Task<TableSchema> DescribeTableAsync(string schemaName, string tableName)
    {
      var exists = await RunQueryAsync("SELECT COUNT(*)::text AS count FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2", [schemaName, tableName]);
      if (exists.Rows.Count == 0 || Convert.ToInt64(exists.Rows[0]["count"], CultureInfo.InvariantCulture) == 0)
        throw new RemoteDbException("table-not-found", $"Table not found: {schemaName}.{tableName}");

      var colsRes = await RunQueryAsync(
        "SELECT column_name, data_type, is_nullable, column_default, character_maximum_length FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
        [schemaName, tableName]);
      var pkRes = await RunQueryAsync(
        "SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema WHERE tc.table_schema = $1 AND tc.table_name = $2 AND tc.constraint_type = 'PRIMARY KEY' ORDER BY kcu.ordinal_position",
        [schemaName, tableName]);
      var pks = pkRes.Rows.Select(r => Convert.ToString(r["column_name"], CultureInfo.InvariantCulture)!).ToHashSet(StringComparer.Ordinal);
      var columns = colsRes.Rows.Select(r =>
      {
        var name = Convert.ToString(r["column_name"], CultureInfo.InvariantCulture)!;
        var dt = Convert.ToString(r["data_type"], CultureInfo.InvariantCulture)!;
        if (r["character_maximum_length"] is not null) dt = $"{dt}({r["character_maximum_length"]})";
        return new ColumnSchema(name, dt, Convert.ToString(r["is_nullable"], CultureInfo.InvariantCulture) == "YES", pks.Contains(name), r["column_default"]?.ToString());
      }).ToArray();

      var idxRes = await RunQueryAsync(
        "SELECT i.relname AS index_name, a.attname AS column_name, ix.indisunique AS is_unique FROM pg_class t JOIN pg_index ix ON ix.indrelid = t.oid JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n) ON TRUE JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.n",
        [schemaName, tableName]);
      var indexes = CollectIndexes(idxRes.Rows);

      var fkRes = await RunQueryAsync(
        "SELECT tc.constraint_name, kcu.column_name, ccu.table_schema AS foreign_schema, ccu.table_name AS foreign_table, ccu.column_name AS foreign_column FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1 AND tc.table_name = $2 ORDER BY tc.constraint_name, kcu.ordinal_position",
        [schemaName, tableName]);
      var fks = CollectForeignKeys(fkRes.Rows);
      return new TableSchema(schemaName, tableName, columns, indexes, fks);
    }

    public async Task DisconnectAsync()
    {
      if (!connected) return;
      connected = false;
      await ds.DisposeAsync();
    }

    public ValueTask DisposeAsync() => new(DisconnectAsync());
  }

  private sealed class MysqlRemoteDb(MySqlDataSource ds, string defaultDb, bool readOnly) : IRemoteDb
  {
    private bool connected = true;
    public string Type => "mysql";
    public bool Readonly => readOnly;

    private void EnsureConnected()
    {
      if (!connected) throw new RemoteDbException("not-connected", "RemoteDb has been disconnected");
    }

    public async Task<RemoteQueryResult> RunQueryAsync(string sql, IReadOnlyList<object?>? parameters = null, RunQueryOptions? options = null)
    {
      EnsureConnected();
      if (readOnly && IsMutating(sql))
        throw new RemoteDbException("readonly-violation", "RemoteDb opened in readonly mode rejected a mutating statement");

      options ??= new RunQueryOptions();
      var sw = Stopwatch.StartNew();
      try
      {
        await using var conn = await ds.OpenConnectionAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = Math.Max(1, (int)Math.Ceiling(options.TimeoutMs / 1000.0));
        if (parameters != null)
          foreach (var p in parameters)
            cmd.Parameters.Add(new MySqlParameter { Value = p ?? DBNull.Value });

        await using var reader = await cmd.ExecuteReaderAsync();
        return await ReadAllAsync(reader, options.MaxRows, sw);
      }
      catch (RemoteDbException) { throw; }
      catch (Exception ex)
      {
        var code = ex.Message.Contains("timeout", StringComparison.OrdinalIgnoreCase) ? "timeout" : "query-failed";
        throw new RemoteDbException(code, $"MySQL query failed: {ex.Message}", ex);
      }
    }

    public async Task<IReadOnlyList<SchemaInfo>> ListSchemasAsync()
    {
      var res = await RunQueryAsync("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') ORDER BY SCHEMA_NAME");
      return res.Rows.Select(r => new SchemaInfo(Convert.ToString(r["SCHEMA_NAME"], CultureInfo.InvariantCulture)!)).ToArray();
    }

    public async Task<IReadOnlyList<TableInfo>> ListTablesAsync(string? schema = null)
    {
      var res = await RunQueryAsync("SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME", [schema ?? defaultDb]);
      return res.Rows.Select(r => new TableInfo(
        Convert.ToString(r["TABLE_SCHEMA"], CultureInfo.InvariantCulture)!,
        Convert.ToString(r["TABLE_NAME"], CultureInfo.InvariantCulture)!,
        Convert.ToString(r["TABLE_TYPE"], CultureInfo.InvariantCulture) == "VIEW" ? "view" : "table")).ToArray();
    }

    public async Task<TableSchema> DescribeTableAsync(string schemaName, string tableName)
    {
      var exists = await RunQueryAsync("SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?", [schemaName, tableName]);
      if (exists.Rows.Count == 0 || Convert.ToInt64(exists.Rows[0]["count"], CultureInfo.InvariantCulture) == 0)
        throw new RemoteDbException("table-not-found", $"Table not found: {schemaName}.{tableName}");

      var colsRes = await RunQueryAsync("SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION", [schemaName, tableName]);
      var columns = colsRes.Rows.Select(r => new ColumnSchema(
        Convert.ToString(r["COLUMN_NAME"], CultureInfo.InvariantCulture)!,
        Convert.ToString(r["COLUMN_TYPE"], CultureInfo.InvariantCulture)!,
        Convert.ToString(r["IS_NULLABLE"], CultureInfo.InvariantCulture) == "YES",
        Convert.ToString(r["COLUMN_KEY"], CultureInfo.InvariantCulture) == "PRI",
        r["COLUMN_DEFAULT"]?.ToString())).ToArray();

      var idxRes = await RunQueryAsync("SELECT INDEX_NAME AS index_name, COLUMN_NAME AS column_name, (NON_UNIQUE = 0) AS is_unique FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX", [schemaName, tableName]);
      var indexes = CollectIndexes(idxRes.Rows);

      var fkRes = await RunQueryAsync("SELECT CONSTRAINT_NAME AS constraint_name, COLUMN_NAME AS column_name, REFERENCED_TABLE_SCHEMA AS foreign_schema, REFERENCED_TABLE_NAME AS foreign_table, REFERENCED_COLUMN_NAME AS foreign_column FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION", [schemaName, tableName]);
      var fks = CollectForeignKeys(fkRes.Rows);
      return new TableSchema(schemaName, tableName, columns, indexes, fks);
    }

    public async Task DisconnectAsync()
    {
      if (!connected) return;
      connected = false;
      await ds.DisposeAsync();
    }

    public ValueTask DisposeAsync() => new(DisconnectAsync());
  }

  private static async Task<RemoteQueryResult> ReadAllAsync(DbDataReader reader, int maxRows, Stopwatch sw)
  {
    if (reader.FieldCount == 0)
    {
      sw.Stop();
      return new RemoteQueryResult([], [], Math.Max(0, reader.RecordsAffected), sw.ElapsedMilliseconds, false);
    }
    List<QueryColumn> columns = [];
    for (var i = 0; i < reader.FieldCount; i++)
      columns.Add(new QueryColumn(reader.GetName(i), reader.GetDataTypeName(i)));
    List<Dictionary<string, object?>> rows = [];
    var truncated = false;
    while (await reader.ReadAsync())
    {
      if (rows.Count >= maxRows) { truncated = true; break; }
      var row = new Dictionary<string, object?>(StringComparer.Ordinal);
      for (var i = 0; i < reader.FieldCount; i++)
        row[columns[i].Name] = NormalizeDbValue(reader.GetValue(i));
      rows.Add(row);
    }
    sw.Stop();
    return new RemoteQueryResult(columns, rows, rows.Count, sw.ElapsedMilliseconds, truncated);
  }

  private static IReadOnlyList<IndexSchema> CollectIndexes(IReadOnlyList<Dictionary<string, object?>> rows)
  {
    var map = new Dictionary<string, (List<string> Cols, bool Unique)>(StringComparer.Ordinal);
    foreach (var r in rows)
    {
      var name = Convert.ToString(r["index_name"], CultureInfo.InvariantCulture)!;
      if (!map.TryGetValue(name, out var entry))
      {
        entry = ([], Convert.ToBoolean(r["is_unique"], CultureInfo.InvariantCulture));
        map[name] = entry;
      }
      entry.Cols.Add(Convert.ToString(r["column_name"], CultureInfo.InvariantCulture)!);
    }
    return map.Select(kv => new IndexSchema(kv.Key, kv.Value.Cols, kv.Value.Unique)).ToArray();
  }

  private static IReadOnlyList<ForeignKeySchema> CollectForeignKeys(IReadOnlyList<Dictionary<string, object?>> rows)
  {
    var map = new Dictionary<string, (List<string> Cols, string? RefSchema, string RefTable, List<string> RefCols)>(StringComparer.Ordinal);
    foreach (var r in rows)
    {
      var name = Convert.ToString(r["constraint_name"], CultureInfo.InvariantCulture)!;
      if (!map.TryGetValue(name, out var entry))
      {
        entry = ([], r["foreign_schema"]?.ToString(), Convert.ToString(r["foreign_table"], CultureInfo.InvariantCulture)!, []);
        map[name] = entry;
      }
      entry.Cols.Add(Convert.ToString(r["column_name"], CultureInfo.InvariantCulture)!);
      entry.RefCols.Add(Convert.ToString(r["foreign_column"], CultureInfo.InvariantCulture)!);
    }
    return map.Select(kv => new ForeignKeySchema(kv.Key, kv.Value.Cols, kv.Value.RefTable, kv.Value.RefCols, kv.Value.RefSchema)).ToArray();
  }
}
