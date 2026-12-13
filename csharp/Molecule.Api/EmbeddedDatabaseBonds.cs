using DuckDB.NET.Data;
using Microsoft.Data.Sqlite;
using Molecule.Core;
using System.Collections;
using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Formats.Tar;
using System.Globalization;
using System.IO.Compression;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Api;

// ============================================================================
// Shared FIFO single-connection lock (DuckDB / MotherDuck / PGlite)
// ============================================================================

public sealed class EmbeddedConnectionLock(string dialectLabel)
{
  readonly Lock gate = new();
  readonly Queue<Waiter> waiters = new();
  bool locked;
  string? holder;

  sealed class Waiter(string purpose)
  {
    public readonly string Purpose = purpose;
    public readonly TaskCompletionSource<Action> Source = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public bool Cancelled;
  }

  public int Waiting
  {
    get { lock (gate) return waiters.Count; }
  }

  public bool IsLocked
  {
    get { lock (gate) return locked; }
  }

  public Task<Action> Acquire(string purpose, int timeoutMillis)
  {
    lock (gate)
    {
      if (!locked)
      {
        locked = true;
        holder = purpose;
        return Task.FromResult(MakeRelease());
      }
      var waiter = new Waiter(purpose);
      waiters.Enqueue(waiter);
      if (timeoutMillis > 0)
      {
        var cts = new CancellationTokenSource(timeoutMillis);
        var reg = cts.Token.Register(() =>
        {
          string activeHolder;
          lock (gate)
          {
            if (waiter.Source.Task.IsCompleted) return;
            waiter.Cancelled = true;
            activeHolder = holder ?? "operation";
          }
          var msg = dialectLabel == "PGlite"
            ? $"PGlite: a {purpose} waited {timeoutMillis} ms for the database's single " +
              $"connection, which is held by an open {activeHolder}. PGlite has " +
              "exactly one connection: release() a connect()ed connection and commit()/rollback() " +
              "a transaction before calling the pool or the store again, and run every statement " +
              "of a transaction on its own conn.query()."
            : $"DuckDB: a {purpose} waited {timeoutMillis} ms for the pool's single " +
              $"connection, which is held by an open {activeHolder}. This pool " +
              "serializes everything on one connection: release() a connect()ed connection and " +
              "commit()/rollback() a transaction before calling the pool or the store again, and " +
              "run every statement of a transaction on its own query().";
          waiter.Source.TrySetException(new InvalidOperationException(msg));
        });
        _ = waiter.Source.Task.ContinueWith(
          t => { _ = t.Exception; reg.Dispose(); cts.Dispose(); },
          TaskContinuationOptions.ExecuteSynchronously);
      }
      return waiter.Source.Task;
    }
  }

  Action MakeRelease()
  {
    int released = 0;
    return () =>
    {
      if (Interlocked.Exchange(ref released, 1) != 0) return;
      Waiter? next = null;
      lock (gate)
      {
        holder = null;
        while (waiters.Count > 0)
        {
          var candidate = waiters.Dequeue();
          if (!candidate.Cancelled)
          {
            next = candidate;
            holder = candidate.Purpose;
            break;
          }
        }
        if (next == null)
        {
          locked = false;
          return;
        }
      }
      if (!next.Source.TrySetResult(MakeRelease())) MakeRelease()();
    };
  }
}

// ============================================================================
// @molecule/api-database-duckdb
// ============================================================================

public sealed record DuckDbConfig(
  string? Path = null,
  string? MemoryLimit = null,
  int? Threads = null,
  bool ReadOnly = false,
  IReadOnlyDictionary<string, string>? Config = null,
  int? AcquireTimeoutMillis = null);

public sealed record DuckDbSqlStatement(string Text, int Start, int End);

public sealed record ParsedDuckDbCreateIndex(
  bool Unique,
  string Prefix,
  string Columns,
  string AfterClose,
  string? Predicate,
  string? AfterPredicate,
  string OptionsBeforeWhere);

public static class DuckDbCapabilities
{
  public static readonly IReadOnlyDictionary<string, SqlCapability> SqlCapabilities = new Dictionary<string, SqlCapability>
  {
    ["fk-referential-action"] = new(
      "unsupported",
      "DuckDB rejects ON DELETE and ON UPDATE CASCADE, SET NULL and SET DEFAULT at " +
      "parse time and has no triggers, so a cascading or nulling delete cannot be " +
      "reproduced. Select a database provider that enforces referential actions, or " +
      "remove the resource whose schema needs them."),
    ["partial-index"] = new(
      "translated",
      "Applied as a full index on the same columns. The WHERE clause only narrows " +
      "which rows the index covers, so query results are identical without it."),
    ["unique-partial-index"] = new(
      "translated",
      "Applied as a UNIQUE index over CASE WHEN <predicate> THEN <column> END for each " +
      "indexed column. Rows outside the predicate get NULL keys, which DuckDB keeps " +
      "distinct, so exactly the rows PostgreSQL would constrain are constrained.")
  };
}

public static class DuckDbSqlDialect
{
  static readonly Regex DollarQuote = new(@"\G\$([A-Za-z_][A-Za-z0-9_]*)?\$", RegexOptions.CultureInvariant);
  static readonly Regex CreateIndexHead = new(
    @"^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:""(?:[^""]|"""")*""|[A-Za-z_][\w$-]*)\s+ON\s+(?:""(?:[^""]|"""")*""|[A-Za-z_][\w$.-]*)\s*",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex UsingMethod = new(@"^USING\s+([A-Za-z_][A-Za-z0-9_]*)\s*", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex FkReferentialAction = new(@"\bON\s+(DELETE|UPDATE)\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex WhereWord = new(@"\bWHERE\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex TrailingSemicolon = new(@";\s*$", RegexOptions.CultureInvariant);

  static bool IsWordOrDollarOrHigh(char c) =>
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c is '_' or '$' || c >= '\u0080';

  public static string MaskSql(string text)
  {
    StringBuilder masked = new(text.Length);
    int index = 0;
    while (index < text.Length)
    {
      int start = index;
      char ch = text[index++];
      if (ch == '-' && index < text.Length && text[index] == '-')
      {
        while (index < text.Length && text[index] is not ('\n' or '\r')) index++;
      }
      else if (ch == '/' && index < text.Length && text[index] == '*')
      {
        index++;
        int depth = 1;
        while (depth > 0 && index < text.Length)
        {
          if (text.AsSpan(index).StartsWith("/*")) { depth++; index += 2; }
          else if (text.AsSpan(index).StartsWith("*/")) { depth--; index += 2; }
          else index++;
        }
      }
      else if (ch is '\'' or '"')
      {
        bool escaped = ch == '\'' &&
          start >= 1 &&
          text[start - 1] is 'E' or 'e' &&
          (start == 1 || !IsWordOrDollarOrHigh(text[start - 2]));
        while (index < text.Length)
        {
          char next = text[index++];
          if (escaped && next == '\\') index = Math.Min(index + 1, text.Length);
          else if (next == ch)
          {
            if (index < text.Length && text[index] == ch) index++;
            else break;
          }
        }
        if (ch == '"')
        {
          masked.Append('"');
          int innerLen = Math.Max(0, index - start - 2);
          if (innerLen > 0) masked.Append(' ', innerLen);
          if (index - start > 1) masked.Append('"');
          continue;
        }
      }
      else if (ch == '$' && (start == 0 || !IsWordOrDollarOrHigh(text[start - 1])))
      {
        var opener = DollarQuote.Match(text, start);
        if (opener.Success)
        {
          var tag = opener.Value;
          int close = text.IndexOf(tag, start + tag.Length, StringComparison.Ordinal);
          index = close < 0 ? text.Length : close + tag.Length;
        }
        else
        {
          masked.Append(ch);
          continue;
        }
      }
      else
      {
        masked.Append(ch);
        continue;
      }
      masked.Append(' ', index - start);
    }
    return masked.ToString();
  }

  public static DuckDbSqlStatement[] SplitSqlStatements(string sql)
  {
    List<DuckDbSqlStatement> statements = [];
    var masked = MaskSql(sql);
    int start = 0;
    for (int idx = masked.IndexOf(';'); idx != -1; idx = masked.IndexOf(';', start))
    {
      int end = idx + 1;
      statements.Add(new(sql[start..end], start, end));
      start = end;
    }
    if (start < sql.Length) statements.Add(new(sql[start..], start, sql.Length));
    return statements.ToArray();
  }

  static int MatchingParen(string masked, int openAt)
  {
    int depth = 0;
    for (int i = openAt; i < masked.Length; i++)
    {
      if (masked[i] == '(') depth++;
      else if (masked[i] == ')')
      {
        depth--;
        if (depth == 0) return i;
      }
    }
    return -1;
  }

  public static string[] SplitSqlColumns(string columns)
  {
    var masked = MaskSql(columns);
    List<string> parts = [];
    int depth = 0;
    int start = 0;
    for (int i = 0; i < masked.Length; i++)
    {
      char ch = masked[i];
      if (ch == '(') depth++;
      else if (ch == ')') depth--;
      else if (ch == ',' && depth == 0)
      {
        var part = columns[start..i].Trim();
        if (part.Length > 0) parts.Add(part);
        start = i + 1;
      }
    }
    var last = columns[start..].Trim();
    if (last.Length > 0) parts.Add(last);
    return parts.ToArray();
  }

  public static ParsedDuckDbCreateIndex? ParseCreateIndexStatement(string statement)
  {
    var masked = MaskSql(statement);
    var head = CreateIndexHead.Match(masked);
    if (!head.Success) return null;
    int cursor = head.Length;
    var usingMatch = UsingMethod.Match(masked[cursor..]);
    int usingEnd = usingMatch.Success ? cursor + usingMatch.Length : cursor;
    cursor = usingEnd;
    if (cursor >= masked.Length || masked[cursor] != '(') return null;
    int closeAt = MatchingParen(masked, cursor);
    if (closeAt < 0) return null;

    var beforeParen = usingMatch.Success ? statement[..head.Length] : statement[..cursor];
    var prefix = $"{beforeParen}(";
    var columns = statement[(cursor + 1)..closeAt];
    var afterClose = statement[(closeAt + 1)..];
    var maskedAfterClose = masked[(closeAt + 1)..];
    var whereMatch = WhereWord.Match(maskedAfterClose);
    if (!whereMatch.Success)
    {
      return new(head.Groups[1].Success, prefix, columns, afterClose, null, null, "");
    }
    int predicateStart = closeAt + 1 + whereMatch.Index + whereMatch.Length;
    var semi = TrailingSemicolon.Match(statement);
    int predicateEnd = semi.Success ? semi.Index : statement.Length;
    return new(
      head.Groups[1].Success,
      prefix,
      columns,
      afterClose,
      statement[predicateStart..predicateEnd].Trim(),
      statement[predicateEnd..],
      statement[(closeAt + 1)..(predicateStart - whereMatch.Length)].Trim());
  }

  public static string[] ReferentialActionsIn(string statement)
  {
    var masked = MaskSql(statement);
    List<string> actions = [];
    foreach (Match match in FkReferentialAction.Matches(masked))
    {
      var ev = match.Groups[1].Value.ToUpperInvariant();
      var what = Regex.Replace(match.Groups[2].Value, @"\s+", " ").ToUpperInvariant();
      actions.Add($"ON {ev} {what}");
    }
    return actions.ToArray();
  }
}

public static class DuckDbUtilities
{
  public const string MemoryPath = ":memory:";
  public const string DefaultPath = "./data/app.duckdb";
  public const string DefaultMemoryLimit = "1GB";
  public const int DefaultThreads = 4;
  const long MaxSafeJsInteger = 9_007_199_254_740_991L;
  const long MinSafeJsInteger = -9_007_199_254_740_991L;

  static readonly Regex JsonbWord = new(@"(?<![\w$])jsonb(?![\w$])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static string ChoosePath(DuckDbConfig? config = null, Func<string, string?>? env = null)
  {
    if (!string.IsNullOrEmpty(config?.Path)) return config.Path;
    var fromEnv = (env ?? Environment.GetEnvironmentVariable)("DUCKDB_PATH");
    return !string.IsNullOrEmpty(fromEnv) ? fromEnv : DefaultPath;
  }

  public static Dictionary<string, string> InstanceOptionsFor(DuckDbConfig? config = null, Func<string, string?>? env = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    var memoryLimit = config?.MemoryLimit ?? readEnv("DUCKDB_MEMORY_LIMIT") ?? DefaultMemoryLimit;
    var envThreads = readEnv("DUCKDB_THREADS");
    var threads = config?.Threads?.ToString(CultureInfo.InvariantCulture)
      ?? (!string.IsNullOrEmpty(envThreads) ? envThreads : DefaultThreads.ToString(CultureInfo.InvariantCulture));
    var options = new Dictionary<string, string>(StringComparer.Ordinal)
    {
      ["memory_limit"] = memoryLimit,
      ["threads"] = threads
    };
    if (config?.ReadOnly == true) options["access_mode"] = "READ_ONLY";
    if (config?.Config != null)
    {
      foreach (var (k, v) in config.Config) options[k] = v;
    }
    return options;
  }

  static SqlCompatibilityIssue? FirstRefusedReferentialAction(string sql, string? source)
  {
    var hasCap = DuckDbCapabilities.SqlCapabilities.TryGetValue("fk-referential-action", out var capability);
    if (hasCap && capability!.Support != "unsupported") return null;
    foreach (var statement in DuckDbSqlDialect.SplitSqlStatements(sql))
    {
      var actions = DuckDbSqlDialect.ReferentialActionsIn(statement.Text);
      if (actions.Length == 0) continue;
      var detail = actions[0];
      var location = string.IsNullOrEmpty(source) ? "" : $" in {source}";
      var suffix = string.IsNullOrEmpty(capability?.Note) ? "." : $" — {capability.Note}";
      return new SqlCompatibilityIssue(
        "unsupported",
        "fk-referential-action",
        detail,
        statement.Text.Trim(),
        source,
        $"DuckDB cannot apply {detail}{location}{suffix}");
    }
    return null;
  }

  static string RewriteIndexStatement(string statement)
  {
    var index = DuckDbSqlDialect.ParseCreateIndexStatement(statement);
    if (index == null) return statement;
    if (!string.IsNullOrEmpty(index.OptionsBeforeWhere))
    {
      throw new InvalidOperationException(
        $"DuckDB: index options are not supported (\"{index.OptionsBeforeWhere}\") — " +
        "remove them from the index or use a database that supports them.");
    }
    if (index.Predicate == null) return $"{index.Prefix}{index.Columns}){index.AfterClose}";
    if (!index.Unique) return $"{index.Prefix}{index.Columns}){index.AfterPredicate ?? ""}";
    var predicate = index.Predicate;
    var columns = string.Join(
      ", ",
      DuckDbSqlDialect.SplitSqlColumns(index.Columns)
        .Select(column => $"(CASE WHEN ({predicate}) THEN ({column}) END)"));
    return $"{index.Prefix}{columns}){index.AfterPredicate ?? ""}";
  }

  public static string TranslateDdlToDuckDb(string sql, string? source = null)
  {
    var refused = FirstRefusedReferentialAction(sql, source);
    if (refused != null) throw new UnsupportedSqlFeatureError(refused);

    StringBuilder chunks = new(sql.Length);
    int cursor = 0;
    foreach (var statement in DuckDbSqlDialect.SplitSqlStatements(sql))
    {
      chunks.Append(sql[cursor..statement.Start]);
      chunks.Append(RewriteIndexStatement(statement.Text));
      cursor = statement.End;
    }
    chunks.Append(sql[cursor..]);
    var ddl = chunks.ToString();

    StringBuilder rewritten = new(ddl.Length);
    int start = 0;
    foreach (Match match in JsonbWord.Matches(DuckDbSqlDialect.MaskSql(ddl)))
    {
      rewritten.Append(ddl[start..match.Index]).Append("json");
      start = match.Index + match.Length;
    }
    rewritten.Append(ddl[start..]);
    return rewritten.ToString();
  }

  public static object? CoerceDuckDbParam(object? value) => value switch
  {
    null => null,
    bool or sbyte or byte or short or ushort or int or uint or long or ulong or float or double or decimal or string or byte[] => value,
    BigInteger bi when bi >= long.MinValue && bi <= long.MaxValue => (long)bi,
    BigInteger bi => bi,
    DateTimeOffset dto => dto.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
    DateTime dt => (dt.Kind == DateTimeKind.Local ? dt.ToUniversalTime() : DateTime.SpecifyKind(dt, DateTimeKind.Utc))
      .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
    JsonElement e => e.ValueKind switch
    {
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      JsonValueKind.String => e.GetString(),
      JsonValueKind.Number => e.TryGetInt64(out var n) ? n : e.GetDouble(),
      _ => JsonSerializer.Serialize(e, SqlMigrations.CompactJson)
    },
    JsonValue v => v.GetValueKind() switch
    {
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      JsonValueKind.String => v.GetValue<string>(),
      JsonValueKind.Number => v.TryGetValue<long>(out var n) ? n : v.GetValue<double>(),
      _ => v.ToJsonString(SqlMigrations.CompactJson)
    },
    JsonNode node => node.ToJsonString(SqlMigrations.CompactJson),
    Delegate => throw new ArgumentException(
      "DuckDB: cannot bind a value of type function — pass a string, number, boolean, " +
      "bigint, Date, Uint8Array, plain object or array."),
    _ => JsonSerializer.Serialize(value, SqlMigrations.CompactJson)
  };

  public static JsonNode? NormalizeDuckDbValue(object? value)
  {
    if (value is null or DBNull) return null;
    switch (value)
    {
      case bool b: return JsonValue.Create(b);
      case sbyte sb: return JsonValue.Create(sb);
      case byte by: return JsonValue.Create(by);
      case short sh: return JsonValue.Create(sh);
      case ushort us: return JsonValue.Create(us);
      case int i: return JsonValue.Create(i);
      case uint ui: return JsonValue.Create(ui);
      case long l:
        return l >= MinSafeJsInteger && l <= MaxSafeJsInteger
          ? JsonValue.Create(l)
          : JsonValue.Create(l.ToString(CultureInfo.InvariantCulture));
      case ulong ul:
        return ul <= (ulong)MaxSafeJsInteger
          ? JsonValue.Create((long)ul)
          : JsonValue.Create(ul.ToString(CultureInfo.InvariantCulture));
      case BigInteger bi:
        return bi >= MinSafeJsInteger && bi <= MaxSafeJsInteger
          ? JsonValue.Create((long)bi)
          : JsonValue.Create(bi.ToString(CultureInfo.InvariantCulture));
      case Int128 i128:
        return i128 >= MinSafeJsInteger && i128 <= MaxSafeJsInteger
          ? JsonValue.Create((long)i128)
          : JsonValue.Create(i128.ToString(CultureInfo.InvariantCulture));
      case UInt128 u128:
        return u128 <= (ulong)MaxSafeJsInteger
          ? JsonValue.Create((long)u128)
          : JsonValue.Create(u128.ToString(CultureInfo.InvariantCulture));
      case float f: return JsonValue.Create(f);
      case double d: return JsonValue.Create(d);
      case decimal dec: return JsonValue.Create(dec);
      case string s: return JsonValue.Create(s);
      case Guid g: return JsonValue.Create(g.ToString());
      case DateTime dt:
        return JsonValue.Create((dt.Kind == DateTimeKind.Local ? dt.ToUniversalTime() : DateTime.SpecifyKind(dt, DateTimeKind.Utc))
          .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
      case DateTimeOffset dto:
        return JsonValue.Create(dto.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
      case DateOnly dOnly:
        return JsonValue.Create(dOnly.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
      case TimeOnly tOnly:
        return JsonValue.Create(tOnly.ToString("HH:mm:ss.ffffff", CultureInfo.InvariantCulture));
      case byte[] bytes:
        return JsonValue.Create(Convert.ToBase64String(bytes));
      case Stream stream:
        {
          using var ms = new MemoryStream();
          stream.CopyTo(ms);
          return JsonValue.Create(Convert.ToBase64String(ms.ToArray()));
        }
      case JsonNode node:
        return node.DeepClone();
      case IDictionary dict:
        {
          var obj = new JsonObject();
          foreach (DictionaryEntry entry in dict)
            obj[entry.Key.ToString() ?? ""] = NormalizeDuckDbValue(entry.Value);
          return obj;
        }
      case IEnumerable enumerable:
        {
          var arr = new JsonArray();
          foreach (var item in enumerable) arr.Add(NormalizeDuckDbValue(item));
          return arr;
        }
      default:
        return JsonSerializer.SerializeToNode(value);
    }
  }

  public static JsonArray NormalizeDuckDbRows(JsonArray rows)
  {
    foreach (var node in rows)
    {
      if (node is not JsonObject row) continue;
      foreach (var key in row.Select(p => p.Key).ToArray())
      {
        if (row[key] is JsonValue val && val.GetValueKind() == JsonValueKind.Number && val.TryGetValue<long>(out var l))
        {
          if (l < MinSafeJsInteger || l > MaxSafeJsInteger)
            row[key] = l.ToString(CultureInfo.InvariantCulture);
        }
      }
    }
    return rows;
  }

  public static JsonArray ParseJsonColumns(JsonArray rows, IReadOnlySet<string> jsonColumns)
  {
    if (jsonColumns.Count == 0) return rows;
    foreach (var node in rows)
    {
      if (node is not JsonObject row) continue;
      foreach (var key in row.Select(p => p.Key).ToArray())
      {
        if (!jsonColumns.Contains(key.ToLowerInvariant())) continue;
        if (row[key] is JsonValue val && val.GetValueKind() == JsonValueKind.String)
        {
          var text = val.GetValue<string>();
          try { row[key] = JsonNode.Parse(text); }
          catch (JsonException) { }
        }
      }
    }
    return rows;
  }
}

public interface IDuckDbSession : IDisposable
{
  Task<SqlResult> ExecuteAsync(string sql, object?[]? parameters);
}

public interface IDuckDbInstanceHandle
{
  EmbeddedConnectionLock Lock { get; }
  bool IsMemory { get; }
  Task<IDuckDbSession> ConnectAsync();
  void Close();
}

internal sealed class NativeDuckDbSession(DuckDBConnection connection) : IDuckDbSession
{
  static readonly Regex PlainDmlHead = new(@"^\s*(?:INSERT|UPDATE|DELETE|MERGE|COPY)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex ReturningWord = new(@"\bRETURNING\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public DuckDBConnection Connection => connection;

  public async Task<SqlResult> ExecuteAsync(string sql, object?[]? parameters)
  {
    var hasParams = parameters != null && parameters.Length > 0;
    var statements = DuckDbSqlDialect.SplitSqlStatements(sql)
      .Select(s => (Raw: s.Text, Masked: DuckDbSqlDialect.MaskSql(s.Text).TrimEnd(';').Trim()))
      .Where(s => s.Masked.Length > 0)
      .ToArray();

    if (hasParams && statements.Length > 1)
      throw new InvalidOperationException("Cannot prepare multiple statements");

    var lastMasked = statements.Length > 0 ? statements[^1].Masked : "";
    bool isPlainDml = PlainDmlHead.IsMatch(lastMasked) && !ReturningWord.IsMatch(lastMasked);

    await using var cmd = connection.CreateCommand();
    cmd.CommandText = sql;
    if (hasParams)
    {
      foreach (var value in parameters!)
      {
        var param = cmd.CreateParameter();
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
      }
    }

    if (isPlainDml && statements.Length == 1)
    {
      var affected = await cmd.ExecuteNonQueryAsync();
      return new SqlResult([], Math.Max(affected, 0), []);
    }

    await using var reader = await cmd.ExecuteReaderAsync();
    JsonArray rows = [];
    JsonArray fields = [];
    long lastAffected = 0;
    int lastFieldCount = 0;

    do
    {
      rows = [];
      fields = [];
      lastFieldCount = reader.FieldCount;
      lastAffected = reader.RecordsAffected;
      for (int i = 0; i < reader.FieldCount; i++)
        fields.Add(new JsonObject { ["name"] = reader.GetName(i) });
      while (await reader.ReadAsync())
      {
        var row = new JsonObject();
        for (int i = 0; i < reader.FieldCount; i++)
        {
          row[reader.GetName(i)] = reader.IsDBNull(i)
            ? null
            : DuckDbUtilities.NormalizeDuckDbValue(reader.GetValue(i));
        }
        rows.Add(row);
      }
    } while (await reader.NextResultAsync());

    if (isPlainDml)
    {
      long changed = lastAffected > 0 ? lastAffected : 0;
      if (changed == 0 && rows.Count == 1 && rows[0] is JsonObject single && single.Count == 1)
      {
        var only = single.First().Value;
        if (only is JsonValue jv)
        {
          if (jv.TryGetValue<long>(out var l)) changed = l;
          else if (jv.TryGetValue<int>(out var i)) changed = i;
          else if (jv.TryGetValue<double>(out var d)) changed = (long)d;
          else if (long.TryParse(jv.ToString(), CultureInfo.InvariantCulture, out var parsed)) changed = parsed;
        }
      }
      return new SqlResult([], changed, []);
    }

    if (lastFieldCount == 0)
      return new SqlResult([], Math.Max(lastAffected, 0), []);

    return new SqlResult(DuckDbUtilities.NormalizeDuckDbRows(rows), rows.Count, fields);
  }

  public void Dispose() => connection.Dispose();
}

internal sealed class NativeDuckDbInstance(
  string connectionString,
  EmbeddedConnectionLock connLock,
  bool isMemory) : IDuckDbInstanceHandle
{
  NativeDuckDbSession? memorySession;
  public EmbeddedConnectionLock Lock => connLock;
  public bool IsMemory => isMemory;

  public async Task<IDuckDbSession> ConnectAsync()
  {
    if (isMemory)
    {
      if (memorySession != null && memorySession.Connection.State == ConnectionState.Open)
        return memorySession;
      var conn = new DuckDBConnection(connectionString);
      await conn.OpenAsync();
      memorySession = new NativeDuckDbSession(conn);
      return memorySession;
    }
    var fileConn = new DuckDBConnection(connectionString);
    await fileConn.OpenAsync();
    return new NativeDuckDbSession(fileConn);
  }

  public void Close()
  {
    if (isMemory)
    {
      memorySession?.Dispose();
      memorySession = null;
    }
  }
}

public static class DuckDbInstanceRegistry
{
  static readonly ConcurrentDictionary<string, EmbeddedConnectionLock> SharedFileLocks = new(StringComparer.Ordinal);

  internal static string BuildConnectionString(string dataSource, IReadOnlyDictionary<string, string> options)
  {
    var sb = new DbConnectionStringBuilder { ["DataSource"] = dataSource };
    foreach (var (k, v) in options) sb[k] = v;
    return sb.ConnectionString;
  }

  public static Task<IDuckDbInstanceHandle> AcquireInstanceAsync(
    DuckDbConfig? config = null,
    Func<string, string?>? env = null)
  {
    var path = DuckDbUtilities.ChoosePath(config, env);
    var options = DuckDbUtilities.InstanceOptionsFor(config, env);
    if (path == DuckDbUtilities.MemoryPath)
    {
      var connStr = BuildConnectionString(DuckDbUtilities.MemoryPath, options);
      IDuckDbInstanceHandle mem = new NativeDuckDbInstance(connStr, new EmbeddedConnectionLock("DuckDB"), isMemory: true);
      return Task.FromResult(mem);
    }

    var dir = Path.GetDirectoryName(path);
    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
    var resolved = Path.GetFullPath(path);
    var connStrFile = BuildConnectionString(resolved, options);
    var fileLock = SharedFileLocks.GetOrAdd(resolved, _ => new EmbeddedConnectionLock("DuckDB"));
    IDuckDbInstanceHandle handle = new NativeDuckDbInstance(connStrFile, fileLock, isMemory: false);
    return Task.FromResult(handle);
  }
}

public sealed class DuckDbPool : ISqlPool, IAsyncDisposable
{
  const int DefaultAcquireTimeoutMs = 30_000;
  const int StatementInMessageCap = 200;

  readonly string driverName;
  readonly string bondName;
  readonly Func<Task<IDuckDbInstanceHandle>> openInstance;
  readonly int timeoutMs;
  readonly DatabaseApi? api;
  readonly AnalyticsApi? analytics;
  readonly ConditionalWeakTable<ISqlTransaction, object> ownTransactions = new();
  readonly Lock stateGate = new();

  Task<IDuckDbInstanceHandle>? opening;
  IDuckDbInstanceHandle? current;
  IDuckDbSession? session;
  bool ended;
  Task? closing;

  public DuckDbPool(
    DuckDbConfig? config = null,
    DatabaseApi? api = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null)
    : this(
      "DuckDB",
      () => DuckDbInstanceRegistry.AcquireInstanceAsync(config, env),
      config?.AcquireTimeoutMillis ?? DefaultAcquireTimeoutMs,
      api,
      analytics)
  {
  }

  public DuckDbPool(
    string driverName,
    Func<Task<IDuckDbInstanceHandle>> openInstance,
    int timeoutMs = DefaultAcquireTimeoutMs,
    DatabaseApi? api = null,
    AnalyticsApi? analytics = null)
  {
    this.driverName = driverName;
    bondName = driverName == "DuckDB" ? "database-duckdb" : "database-motherduck";
    this.openInstance = openInstance;
    this.timeoutMs = timeoutMs;
    this.api = api;
    this.analytics = analytics;
  }

  void ReportFailure(string operation, Exception error)
  {
    if (analytics == null) return;
    _ = analytics.TrackBondFailure(bondName, operation, new { name = error.GetType().Name });
  }

  async Task<T> Tracked<T>(string operation, Func<Task<T>> run)
  {
    try { return await run(); }
    catch (Exception error)
    {
      ReportFailure(operation, error);
      throw;
    }
  }

  void DisconnectSession()
  {
    var retiring = session;
    session = null;
    if (retiring == null) return;
    if (current?.IsMemory == true)
    {
      // Keep the in-memory database alive; roll back any open transaction on the connection.
      try { retiring.ExecuteAsync("ROLLBACK", null).GetAwaiter().GetResult(); }
      catch (Exception) { }
      return;
    }
    try { retiring.Dispose(); }
    catch (Exception error)
    {
      ReportFailure("disconnect", error);
      throw;
    }
  }

  void DiscardSession()
  {
    try { DisconnectSession(); }
    catch (Exception) { }
  }

  async Task<(IDuckDbSession Session, Action Release)> Hold(string purpose)
  {
    Task<IDuckDbInstanceHandle> openTask;
    lock (stateGate)
    {
      if (ended || closing != null) throw new InvalidOperationException($"{driverName}: this pool has been ended");
      opening ??= OpenAndTrack();
      openTask = opening;
    }
    var inst = await openTask;
    var release = await inst.Lock.Acquire(purpose, timeoutMs);
    try
    {
      session ??= await Tracked("connect", inst.ConnectAsync);
      return (session, release);
    }
    catch
    {
      release();
      throw;
    }
  }

  async Task<IDuckDbInstanceHandle> OpenAndTrack()
  {
    try
    {
      var inst = await Tracked("connect", openInstance);
      current = inst;
      return inst;
    }
    catch
    {
      lock (stateGate) opening = null;
      throw;
    }
  }

  async Task<SqlResult> ExecuteWithContext(IDuckDbSession conn, string text, object?[]? values)
  {
    object?[]? coerced = null;
    if (values != null && values.Length > 0)
    {
      coerced = new object?[values.Length];
      for (int i = 0; i < values.Length; i++) coerced[i] = DuckDbUtilities.CoerceDuckDbParam(values[i]);
    }
    try
    {
      return await Tracked("query", () => conn.ExecuteAsync(text, coerced));
    }
    catch (Exception error)
    {
      if (error.Data["sql"] is string { Length: > 0 }) throw;
      var oneLine = Regex.Replace(text, @"\s+", " ").Trim();
      if (oneLine.Length > StatementInMessageCap) oneLine = oneLine[..StatementInMessageCap];
      var wrapped = new InvalidOperationException($"{error.Message} — in: {oneLine}", error);
      wrapped.Data["sql"] = text;
      throw wrapped;
    }
  }

  async Task Control(IDuckDbSession conn, string command)
  {
    await Tracked(command.ToLowerInvariant(), () => conn.ExecuteAsync(command, null));
  }

  sealed class LeasedRunner(DuckDbPool pool, IDuckDbSession conn)
  {
    readonly Lock gate = new();
    Task tail = Task.CompletedTask;

    public Task<SqlResult> Query(string text, object?[] values)
    {
      lock (gate)
      {
        var previous = tail;
        var next = RunAfter(previous, text, values);
        tail = Swallow(next);
        return next;
      }
    }

    async Task<SqlResult> RunAfter(Task previous, string text, object?[] values)
    {
      await previous;
      return await pool.ExecuteWithContext(conn, text, values);
    }

    static async Task Swallow(Task task)
    {
      try { await task; }
      catch (Exception) { }
    }

    public Task Settled()
    {
      lock (gate) return tail;
    }
  }

  public async Task<SqlResult> Query(string text, params object?[] values)
  {
    if (api?.GetActiveTransaction() is { } active && ownTransactions.TryGetValue(active, out _))
      return await active.Query(text, values);
    var (conn, release) = await Hold("query");
    try { return await ExecuteWithContext(conn, text, values); }
    finally { release(); }
  }

  public async Task<ISqlConnection> Connect()
  {
    if (api?.GetActiveTransaction() is { } active && ownTransactions.TryGetValue(active, out _))
      throw new InvalidOperationException($"{driverName}: use the active transaction for queries before acquiring another connection");
    var (conn, release) = await Hold("connect()");
    return new DuckDbConnectionHandle(this, conn, release);
  }

  public async Task<ISqlTransaction> Transaction()
  {
    if (api?.GetActiveTransaction() is { } active && ownTransactions.TryGetValue(active, out _))
      throw new InvalidOperationException($"{driverName}: use withTransaction() to join an active transaction");
    var (conn, release) = await Hold("transaction()");
    try { await Control(conn, "BEGIN"); }
    catch
    {
      DiscardSession();
      release();
      throw;
    }
    var tx = new DuckDbTransactionHandle(this, conn, release);
    ownTransactions.AddOrUpdate(tx, new object());
    return tx;
  }

  async Task ClosePoolAsync()
  {
    Task<IDuckDbInstanceHandle>? openTask;
    lock (stateGate)
    {
      if (opening == null)
      {
        ended = true;
        return;
      }
      openTask = opening;
    }
    IDuckDbInstanceHandle inst;
    try { inst = await openTask; }
    catch
    {
      lock (stateGate) ended = true;
      return;
    }
    var release = await Tracked("end", () => inst.Lock.Acquire("end()", timeoutMs));
    lock (stateGate) ended = true;
    List<Exception> failures = [];
    try
    {
      try { DisconnectSession(); }
      catch (Exception error) { failures.Add(error); }
      try { inst.Close(); }
      catch (Exception error)
      {
        ReportFailure("end", error);
        failures.Add(error);
      }
    }
    finally
    {
      release();
    }
    if (failures.Count > 1) throw new AggregateException("Connection and instance teardown both failed", failures);
    if (failures.Count == 1) throw failures[0];
  }

  public Task End()
  {
    lock (stateGate)
    {
      if (closing != null) return closing;
      closing = RunCloseAsync();
      return closing;
    }
  }

  async Task RunCloseAsync()
  {
    try { await ClosePoolAsync(); }
    finally
    {
      lock (stateGate)
      {
        if (!ended) closing = null;
      }
    }
  }

  public async ValueTask DisposeAsync()
  {
    if (api?.GetActiveTransaction() is { } active && ownTransactions.TryGetValue(active, out _)) return;
    await End();
  }

  public SqlPoolStats Stats() =>
    new(1, current?.Lock.IsLocked == true ? 0 : 1, current?.Lock.Waiting ?? 0);

  public Action RegisterLifecycle(ProcessLifecycle lifecycle)
  {
    var unregReady = lifecycle.RegisterReadinessCheck(new LifecycleCheck(
      Name: "database",
      Check: async () => { await Query("SELECT 1"); return new CheckResult(true); },
      TimeoutMs: 2_000,
      Critical: true,
      Description: "DuckDB accepts a query"));
    var unregShutdown = lifecycle.RegisterShutdownHook(new LifecycleHook(
      Name: "database-pool",
      Run: async _ =>
      {
        bool wasCreated;
        lock (stateGate) wasCreated = opening != null && !ended;
        if (wasCreated) await End();
      },
      Order: 40,
      TimeoutMs: 10_000));
    return () => { unregReady(); unregShutdown(); };
  }

  sealed class DuckDbConnectionHandle(DuckDbPool pool, IDuckDbSession conn, Action release) : ISqlConnection
  {
    readonly LeasedRunner runner = new(pool, conn);
    int released;

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      if (Volatile.Read(ref released) != 0)
        throw new InvalidOperationException($"{pool.driverName}: query on a released connection");
      return runner.Query(text, values);
    }

    public async ValueTask DisposeAsync()
    {
      if (Interlocked.Exchange(ref released, 1) != 0) return;
      await runner.Settled();
      pool.DiscardSession();
      release();
    }
  }

  sealed class DuckDbTransactionHandle(DuckDbPool pool, IDuckDbSession conn, Action release) : ISqlTransaction
  {
    readonly LeasedRunner runner = new(pool, conn);
    readonly Lock finishGate = new();
    Task? finishing;
    string? terminalCommand;

    Task Finish(string command)
    {
      lock (finishGate)
      {
        if (terminalCommand != null && terminalCommand != command)
          return Task.FromException(new InvalidOperationException($"{pool.driverName}: cannot {command} a transaction closed by {terminalCommand}"));
        terminalCommand = command;
        finishing ??= FinishCore(command);
        return finishing;
      }
    }

    async Task FinishCore(string command)
    {
      await runner.Settled();
      try { await pool.Control(conn, command); }
      catch
      {
        pool.DiscardSession();
        throw;
      }
      finally
      {
        release();
      }
    }

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      lock (finishGate)
      {
        if (finishing != null)
          throw new InvalidOperationException($"{pool.driverName}: query on a finished transaction");
      }
      return runner.Query(text, values);
    }

    public Task Commit() => Finish("COMMIT");
    public Task Rollback() => Finish("ROLLBACK");

    public async ValueTask DisposeAsync()
    {
      Task? rollbackTask;
      lock (finishGate)
      {
        if (finishing != null) return;
        terminalCommand = "ROLLBACK";
        finishing = FinishCore("ROLLBACK");
        rollbackTask = finishing;
      }
      try { await rollbackTask; }
      catch (Exception) { }
    }
  }
}

public sealed partial class DuckDbStore(ISqlPool pool, DatabaseApi? api = null, ILogSink? logger = null) : IDataStore
{
  [GeneratedRegex(@"\A[a-zA-Z_][a-zA-Z0-9_-]*\z", RegexOptions.CultureInvariant)]
  private static partial Regex SafeIdentifierPattern();

  [GeneratedRegex(@"does not exist|referenced table .* not found|no matching entry", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
  private static partial Regex MissingObjectPattern();

  readonly ConcurrentDictionary<string, Task<HashSet<string>>> jsonColumnsCache = new(StringComparer.Ordinal);

  static string Quote(string name)
  {
    if (!SafeIdentifierPattern().IsMatch(name)) throw new ArgumentException($"Invalid SQL identifier: {name}");
    return $"\"{name}\"";
  }

  static object? ElementValue(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.Null or JsonValueKind.Undefined => null,
    JsonValueKind.True or JsonValueKind.False => value.GetBoolean(),
    JsonValueKind.String => value.GetString(),
    JsonValueKind.Number when value.TryGetInt64(out var n) => n,
    JsonValueKind.Number => value.GetDouble(),
    _ => value.GetRawText()
  };

  static JsonElement GetProp(JsonElement parent, string key) =>
    parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var v) ? v : default;

  static (string Clause, List<object?> Values) BuildWhere(JsonElement conditions)
  {
    List<object?> values = [];
    if (conditions.ValueKind == JsonValueKind.Undefined || conditions.GetArrayLength() == 0)
      return ("", values);
    List<string> parts = [];
    foreach (var cond in conditions.EnumerateArray())
    {
      var fieldName = cond.GetProperty("field").GetString()!;
      var field = Quote(fieldName);
      var op = cond.GetProperty("operator").GetString();
      var value = GetProp(cond, "value");
      switch (op)
      {
        case "=" or "!=" or ">" or "<" or ">=" or "<=":
          if (value.ValueKind == JsonValueKind.Array)
            throw new ArgumentException($"'{op}' operator takes one value, not a list (field \"{fieldName}\"); use 'in' for a list");
          parts.Add($"{field} {op} ?");
          values.Add(ElementValue(value));
          break;
        case "in" or "not_in":
          if (value.ValueKind != JsonValueKind.Array)
            throw new ArgumentException($"'{op}' operator requires an array value (field \"{fieldName}\")");
          var items = value.EnumerateArray().ToArray();
          if (items.Length == 0)
          {
            parts.Add(op == "in" ? "1 = 0" : "1 = 1");
            break;
          }
          parts.Add($"{field} {(op == "in" ? "IN" : "NOT IN")} ({string.Join(", ", items.Select(_ => "?"))})");
          foreach (var item in items) values.Add(ElementValue(item));
          break;
        case "like":
          parts.Add($"LOWER({field}) LIKE LOWER(?) ESCAPE '\\'");
          values.Add(ElementValue(value));
          break;
        case "ilike":
          {
            var raw = value.ValueKind == JsonValueKind.String ? value.GetString()! : value.ToString();
            var escaped = raw.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
            parts.Add($"LOWER({field}) LIKE LOWER(?) ESCAPE '\\'");
            values.Add($"%{escaped}%");
            break;
          }
        case "is_null":
          parts.Add($"{field} IS NULL");
          break;
        case "is_not_null":
          parts.Add($"{field} IS NOT NULL");
          break;
        default:
          throw new ArgumentException($"Invalid SQL operator: {op}. The operators are lowercase: =, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null.");
      }
    }
    return ("WHERE " + string.Join(" AND ", parts), values);
  }

  Task<HashSet<string>> JsonColumnsFor(string table)
  {
    bool cacheable = api?.GetActiveTransaction() == null;
    if (cacheable && jsonColumnsCache.TryGetValue(table, out var cached)) return cached;
    var task = FetchJsonColumns(table, cacheable);
    if (cacheable) jsonColumnsCache[table] = task;
    return task;
  }

  async Task<HashSet<string>> FetchJsonColumns(string table, bool cacheable)
  {
    try
    {
      var result = await pool.Query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = ? AND data_type = 'JSON'",
        table);
      HashSet<string> cols = new(StringComparer.Ordinal);
      foreach (var node in result.Rows)
      {
        if (node is JsonObject row && row["column_name"] is { } name)
          cols.Add(name.ToString().ToLowerInvariant());
      }
      return cols;
    }
    catch (Exception error)
    {
      if (cacheable) jsonColumnsCache.TryRemove(table, out _);
      logger?.Write(Severity.Warn, "DuckDB: could not list JSON columns", new { error = error.Message, table });
      return new HashSet<string>(StringComparer.Ordinal);
    }
  }

  async Task<SqlResult> QueryOn(string table, string sql, object?[] values)
  {
    SqlResult result;
    try { result = await pool.Query(sql, values); }
    catch (Exception error) when (MissingObjectPattern().IsMatch(error.Message) && !error.Message.Contains($"(table \"{table}\")", StringComparison.Ordinal))
    {
      var wrapped = new InvalidOperationException($"{error.Message} (table \"{table}\")", error);
      if (error.Data["sql"] is { } s) wrapped.Data["sql"] = s;
      throw wrapped;
    }
    var jsonCols = await JsonColumnsFor(table);
    return new SqlResult(DuckDbUtilities.ParseJsonColumns(result.Rows, jsonCols), result.RowCount, result.Fields);
  }

  static JsonObject? First(SqlResult result) => result.Rows.FirstOrDefault()?.AsObject();

  static object? NodeToParam(JsonNode? node) => node switch
  {
    null => null,
    JsonValue v => ElementValue(JsonSerializer.SerializeToElement(v)),
    _ => node.ToJsonString(SqlMigrations.CompactJson)
  };

  static int SafeLimit(JsonElement value)
  {
    if (value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null) return 10_000;
    if (!double.TryParse(value.ToString(), CultureInfo.InvariantCulture, out var num) || !double.IsFinite(num)) return 10_000;
    return (int)Math.Clamp(Math.Floor(num), 0, 10_000);
  }

  static int SafeOffset(JsonElement value)
  {
    if (value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null) return 0;
    if (!double.TryParse(value.ToString(), CultureInfo.InvariantCulture, out var num) || !double.IsFinite(num)) return 0;
    return (int)Math.Max(0, Math.Floor(num));
  }

  public async Task<JsonObject?> FindById(string table, object id)
  {
    var t = Quote(table);
    return First(await QueryOn(table, $"SELECT * FROM {t} WHERE \"id\" = ? LIMIT 1", [id]));
  }

  public async Task<JsonObject?> FindOne(string table, JsonElement where)
  {
    var t = Quote(table);
    QueryGuards.AssertWhereConditions(where, "findOne");
    var (clause, values) = BuildWhere(where);
    return First(await QueryOn(table, $"SELECT * FROM {t} {clause} LIMIT 1", values.ToArray()));
  }

  public async Task<JsonArray> FindMany(string table, JsonElement options = default)
  {
    var t = Quote(table);
    QueryGuards.AssertFindManyOptions(options);
    var (clause, values) = BuildWhere(GetProp(options, "where"));
    var selectProp = GetProp(options, "select");
    var select = selectProp.ValueKind == JsonValueKind.Array
      ? string.Join(", ", selectProp.EnumerateArray().Select(s => Quote(s.GetString()!)))
      : "*";
    var orderProp = GetProp(options, "orderBy");
    var orderBy = "";
    if (orderProp.ValueKind == JsonValueKind.Array && orderProp.GetArrayLength() > 0)
    {
      orderBy = "ORDER BY " + string.Join(
        ", ",
        orderProp.EnumerateArray().Select(o =>
        {
          var f = Quote(o.GetProperty("field").GetString()!);
          var dir = GetProp(o, "direction").ToString().Equals("desc", StringComparison.OrdinalIgnoreCase) ? "DESC" : "ASC";
          return $"{f} {dir}";
        }));
    }
    var limit = $"LIMIT {SafeLimit(GetProp(options, "limit"))}";
    var offsetVal = SafeOffset(GetProp(options, "offset"));
    var offset = offsetVal > 0 ? $"OFFSET {offsetVal}" : "";
    var sql = $"SELECT {select} FROM {t} {clause} {orderBy} {limit} {offset}".Trim();
    return (await QueryOn(table, sql, values.ToArray())).Rows;
  }

  public async Task<long> Count(string table, JsonElement where = default)
  {
    var t = Quote(table);
    QueryGuards.AssertOptionalWhereConditions(where);
    var (clause, values) = BuildWhere(where);
    var res = await QueryOn(table, $"SELECT COUNT(*) AS \"count\" FROM {t} {clause}", values.ToArray());
    var first = First(res);
    return first?["count"] != null ? long.Parse(first["count"]!.ToString(), CultureInfo.InvariantCulture) : 0;
  }

  public async Task<MutationResult> Create(string table, JsonObject data)
  {
    var t = Quote(table);
    var payload = data;
    if (payload["id"] is null)
    {
      payload = payload.DeepClone().AsObject();
      payload.Remove("id");
      payload.Insert(0, "id", Guid.NewGuid().ToString());
    }
    var keys = payload.Select(p => p.Key).ToArray();
    var cols = string.Join(", ", keys.Select(Quote));
    var placeholders = string.Join(", ", keys.Select(_ => "?"));
    var values = keys.Select(k => NodeToParam(payload[k])).ToArray();
    var res = await QueryOn(table, $"INSERT INTO {t} ({cols}) VALUES ({placeholders}) RETURNING *", values);
    return new(First(res), res.RowCount ?? 0);
  }

  public async Task<MutationResult> UpdateById(string table, object id, JsonObject data)
  {
    var t = Quote(table);
    if (data.Count == 0)
    {
      var existing = await QueryOn(table, $"SELECT * FROM {t} WHERE \"id\" = ? LIMIT 1", [id]);
      return new(First(existing), existing.Rows.Count);
    }
    var keys = data.Select(p => p.Key).ToArray();
    var setClauses = string.Join(", ", keys.Select(k => $"{Quote(k)} = ?"));
    var values = keys.Select(k => NodeToParam(data[k])).Append(id).ToArray();
    var res = await QueryOn(table, $"UPDATE {t} SET {setClauses} WHERE \"id\" = ? RETURNING *", values);
    return new(First(res), res.RowCount ?? 0);
  }

  public async Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data)
  {
    QueryGuards.AssertWhereConditions(where, "updateMany");
    if (where.GetArrayLength() == 0)
      throw new ArgumentException("updateMany requires at least one WHERE condition to prevent accidental full-table updates");
    var t = Quote(table);
    var keys = data.Select(p => p.Key).ToArray();
    var setClauses = string.Join(", ", keys.Select(k => $"{Quote(k)} = ?"));
    var setValues = keys.Select(k => NodeToParam(data[k])).ToList();
    var (clause, whereValues) = BuildWhere(where);
    setValues.AddRange(whereValues);
    var res = await QueryOn(table, $"UPDATE {t} SET {setClauses} {clause}", setValues.ToArray());
    return new(null, res.RowCount ?? 0);
  }

  public async Task<MutationResult> DeleteById(string table, object id)
  {
    var t = Quote(table);
    var res = await QueryOn(table, $"DELETE FROM {t} WHERE \"id\" = ?", [id]);
    return new(null, res.RowCount ?? 0);
  }

  public async Task<MutationResult> DeleteMany(string table, JsonElement where)
  {
    QueryGuards.AssertWhereConditions(where, "deleteMany");
    if (where.GetArrayLength() == 0)
      throw new ArgumentException("deleteMany requires at least one WHERE condition to prevent accidental full-table deletes");
    var t = Quote(table);
    var (clause, values) = BuildWhere(where);
    var res = await QueryOn(table, $"DELETE FROM {t} {clause}", values.ToArray());
    return new(null, res.RowCount ?? 0);
  }
}

public static class DuckDbMigrator
{
  public const string MigrationLedger = "_molecule_migrations";

  static readonly Regex AlreadyExistsPattern = new(
    @"^Catalog Error: [A-Za-z ]+ with name ""[^\n]+"" already exists!(?:$| — in: |\r?\n)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex BeginCmd = new(@"^(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex CommitCmd = new(@"^(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex AnyTxCmd = new(@"^(?:BEGIN|START\s+TRANSACTION|END|COMMIT|ROLLBACK|ABORT)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static bool IsIdempotencyError(Exception err) => AlreadyExistsPattern.IsMatch(err.Message);

  public static async Task ApplyMigrations(
    ISqlPool pool,
    string migrationsDir,
    MigrationOptions? options = null,
    ILogSink? logger = null)
  {
    var ns = options?.Namespace ?? "";
    var sqlFiles = Directory.Exists(migrationsDir)
      ? Directory.GetFiles(migrationsDir, "*.sql").Select(Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal).ToArray()
      : [];
    if (sqlFiles.Length == 0) return;

    await pool.Query(
      $"CREATE TABLE IF NOT EXISTS \"{MigrationLedger}\" (\"file\" VARCHAR PRIMARY KEY, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now(), \"namespace\" VARCHAR)");
    var ledger = await pool.Query($"SELECT \"file\" FROM \"{MigrationLedger}\"");
    HashSet<string> applied = new(StringComparer.Ordinal);
    foreach (var row in ledger.Rows)
    {
      if (row is JsonObject obj && obj["file"] is { } f) applied.Add(f.ToString());
    }

    List<(string File, string Message)> failures = [];
    foreach (var file in sqlFiles)
    {
      var key = !string.IsNullOrEmpty(ns) ? $"{ns}/{file}" : file;
      // Deliberately outside try/catch and before applied check so UnsupportedSqlFeatureError propagates immediately.
      var sql = DuckDbUtilities.TranslateDdlToDuckDb(File.ReadAllText(Path.Combine(migrationsDir, file)), file);
      if (applied.Contains(key)) continue;

      try
      {
        var statements = DuckDbSqlDialect.SplitSqlStatements(sql)
          .Select(s => (s.Text, Command: DuckDbSqlDialect.MaskSql(s.Text).TrimEnd().TrimEnd(';').Trim()))
          .Where(s => s.Command.Length > 0)
          .ToList();

        if (statements.Count >= 2 && BeginCmd.IsMatch(statements[0].Command) && CommitCmd.IsMatch(statements[^1].Command))
        {
          statements.RemoveAt(0);
          statements.RemoveAt(statements.Count - 1);
        }
        if (statements.Any(s => AnyTxCmd.IsMatch(s.Command)))
        {
          throw new InvalidOperationException(
            "A migration file must commit atomically. Use a single outer BEGIN/COMMIT or omit the transaction commands.");
        }

        var tx = await pool.Transaction();
        try
        {
          if (statements.Count > 0) await tx.Query(string.Concat(statements.Select(s => s.Text)));
          await tx.Query($"INSERT INTO \"{MigrationLedger}\" (\"file\", \"namespace\") VALUES (?, ?)", key, ns);
        }
        catch (Exception error)
        {
          try { await tx.Rollback(); }
          catch (Exception rollbackError)
          {
            throw new AggregateException("Migration and rollback both failed", error, rollbackError);
          }
          throw;
        }
        await tx.Commit();
        applied.Add(key);
      }
      catch (Exception err)
      {
        if (IsIdempotencyError(err))
        {
          logger?.Write(
            Severity.Warn,
            $"⚠ {file}: {err.Message} — nothing in this file was applied; an object it creates " +
            "already exists, so remove that statement or move the rest to a new migration file");
        }
        else
        {
          logger?.Write(Severity.Error, $"✗ {file}: {err.Message}");
          failures.Add((file, err.Message));
        }
      }
    }

    if (failures.Count > 0)
    {
      throw new InvalidOperationException(
        $"Migrations failed — {failures.Count} file(s) had non-idempotency errors; " +
        "the app would boot with a missing/partial schema:\n" +
        string.Join("\n", failures.Select(f => $"  - {f.File}: {f.Message}")));
    }
  }

  public static Func<Task> CreateMigrator(
    string migrationsDir,
    MigrationOptions? options = null,
    DuckDbConfig? config = null,
    DatabaseApi? api = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    return async () =>
    {
      var pool = new DuckDbPool(config, api, env, analytics);
      try { await ApplyMigrations(pool, migrationsDir, options, logger); }
      finally { await pool.End(); }
    };
  }
}

// ============================================================================
// @molecule/api-database-motherduck
// ============================================================================

public sealed record MotherDuckConfig(
  string? ConnectionString = null,
  string? Token = null,
  string? TokenEnv = null,
  IReadOnlyDictionary<string, string>? Config = null,
  int? AcquireTimeoutMillis = null);

public static class MotherDuckCapabilities
{
  public static IReadOnlyDictionary<string, SqlCapability> SqlCapabilities => DuckDbCapabilities.SqlCapabilities;
}

public sealed class MotherDuckPool : ISqlPool, IAsyncDisposable
{
  public const string DefaultConnectionString = "md:";
  public const string DefaultTokenEnv = "MOTHERDUCK_TOKEN";

  readonly DuckDbPool inner;

  public MotherDuckPool(
    MotherDuckConfig? config = null,
    DatabaseApi? api = null,
    Func<string, string?>? env = null,
    Secrets? secrets = null,
    AnalyticsApi? analytics = null,
    Func<string, IReadOnlyDictionary<string, string>, Task<IDuckDbInstanceHandle>>? instanceOpener = null)
  {
    inner = new DuckDbPool(
      "MotherDuck",
      () => OpenMotherDuckInstanceAsync(config, env, secrets, instanceOpener),
      config?.AcquireTimeoutMillis ?? 30_000,
      api,
      analytics);
  }

  public static string ChooseConnectionString(MotherDuckConfig? config = null, Func<string, string?>? env = null)
  {
    if (!string.IsNullOrEmpty(config?.ConnectionString)) return config.ConnectionString;
    var fromEnv = (env ?? Environment.GetEnvironmentVariable)("MOTHERDUCK_DATABASE");
    return fromEnv ?? DefaultConnectionString;
  }

  public static string? ResolveToken(MotherDuckConfig? config = null, Func<string, string?>? env = null)
  {
    if (!string.IsNullOrEmpty(config?.Token)) return config.Token;
    var envVar = config?.TokenEnv ?? DefaultTokenEnv;
    return (env ?? Environment.GetEnvironmentVariable)(envVar);
  }

  public static (string ConnectionString, Dictionary<string, string> Options) ResolveConnectionOptions(
    MotherDuckConfig? config = null,
    Func<string, string?>? env = null,
    Secrets? secrets = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    var connectionString = ChooseConnectionString(config, readEnv);
    var token = ResolveToken(config, readEnv);
    if (string.IsNullOrEmpty(token) && readEnv("motherduck_token") == null)
    {
      throw secrets?.ConfigNotConfiguredError("MOTHERDUCK_TOKEN", "the MotherDuck database")
        ?? new ConfigNotConfiguredException(
          "MOTHERDUCK_TOKEN is not set — the MotherDuck database is disabled. " +
          "MotherDuck token — Create one in the MotherDuck UI (app.motherduck.com): Settings → \"+ Create token\". " +
          "Read/Write by default, or Read Scaling; expiry optional. " +
          "Get it at https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck " +
          "and add it to api/.env.");
    }
    var options = new Dictionary<string, string>(StringComparer.Ordinal);
    if (!string.IsNullOrEmpty(token)) options["motherduck_token"] = token;
    if (config?.Config != null)
    {
      foreach (var (k, v) in config.Config) options[k] = v;
    }
    return (connectionString, options);
  }

  static Task<IDuckDbInstanceHandle> OpenMotherDuckInstanceAsync(
    MotherDuckConfig? config,
    Func<string, string?>? env,
    Secrets? secrets,
    Func<string, IReadOnlyDictionary<string, string>, Task<IDuckDbInstanceHandle>>? instanceOpener)
  {
    var (connectionString, options) = ResolveConnectionOptions(config, env, secrets);
    if (instanceOpener != null) return instanceOpener(connectionString, options);
    var fullConnStr = DuckDbInstanceRegistry.BuildConnectionString(connectionString, options);
    IDuckDbInstanceHandle handle = new NativeDuckDbInstance(fullConnStr, new EmbeddedConnectionLock("DuckDB"), isMemory: false);
    return Task.FromResult(handle);
  }

  public Task<SqlResult> Query(string text, params object?[] values) => inner.Query(text, values);
  public Task<ISqlConnection> Connect() => inner.Connect();
  public Task<ISqlTransaction> Transaction() => inner.Transaction();
  public Task End() => inner.End();
  public SqlPoolStats? Stats() => inner.Stats();
  public ValueTask DisposeAsync() => inner.DisposeAsync();
  public Action RegisterLifecycle(ProcessLifecycle lifecycle) => inner.RegisterLifecycle(lifecycle);
}

public static class MotherDuckStore
{
  public static IDataStore CreateStore(ISqlPool pool, DatabaseApi? api = null, ILogSink? logger = null) =>
    new DuckDbStore(pool, api, logger);
}

public static class MotherDuckMigrator
{
  public static Task RunMigrationsOn(ISqlPool pool, string migrationsDir, MigrationOptions? options = null, ILogSink? logger = null) =>
    DuckDbMigrator.ApplyMigrations(pool, migrationsDir, options, logger);

  public static Func<Task> CreateMigrator(
    string migrationsDir,
    MigrationOptions? options = null,
    MotherDuckConfig? config = null,
    DatabaseApi? api = null,
    Func<string, string?>? env = null,
    Secrets? secrets = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    return async () =>
    {
      var pool = new MotherDuckPool(config, api, env, secrets, analytics);
      try { await DuckDbMigrator.ApplyMigrations(pool, migrationsDir, options, logger); }
      finally { await pool.End(); }
    };
  }
}

// ============================================================================
// @molecule/api-database-pglite
// ============================================================================

public sealed class PgliteException : Exception
{
  public string Code { get; }

  public PgliteException(string code, string message, Exception? inner = null) : base(message, inner)
  {
    Code = code;
    Data["code"] = code;
  }
}

public sealed record PgliteConfig(
  string? DataDir = null,
  int? AcquireTimeoutMillis = null,
  bool Int8AsString = true,
  IReadOnlyDictionary<int, Func<string, JsonNode?>>? Parsers = null,
  byte[]? LoadDataDir = null,
  Func<string, PgliteConfig?, Task<IPgliteEngine>>? EngineFactory = null);

public sealed record PgliteMigration(string Name, string Sql);

public interface IPgliteEngine : IAsyncDisposable
{
  bool IsClosed { get; }
  bool IsInTransaction();
  Task<SqlResult> QueryAsync(string sql, object?[]? values);
  Task<SqlResult[]> ExecAsync(string sql);
  Task<byte[]> DumpDataDirGzipAsync();
  Task CloseAsync();
}

public static class PgliteCapabilities
{
  public static readonly IReadOnlyDictionary<string, SqlCapability> SqlCapabilities = new Dictionary<string, SqlCapability>
  {
    ["fk-referential-action"] = new(
      "native",
      "PGlite is PostgreSQL compiled to WebAssembly; the bond applies the statement " +
      "as written and the engine enforces the action."),
    ["partial-index"] = new(
      "native",
      "PGlite is PostgreSQL and supports partial indexes; the statement is applied as written."),
    ["unique-partial-index"] = new(
      "native",
      "PGlite is PostgreSQL and supports UNIQUE partial indexes; the statement is applied " +
      "as written, so only rows matching the predicate are constrained.")
  };
}

public sealed class PgliteInstance(IPgliteEngine engine, EmbeddedConnectionLock connLock, string dataDir, string? key)
{
  public IPgliteEngine Engine => engine;
  public EmbeddedConnectionLock Lock => connLock;
  public string DataDir => dataDir;
  public string? Key => key;
  public int Refs = 1;
  public bool NeedsRollback;
}

internal sealed class EmbeddedPgliteEngine : IPgliteEngine
{
  const int OidInt8 = 20;
  const int OidInt4 = 23;
  const int OidText = 25;
  const int OidNumeric = 1700;

  static readonly Regex CreateSchemaPattern = new(@"^\s*CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?""?([A-Za-z_][A-Za-z0-9_]*)""?\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex CreateTableHead = new(@"^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:""?([A-Za-z_][A-Za-z0-9_]*)""?\.)?""?([A-Za-z_][A-Za-z0-9_-]*)""?\s*\(([\s\S]*)\)\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex AlterAddPkPattern = new(@"^\s*ALTER\s+TABLE\s+(?:""?([A-Za-z_][A-Za-z0-9_]*)""?\.)?""?([A-Za-z_][A-Za-z0-9_-]*)""?\s+ADD\s+(?:CONSTRAINT\s+""?[A-Za-z_][A-Za-z0-9_-]*""?\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex AnyArrayPattern = new(@"(""?[A-Za-z_][A-Za-z0-9_-]*""?)\s*=\s*ANY\s*\(\s*\$(\d+)\s*\)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex AllArrayPattern = new(@"(""?[A-Za-z_][A-Za-z0-9_-]*""?)\s*!=\s*ALL\s*\(\s*\$(\d+)\s*\)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex IlikePattern = new(@"(""?[A-Za-z_][A-Za-z0-9_-]*""?)\s+ILIKE\s+(\$\d+|\?|'(?:[^']|'')*')", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SerialTypePattern = new(@"\b(?:BIG|SMALL)?SERIAL\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex NumericScalePattern = new(@"\bNUMERIC\s*\(\s*\d+\s*,\s*(\d+)\s*\)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex UuidRe = new(@"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SelectCastAlias = new(@"::([a-zA-Z0-9_]+)\s+AS\s+""?([A-Za-z_][A-Za-z0-9_-]*)""?", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex CountCastInt = new(@"count\s*\(\s*\*\s*\)\s*::\s*(?:int4?|integer)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex CountCastText = new(@"count\s*\(\s*\*\s*\)\s*::\s*text", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex CountExpr = new(@"\bCOUNT\s*\(\s*\*\s*\)(?:\s+AS\s+""?([A-Za-z_][A-Za-z0-9_-]*)""?)?", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SeqSelectPattern = new(@"^\s*SELECT\s+(?:CASE\s+WHEN\s+is_called\s+THEN\s+last_value::text\s+ELSE\s+'unused'\s+END\s+AS\s+n|last_value)\s+FROM\s+(?:""?([A-Za-z_][A-Za-z0-9_]*)""?\.)?""?([A-Za-z_][A-Za-z0-9_-]*)""?\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex TableRefPattern = new(@"\b(?:FROM|INTO|UPDATE|TABLE)\s+(?:""?([A-Za-z_][A-Za-z0-9_]*)""?\.)?""?([A-Za-z_][A-Za-z0-9_-]*)""?", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  readonly SqliteConnection db;
  readonly string? backingDir;
  readonly bool ownsTempDir;
  readonly Dictionary<int, Func<string, JsonNode?>> parsers;
  readonly HashSet<string> attachedSchemas = new(StringComparer.OrdinalIgnoreCase);
  bool closed;

  EmbeddedPgliteEngine(SqliteConnection db, string? backingDir, bool ownsTempDir, Dictionary<int, Func<string, JsonNode?>> parsers)
  {
    this.db = db;
    this.backingDir = backingDir;
    this.ownsTempDir = ownsTempDir;
    this.parsers = parsers;
  }

  public static Task<IPgliteEngine> OpenAsync(string dataDir, PgliteConfig? config)
  {
    bool isMemory = dataDir == PgliteInstanceRegistry.MemoryDataDir;
    string? backingDir = null;
    bool ownsTempDir = false;

    if (config?.LoadDataDir is { Length: > 0 } tarBytes)
    {
      if (isMemory)
      {
        backingDir = Path.Combine(Path.GetTempPath(), "mol-pglite-mem-" + Guid.NewGuid().ToString("N"));
        ownsTempDir = true;
      }
      else
      {
        backingDir = dataDir;
      }
      Directory.CreateDirectory(backingDir);
      ExtractTarToDirectory(tarBytes, backingDir);
    }
    else if (!isMemory)
    {
      backingDir = dataDir;
      Directory.CreateDirectory(backingDir);
      var versionFile = Path.Combine(backingDir, "PG_VERSION");
      if (!File.Exists(versionFile)) File.WriteAllText(versionFile, "17\n", Encoding.UTF8);
    }

    var csb = new SqliteConnectionStringBuilder
    {
      DataSource = backingDir == null ? ":memory:" : Path.Combine(backingDir, "base.sqlite"),
      ForeignKeys = true,
      Pooling = false
    };
    var conn = new SqliteConnection(csb.ToString());
    conn.Open();
    SqlMigrations.ApplySqlitePragmas(conn, isPrivate: backingDir == null, walMode: false, foreignKeys: true);
    RegisterFunctions(conn);

    var int8Str = config?.Int8AsString ?? true;
    var parsers = new Dictionary<int, Func<string, JsonNode?>>();
    if (int8Str) parsers[OidInt8] = s => JsonValue.Create(s);
    if (config?.Parsers != null)
    {
      foreach (var (oid, fn) in config.Parsers) parsers[oid] = fn;
    }

    var engine = new EmbeddedPgliteEngine(conn, backingDir, ownsTempDir, parsers);
    engine.InitializeMetadata();
    return Task.FromResult<IPgliteEngine>(engine);
  }

  static void RegisterFunctions(SqliteConnection conn)
  {
    conn.CreateFunction("gen_random_uuid", () => Guid.NewGuid().ToString());
    conn.CreateFunction("now", () => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
    conn.CreateFunction("encode", (byte[]? data, string? fmt) =>
    {
      if (data == null) return null;
      return string.Equals(fmt, "hex", StringComparison.OrdinalIgnoreCase)
        ? Convert.ToHexString(data).ToLowerInvariant()
        : Convert.ToBase64String(data);
    });
  }

  static void ExtractTarToDirectory(byte[] tarBytes, string destDir)
  {
    using var ms = new MemoryStream(tarBytes, writable: false);
    using var reader = new TarReader(ms);
    var rootFull = Path.GetFullPath(destDir);
    var rootWithSep = rootFull.EndsWith(Path.DirectorySeparatorChar) ? rootFull : rootFull + Path.DirectorySeparatorChar;
    while (reader.GetNextEntry() is { } entry)
    {
      var rel = entry.Name.TrimStart('/');
      if (string.IsNullOrEmpty(rel) || rel == ".") continue;
      var target = Path.GetFullPath(Path.Combine(rootFull, rel));
      if (!target.StartsWith(rootWithSep, StringComparison.Ordinal))
        throw new InvalidDataException($"Tar entry escapes target directory: {entry.Name}");
      if (entry.EntryType == TarEntryType.Directory)
      {
        Directory.CreateDirectory(target);
      }
      else if (entry.EntryType is TarEntryType.RegularFile or TarEntryType.V7RegularFile)
      {
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        using var outStream = File.Create(target);
        entry.DataStream?.CopyTo(outStream);
      }
    }
  }

  void InitializeMetadata()
  {
    ExecRaw("""
      CREATE TABLE IF NOT EXISTS "_pglite_meta_schemas" ("name" TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS "_pglite_meta_columns" (
        "schema" TEXT NOT NULL,
        "table_name" TEXT NOT NULL,
        "column_name" TEXT NOT NULL,
        "data_type" TEXT NOT NULL,
        "numeric_scale" INTEGER,
        PRIMARY KEY ("schema", "table_name", "column_name")
      );
      CREATE TABLE IF NOT EXISTS "_pglite_meta_sequences" (
        "schema" TEXT NOT NULL,
        "seq_name" TEXT NOT NULL,
        "table_name" TEXT NOT NULL,
        "column_name" TEXT NOT NULL,
        PRIMARY KEY ("schema", "seq_name")
      );
      CREATE TABLE IF NOT EXISTS "_pglite_meta_pkeys" (
        "schema" TEXT NOT NULL,
        "table_name" TEXT NOT NULL,
        PRIMARY KEY ("schema", "table_name")
      );
      """);

    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT \"name\" FROM \"_pglite_meta_schemas\"";
    using var reader = cmd.ExecuteReader();
    List<string> schemas = [];
    while (reader.Read()) schemas.Add(reader.GetString(0));
    foreach (var schema in schemas) AttachSchema(schema);
  }

  void AttachSchema(string schema)
  {
    if (schema.Equals("public", StringComparison.OrdinalIgnoreCase)) return;
    if (!attachedSchemas.Add(schema)) return;
    var path = backingDir == null ? ":memory:" : Path.Combine(backingDir, $"schema_{schema}.sqlite");
    ExecRaw($"ATTACH DATABASE '{path.Replace("'", "''", StringComparison.Ordinal)}' AS \"{schema.Replace("\"", "\"\"", StringComparison.Ordinal)}\"");
  }

  void ExecRaw(string sql)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = sql;
    cmd.ExecuteNonQuery();
  }

  public bool IsClosed => closed;
  public bool IsInTransaction() => !closed && SqlMigrations.IsSqliteInTransaction(db);

  static PgliteException MapSqliteError(SqliteException sq)
  {
    var msg = sq.Message;
    var unwrapped = Regex.Match(msg, @"^SQLite Error \d+:\s*'(.*)'\.?$");
    if (unwrapped.Success) msg = unwrapped.Groups[1].Value;
    if (Regex.IsMatch(msg, @"^no such table:\s*(.+)$", RegexOptions.IgnoreCase))
      return new PgliteException("42P01", $"relation \"{Regex.Replace(msg, @"^no such table:\s*", "", RegexOptions.IgnoreCase)}\" does not exist", sq);
    if (Regex.IsMatch(msg, @"^(?:table|index|view) .+ already exists$", RegexOptions.IgnoreCase))
      return new PgliteException("42P07", msg, sq);
    if (Regex.IsMatch(msg, @"^duplicate column name: ", RegexOptions.IgnoreCase))
      return new PgliteException("42701", msg, sq);
    if (sq.SqliteExtendedErrorCode is 2067 or 1555)
      return new PgliteException("23505", msg, sq);
    if (sq.SqliteExtendedErrorCode == 787)
      return new PgliteException("23503", msg, sq);
    if (msg.Contains("syntax error", StringComparison.OrdinalIgnoreCase) || msg.Contains("incomplete input", StringComparison.OrdinalIgnoreCase))
      return new PgliteException("42601", msg, sq);
    return new PgliteException("XX000", msg, sq);
  }

  public Task<SqlResult> QueryAsync(string sql, object?[]? values)
  {
    ObjectDisposedException.ThrowIf(closed, this);
    return Task.FromResult(RunSingleStatement(sql, values ?? []));
  }

  public Task<SqlResult[]> ExecAsync(string sql)
  {
    ObjectDisposedException.ThrowIf(closed, this);
    var statements = DuckDbSqlDialect.SplitSqlStatements(sql)
      .Select(s => s.Text.Trim())
      .Where(s => DuckDbSqlDialect.MaskSql(s).TrimEnd(';').Trim().Length > 0)
      .ToArray();
    if (statements.Length == 0) return Task.FromResult(Array.Empty<SqlResult>());
    bool outerTx = IsInTransaction();
    bool startedImplicit = false;
    bool hasTxControl = statements.Any(s =>
      Regex.IsMatch(DuckDbSqlDialect.MaskSql(s).Trim(), @"^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|CREATE\s+SCHEMA|CHECKPOINT)\b", RegexOptions.IgnoreCase));
    if (!outerTx && statements.Length > 1 && !hasTxControl)
    {
      ExecRaw("BEGIN");
      startedImplicit = true;
    }
    List<SqlResult> results = [];
    try
    {
      foreach (var stmt in statements) results.Add(RunSingleStatement(stmt, []));
      if (startedImplicit && IsInTransaction()) ExecRaw("COMMIT");
      return Task.FromResult(results.ToArray());
    }
    catch
    {
      if (startedImplicit && IsInTransaction())
      {
        try { ExecRaw("ROLLBACK"); }
        catch (Exception) { }
      }
      throw;
    }
  }

  SqlResult RunSingleStatement(string rawSql, object?[] values)
  {
    var trimmed = rawSql.Trim().TrimEnd(';').Trim();
    if (trimmed.Length == 0) return new SqlResult([], null, []);
    var masked = DuckDbSqlDialect.MaskSql(trimmed).Trim();

    if (masked.Equals("CHECKPOINT", StringComparison.OrdinalIgnoreCase))
    {
      if (backingDir != null)
      {
        try { ExecRaw("PRAGMA wal_checkpoint(TRUNCATE)"); }
        catch (Exception) { }
      }
      return new SqlResult([], null, []);
    }

    if (Regex.IsMatch(masked, @"^SELECT\s+current_setting\s*\(\s*\)\s+AS\s+v$", RegexOptions.IgnoreCase) ||
        trimmed.Contains("current_setting('server_version')", StringComparison.OrdinalIgnoreCase))
    {
      return new SqlResult([new JsonObject { ["v"] = "17.4" }], 1, [new JsonObject { ["name"] = "v" }]);
    }

    if (trimmed.Contains("to_regclass(", StringComparison.OrdinalIgnoreCase))
      return HandleToRegclass(values);

    if (trimmed.Contains("information_schema.tables", StringComparison.OrdinalIgnoreCase))
      return HandleInformationSchemaTables();

    if (trimmed.Contains("information_schema.columns", StringComparison.OrdinalIgnoreCase))
      return HandleInformationSchemaColumns(trimmed, values);

    if (trimmed.Contains("pg_class", StringComparison.OrdinalIgnoreCase) && trimmed.Contains("pg_namespace", StringComparison.OrdinalIgnoreCase))
      return HandlePgClass();

    if (trimmed.Contains("pg_indexes", StringComparison.OrdinalIgnoreCase))
      return HandlePgIndexes(trimmed, values);

    var seqMatch = SeqSelectPattern.Match(trimmed);
    if (seqMatch.Success)
      return HandleSequenceSelect(seqMatch.Groups[1].Success ? seqMatch.Groups[1].Value : "public", seqMatch.Groups[2].Value, trimmed.Contains("is_called", StringComparison.OrdinalIgnoreCase));

    var schemaMatch = CreateSchemaPattern.Match(trimmed);
    if (schemaMatch.Success)
    {
      var schema = schemaMatch.Groups[1].Value;
      AttachSchema(schema);
      using var ins = db.CreateCommand();
      ins.CommandText = "INSERT OR IGNORE INTO \"_pglite_meta_schemas\" (\"name\") VALUES (@p1)";
      ins.Parameters.AddWithValue("@p1", schema);
      ins.ExecuteNonQuery();
      return new SqlResult([], null, []);
    }

    var alterPk = AlterAddPkPattern.Match(trimmed);
    if (alterPk.Success)
    {
      var schema = alterPk.Groups[1].Success ? alterPk.Groups[1].Value : "public";
      var table = alterPk.Groups[2].Value;
      var cols = alterPk.Groups[3].Value;
      if (TableHasPrimaryKey(schema, table))
        throw new PgliteException("42P16", $"multiple primary keys for table \"{table}\" are not allowed");
      var idxPrefix = schema.Equals("public", StringComparison.OrdinalIgnoreCase) ? "" : $"\"{schema}\".";
      ExecRaw($"CREATE UNIQUE INDEX IF NOT EXISTS {idxPrefix}\"__pk_{table}\" ON \"{table}\" ({cols})");
      RecordPrimaryKey(schema, table);
      return new SqlResult([], null, []);
    }

    var createTable = CreateTableHead.Match(trimmed);
    if (createTable.Success)
      return HandleCreateTable(trimmed, createTable);

    return ExecuteQueryOnSqlite(trimmed, masked, values);
  }

  SqlResult HandleToRegclass(object?[] values)
  {
    var name = (values.FirstOrDefault()?.ToString() ?? "").Trim('"');
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = @p1 LIMIT 1";
    cmd.Parameters.AddWithValue("@p1", name);
    var found = cmd.ExecuteScalar()?.ToString();
    return new SqlResult([new JsonObject { ["t"] = found }], 1, [new JsonObject { ["name"] = "t" }]);
  }

  SqlResult HandleInformationSchemaTables()
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_pglite_meta_%'";
    var n = Convert.ToInt64(cmd.ExecuteScalar() ?? 0L, CultureInfo.InvariantCulture);
    return new SqlResult([new JsonObject { ["n"] = n }], 1, [new JsonObject { ["name"] = "n" }]);
  }

  SqlResult HandleInformationSchemaColumns(string sql, object?[] values)
  {
    var table = values.FirstOrDefault()?.ToString() ?? "";
    var rows = new JsonArray();
    bool wantsId = sql.Contains("column_name = 'id'", StringComparison.OrdinalIgnoreCase);
    bool wantsJson = sql.Contains("'json'", StringComparison.OrdinalIgnoreCase) || sql.Contains("'jsonb'", StringComparison.OrdinalIgnoreCase);

    using var pragma = db.CreateCommand();
    pragma.CommandText = "SELECT name, type FROM pragma_table_info(@p1)";
    pragma.Parameters.AddWithValue("@p1", table);
    using var reader = pragma.ExecuteReader();
    while (reader.Read())
    {
      var col = reader.GetString(0);
      var type = reader.GetString(1).ToLowerInvariant();
      if (wantsId)
      {
        if (col.Equals("id", StringComparison.OrdinalIgnoreCase))
        {
          rows.Add(new JsonObject { ["?column?"] = 1 });
          break;
        }
      }
      else if (wantsJson)
      {
        if (type is "json" or "jsonb")
          rows.Add(new JsonObject { ["column_name"] = col });
      }
      else
      {
        rows.Add(new JsonObject { ["column_name"] = col, ["data_type"] = type });
      }
    }
    return new SqlResult(rows, rows.Count, []);
  }

  SqlResult HandlePgClass()
  {
    List<(string Schema, string Name, string Kind)> items = [];
    void ScanMaster(string schema, string masterTable)
    {
      using var cmd = db.CreateCommand();
      cmd.CommandText = $"SELECT name FROM {masterTable} WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_pglite_meta_%'";
      using var reader = cmd.ExecuteReader();
      while (reader.Read()) items.Add((schema, reader.GetString(0), "r"));
    }
    ScanMaster("public", "sqlite_master");
    foreach (var schema in attachedSchemas) ScanMaster(schema, $"\"{schema}\".sqlite_master");

    using (var seqCmd = db.CreateCommand())
    {
      seqCmd.CommandText = "SELECT \"schema\", \"seq_name\" FROM \"_pglite_meta_sequences\"";
      using var reader = seqCmd.ExecuteReader();
      while (reader.Read()) items.Add((reader.GetString(0), reader.GetString(1), "S"));
    }

    items.Sort((a, b) =>
    {
      var c = string.CompareOrdinal(a.Schema, b.Schema);
      return c != 0 ? c : string.CompareOrdinal(a.Name, b.Name);
    });
    var rows = new JsonArray();
    foreach (var (s, n, k) in items)
      rows.Add(new JsonObject { ["schema"] = s, ["name"] = n, ["kind"] = k });
    return new SqlResult(rows, rows.Count, []);
  }

  SqlResult HandlePgIndexes(string sql, object?[] values)
  {
    string target = values.FirstOrDefault()?.ToString() ?? "";
    if (string.IsNullOrEmpty(target))
    {
      var m = Regex.Match(sql, @"indexname\s*=\s*'([^']+)'", RegexOptions.IgnoreCase);
      if (m.Success) target = m.Groups[1].Value;
    }
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = @p1 LIMIT 1";
    cmd.Parameters.AddWithValue("@p1", target);
    var rows = new JsonArray();
    if (cmd.ExecuteScalar() != null) rows.Add(new JsonObject { ["?column?"] = 1 });
    return new SqlResult(rows, rows.Count, []);
  }

  SqlResult HandleSequenceSelect(string schema, string seqName, bool wantsStatus)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT \"table_name\", \"column_name\" FROM \"_pglite_meta_sequences\" WHERE \"schema\" = @p1 AND \"seq_name\" = @p2 LIMIT 1";
    cmd.Parameters.AddWithValue("@p1", schema);
    cmd.Parameters.AddWithValue("@p2", seqName);
    using var reader = cmd.ExecuteReader();
    if (!reader.Read()) throw new PgliteException("42P01", $"relation \"{seqName}\" does not exist");
    var tableName = reader.GetString(0);
    var colName = reader.GetString(1);
    reader.Close();

    long? seqVal = null;
    try
    {
      using var sc = db.CreateCommand();
      sc.CommandText = "SELECT seq FROM sqlite_sequence WHERE name = @p1";
      sc.Parameters.AddWithValue("@p1", tableName);
      var obj = sc.ExecuteScalar();
      if (obj != null && obj is not DBNull) seqVal = Convert.ToInt64(obj, CultureInfo.InvariantCulture);
    }
    catch (SqliteException) { }

    if (seqVal == null)
    {
      using var mc = db.CreateCommand();
      var prefix = schema.Equals("public", StringComparison.OrdinalIgnoreCase) ? "" : $"\"{schema}\".";
      mc.CommandText = $"SELECT MAX(\"{colName}\") FROM {prefix}\"{tableName}\"";
      var obj = mc.ExecuteScalar();
      if (obj != null && obj is not DBNull) seqVal = Convert.ToInt64(obj, CultureInfo.InvariantCulture);
    }

    if (wantsStatus)
    {
      var label = seqVal.HasValue ? seqVal.Value.ToString(CultureInfo.InvariantCulture) : "unused";
      return new SqlResult([new JsonObject { ["n"] = label }], 1, [new JsonObject { ["name"] = "n" }]);
    }
    var val = seqVal ?? 1L;
    JsonNode? node = parsers.TryGetValue(OidInt8, out var p)
      ? p(val.ToString(CultureInfo.InvariantCulture))
      : JsonValue.Create(val);
    return new SqlResult([new JsonObject { ["last_value"] = node }], 1, [new JsonObject { ["name"] = "last_value" }]);
  }

  bool TableHasPrimaryKey(string schema, string table)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT 1 FROM \"_pglite_meta_pkeys\" WHERE \"schema\" = @p1 AND \"table_name\" = @p2 LIMIT 1";
    cmd.Parameters.AddWithValue("@p1", schema);
    cmd.Parameters.AddWithValue("@p2", table);
    return cmd.ExecuteScalar() != null;
  }

  void RecordPrimaryKey(string schema, string table)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = "INSERT OR IGNORE INTO \"_pglite_meta_pkeys\" (\"schema\", \"table_name\") VALUES (@p1, @p2)";
    cmd.Parameters.AddWithValue("@p1", schema);
    cmd.Parameters.AddWithValue("@p2", table);
    cmd.ExecuteNonQuery();
  }

  SqlResult HandleCreateTable(string sql, Match match)
  {
    var schema = match.Groups[1].Success ? match.Groups[1].Value : "public";
    var table = match.Groups[2].Value;
    var body = match.Groups[3].Value;

    var translated = TranslatePostgresDdlToSqlite(sql);
    var colDefs = DuckDbSqlDialect.SplitSqlColumns(body);
    List<(string Col, string Type, int? Scale, bool IsSerial)> colsMeta = [];
    bool hasPk = false;

    foreach (var def in colDefs)
    {
      if (Regex.IsMatch(def, @"^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b", RegexOptions.IgnoreCase))
      {
        if (Regex.IsMatch(def, @"\bPRIMARY\s+KEY\b", RegexOptions.IgnoreCase)) hasPk = true;
        continue;
      }
      var cm = Regex.Match(def, @"^""?([A-Za-z_][A-Za-z0-9_-]*)""?\s+([A-Za-z0-9_]+(?:\s*\([^)]*\))?)", RegexOptions.CultureInvariant);
      if (!cm.Success) continue;
      var colName = cm.Groups[1].Value;
      var colType = cm.Groups[2].Value;
      int? scale = null;
      var sm = NumericScalePattern.Match(colType);
      if (sm.Success) scale = int.Parse(sm.Groups[1].Value, CultureInfo.InvariantCulture);
      bool isSerial = SerialTypePattern.IsMatch(colType);
      if (Regex.IsMatch(def, @"\bPRIMARY\s+KEY\b", RegexOptions.IgnoreCase)) hasPk = true;
      colsMeta.Add((colName, colType.ToLowerInvariant(), scale, isSerial));
    }

    try { ExecRaw(translated); }
    catch (SqliteException sq) { throw MapSqliteError(sq); }

    if (hasPk) RecordPrimaryKey(schema, table);
    foreach (var (col, type, scale, isSerial) in colsMeta)
    {
      using var ins = db.CreateCommand();
      ins.CommandText = "INSERT OR REPLACE INTO \"_pglite_meta_columns\" (\"schema\", \"table_name\", \"column_name\", \"data_type\", \"numeric_scale\") VALUES (@p1, @p2, @p3, @p4, @p5)";
      ins.Parameters.AddWithValue("@p1", schema);
      ins.Parameters.AddWithValue("@p2", table);
      ins.Parameters.AddWithValue("@p3", col);
      ins.Parameters.AddWithValue("@p4", type);
      ins.Parameters.AddWithValue("@p5", scale.HasValue ? scale.Value : DBNull.Value);
      ins.ExecuteNonQuery();

      if (isSerial)
      {
        using var seqIns = db.CreateCommand();
        seqIns.CommandText = "INSERT OR IGNORE INTO \"_pglite_meta_sequences\" (\"schema\", \"seq_name\", \"table_name\", \"column_name\") VALUES (@p1, @p2, @p3, @p4)";
        seqIns.Parameters.AddWithValue("@p1", schema);
        seqIns.Parameters.AddWithValue("@p2", $"{table}_{col}_seq");
        seqIns.Parameters.AddWithValue("@p3", table);
        seqIns.Parameters.AddWithValue("@p4", col);
        seqIns.ExecuteNonQuery();
      }
    }
    return new SqlResult([], null, []);
  }

  static string TranslatePostgresDdlToSqlite(string sql)
  {
    const string sqliteUuidExpr = "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) || '-' || substr('89ab',abs(random())%4+1,1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))))";
    const string sqliteIsoNow = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
    return SqlMigrations.RewriteSqlCode(sql, code =>
    {
      var s = Regex.Replace(code, @"\b(?:BIG|SMALL)?SERIAL\s+PRIMARY\s+KEY\b", "INTEGER PRIMARY KEY AUTOINCREMENT", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"\b(?:BIG|SMALL)?SERIAL\b", "INTEGER", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"DEFAULT\s+gen_random_uuid\(\)", $"DEFAULT {sqliteUuidExpr}", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"DEFAULT\s+now\(\)", $"DEFAULT {sqliteIsoNow}", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"DEFAULT\s+current_timestamp\b", $"DEFAULT {sqliteIsoNow}", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"(?:""public""|\bpublic)\.", "", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"\s+USING\s+(?:gin|btree|hash|gist)\b", "", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"::\s*(?:[a-z_][a-z0-9_$]*\.)*[a-z_][a-z0-9_$]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\])*", "", RegexOptions.IgnoreCase);
      return s;
    });
  }

  Dictionary<string, (string Type, int? Scale)> LoadTableColumnMeta(string sql)
  {
    var meta = new Dictionary<string, (string, int?)>(StringComparer.OrdinalIgnoreCase);
    var m = TableRefPattern.Match(DuckDbSqlDialect.MaskSql(sql));
    if (!m.Success) return meta;
    var full = TableRefPattern.Match(sql, m.Index);
    if (!full.Success) return meta;
    var schema = full.Groups[1].Success ? full.Groups[1].Value : "public";
    var table = full.Groups[2].Value;
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT \"column_name\", \"data_type\", \"numeric_scale\" FROM \"_pglite_meta_columns\" WHERE \"schema\" = @p1 AND \"table_name\" = @p2";
    cmd.Parameters.AddWithValue("@p1", schema);
    cmd.Parameters.AddWithValue("@p2", table);
    using var reader = cmd.ExecuteReader();
    while (reader.Read())
    {
      meta[reader.GetString(0)] = (reader.GetString(1), reader.IsDBNull(2) ? null : reader.GetInt32(2));
    }
    return meta;
  }

  SqlResult ExecuteQueryOnSqlite(string trimmed, string masked, object?[] values)
  {
    var colMeta = LoadTableColumnMeta(trimmed);

    // Check UUID column lookup with malformed UUID string -> Postgres 22P02
    if (values.Length > 0 && colMeta.TryGetValue("id", out var idMeta) && idMeta.Type.StartsWith("uuid", StringComparison.OrdinalIgnoreCase))
    {
      var whereId = Regex.Match(masked, @"""?id""?\s*=\s*\$(\d+)", RegexOptions.IgnoreCase);
      if (whereId.Success)
      {
        int idx = int.Parse(whereId.Groups[1].Value, CultureInfo.InvariantCulture) - 1;
        if (idx >= 0 && idx < values.Length && values[idx] is { } idVal)
        {
          var idStr = idVal.ToString() ?? "";
          if (!UuidRe.IsMatch(idStr))
            throw new PgliteException("22P02", $"invalid input syntax for type uuid: \"{idStr}\"");
        }
      }
    }

    // Detect explicit casts & COUNT(*) aliases before stripping :: casts
    Dictionary<string, int> exprOids = new(StringComparer.OrdinalIgnoreCase);
    foreach (Match cm in SelectCastAlias.Matches(trimmed))
    {
      var castType = cm.Groups[1].Value.ToLowerInvariant();
      var alias = cm.Groups[2].Value;
      if (castType is "int8" or "bigint") exprOids[alias] = OidInt8;
      else if (castType is "int" or "int4" or "integer") exprOids[alias] = OidInt4;
      else if (castType is "text" or "varchar") exprOids[alias] = OidText;
      else if (castType is "numeric" or "decimal") exprOids[alias] = OidNumeric;
    }
    foreach (Match cm in CountExpr.Matches(trimmed))
    {
      var alias = cm.Groups[1].Success ? cm.Groups[1].Value : "count";
      if (!exprOids.ContainsKey(alias))
      {
        if (CountCastInt.IsMatch(trimmed)) exprOids[alias] = OidInt4;
        else if (CountCastText.IsMatch(trimmed)) exprOids[alias] = OidText;
        else exprOids[alias] = OidInt8;
      }
    }

    // Rewrite Postgres-only query syntax (`= ANY($N)`, `!= ALL($N)`, `ILIKE`, `::casts`)
    List<object?> expandedValues = [.. values];
    string rewritten = trimmed;

    string ExpandArrayOp(Match m, bool isAny)
    {
      var col = m.Groups[1].Value;
      int idx = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) - 1;
      if (idx < 0 || idx >= values.Length) return m.Value;
      var items = ExtractArrayItems(values[idx]);
      if (items.Length == 0) return isAny ? "1 = 0" : "1 = 1";
      List<string> ph = [];
      foreach (var item in items)
      {
        expandedValues.Add(item);
        ph.Add("$" + expandedValues.Count);
      }
      return $"{col} {(isAny ? "IN" : "NOT IN")} ({string.Join(", ", ph)})";
    }

    // Rewrite double-quoted-identifier-bearing Postgres constructs outside single-quoted string literals
    // (SqlMigrations.RewriteSqlCode skips double-quoted identifiers as opaque tokens).
    rewritten = RewriteOutsideSingleQuotes(rewritten, seg =>
    {
      var s = Regex.Replace(seg, @"""public""\.", "", RegexOptions.IgnoreCase);
      s = AnyArrayPattern.Replace(s, m => ExpandArrayOp(m, isAny: true));
      s = AllArrayPattern.Replace(s, m => ExpandArrayOp(m, isAny: false));
      s = IlikePattern.Replace(s, m => $"LOWER({m.Groups[1].Value}) LIKE LOWER({m.Groups[2].Value})");
      return s;
    });
    rewritten = SqlMigrations.RewriteSqlCode(rewritten, code =>
    {
      var s = Regex.Replace(code, @"\bpublic\.", "", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"\s+USING\s+(?:gin|btree|hash|gist)\b", "", RegexOptions.IgnoreCase);
      s = Regex.Replace(s, @"::\s*(?:[a-z_][a-z0-9_$]*\.)*[a-z_][a-z0-9_$]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\])*", "", RegexOptions.IgnoreCase);
      return s;
    });

    // Convert $N placeholders to @pN directly (handling unused slots from expanded ANY/ALL cleanly!)
    var paramList = new List<object?>();
    var finalSql = SqlMigrations.RewriteSqlCode(rewritten, code =>
      Regex.Replace(code, @"(?<![A-Za-z0-9_$\u0080-\uFFFF])\$(\d+)", m =>
      {
        int n = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
        if (n < 1 || n > expandedValues.Count)
          throw new ArgumentException($"Unbound placeholder ${n}");
        paramList.Add(expandedValues[n - 1]);
        return "@p" + paramList.Count;
      }));

    try
    {
      using var cmd = db.CreateCommand();
      cmd.CommandText = finalSql;
      for (int i = 0; i < paramList.Count; i++)
      {
        var coerced = SqlMigrations.CoerceSqliteParam(paramList[i]);
        cmd.Parameters.AddWithValue("@p" + (i + 1), coerced ?? DBNull.Value);
      }
      using var reader = cmd.ExecuteReader();
      var rows = new JsonArray();
      var fields = new JsonArray();
      for (int i = 0; i < reader.FieldCount; i++)
      {
        var name = reader.GetName(i);
        var oid = ResolveFieldOid(name, reader.GetDataTypeName(i), exprOids, colMeta);
        fields.Add(new JsonObject { ["name"] = name, ["dataTypeID"] = oid });
      }
      while (reader.Read())
      {
        var row = new JsonObject();
        for (int i = 0; i < reader.FieldCount; i++)
        {
          var name = reader.GetName(i);
          row[name] = ReadPostgresTypedValue(reader, i, name, exprOids, colMeta);
        }
        rows.Add(row);
      }
      bool isDdl = Regex.IsMatch(masked, @"^(?:CREATE|DROP|ALTER|BEGIN|COMMIT|ROLLBACK|SET|TRUNCATE)\b", RegexOptions.IgnoreCase);
      long? rowCount = reader.FieldCount > 0 ? rows.Count : (isDdl ? null : Math.Max(reader.RecordsAffected, 0));
      return new SqlResult(rows, rowCount, fields);
    }
    catch (SqliteException sq)
    {
      throw MapSqliteError(sq);
    }
  }

  static string RewriteOutsideSingleQuotes(string sql, Func<string, string> rewrite)
  {
    var sb = new StringBuilder(sql.Length);
    int segStart = 0;
    for (int i = 0; i < sql.Length;)
    {
      if (sql[i] == '\'')
      {
        if (i > segStart) sb.Append(rewrite(sql[segStart..i]));
        int litStart = i++;
        while (i < sql.Length)
        {
          if (sql[i] == '\'')
          {
            i++;
            if (i < sql.Length && sql[i] == '\'') { i++; continue; }
            break;
          }
          i++;
        }
        sb.Append(sql, litStart, i - litStart);
        segStart = i;
      }
      else
      {
        i++;
      }
    }
    if (segStart < sql.Length) sb.Append(rewrite(sql[segStart..]));
    return sb.ToString();
  }

  static object?[] ExtractArrayItems(object? raw)
  {
    if (raw == null) return [];
    if (raw is JsonElement e && e.ValueKind == JsonValueKind.Array)
      return e.EnumerateArray().Select(item => (object?)item).ToArray();
    if (raw is JsonArray arr)
      return arr.Select(item => (object?)item).ToArray();
    if (raw is IEnumerable seq and not string and not byte[])
      return seq.Cast<object?>().ToArray();
    return [raw];
  }

  static int ResolveFieldOid(string name, string sqliteType, Dictionary<string, int> exprOids, Dictionary<string, (string Type, int? Scale)> colMeta)
  {
    if (exprOids.TryGetValue(name, out var oid)) return oid;
    if (colMeta.TryGetValue(name, out var meta))
    {
      if (meta.Type.StartsWith("numeric", StringComparison.OrdinalIgnoreCase)) return OidNumeric;
      if (meta.Type is "bigint" or "int8") return OidInt8;
      if (meta.Type is "int" or "int4" or "integer" or "serial") return OidInt4;
    }
    return sqliteType.ToUpperInvariant() switch
    {
      "INTEGER" or "INT" => OidInt4,
      _ => OidText
    };
  }

  JsonNode? ReadPostgresTypedValue(
    SqliteDataReader reader,
    int ordinal,
    string name,
    Dictionary<string, int> exprOids,
    Dictionary<string, (string Type, int? Scale)> colMeta)
  {
    if (reader.IsDBNull(ordinal)) return null;
    var value = reader.GetValue(ordinal);
    var declType = colMeta.TryGetValue(name, out var meta) ? meta.Type : reader.GetDataTypeName(ordinal).ToLowerInvariant();
    int? scale = colMeta.TryGetValue(name, out var meta2) ? meta2.Scale : null;

    if (exprOids.TryGetValue(name, out var oid))
    {
      if (oid == OidInt8)
      {
        var str = Convert.ToString(value, CultureInfo.InvariantCulture)!;
        if (parsers.TryGetValue(OidInt8, out var customInt8)) return customInt8(str);
        return long.TryParse(str, NumberStyles.Integer, CultureInfo.InvariantCulture, out var num) &&
               num >= -9_007_199_254_740_991L && num <= 9_007_199_254_740_991L
          ? JsonValue.Create(num)
          : JsonValue.Create(str);
      }
      if (oid == OidInt4) return JsonValue.Create(Convert.ToInt64(value, CultureInfo.InvariantCulture));
      if (oid == OidText) return JsonValue.Create(Convert.ToString(value, CultureInfo.InvariantCulture));
      if (oid == OidNumeric)
      {
        var str = FormatNumeric(value, scale);
        return parsers.TryGetValue(OidNumeric, out var customNum) ? customNum(str) : JsonValue.Create(str);
      }
    }

    if (declType.StartsWith("numeric", StringComparison.OrdinalIgnoreCase) || declType.StartsWith("decimal", StringComparison.OrdinalIgnoreCase))
    {
      var str = FormatNumeric(value, scale);
      return parsers.TryGetValue(OidNumeric, out var customNum) ? customNum(str) : JsonValue.Create(str);
    }
    if (declType is "bigint" or "int8")
    {
      var str = Convert.ToString(value, CultureInfo.InvariantCulture)!;
      if (parsers.TryGetValue(OidInt8, out var customInt8)) return customInt8(str);
      return long.TryParse(str, NumberStyles.Integer, CultureInfo.InvariantCulture, out var num) &&
             num >= -9_007_199_254_740_991L && num <= 9_007_199_254_740_991L
        ? JsonValue.Create(num)
        : JsonValue.Create(str);
    }
    if (declType is "boolean" or "bool")
      return JsonValue.Create(Convert.ToInt64(value, CultureInfo.InvariantCulture) != 0);
    if (declType is "json" or "jsonb" && value is string jsonText)
    {
      try { return JsonNode.Parse(jsonText); }
      catch (JsonException) { return JsonValue.Create(jsonText); }
    }
    if (value is byte[] blob)
      return JsonValue.Create(Convert.ToBase64String(blob));
    return JsonSerializer.SerializeToNode(value);
  }

  static string FormatNumeric(object value, int? scale)
  {
    if (scale.HasValue && decimal.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), NumberStyles.Any, CultureInfo.InvariantCulture, out var dec))
      return dec.ToString("F" + scale.Value, CultureInfo.InvariantCulture);
    return Convert.ToString(value, CultureInfo.InvariantCulture) ?? "0";
  }

  public Task<byte[]> DumpDataDirGzipAsync()
  {
    ObjectDisposedException.ThrowIf(closed, this);
    if (backingDir == null)
      throw new InvalidOperationException("Cannot dump an unbacked memory PGlite instance.");
    try { ExecRaw("PRAGMA wal_checkpoint(TRUNCATE)"); }
    catch (Exception) { }

    using var gzOut = new MemoryStream();
    using (var gz = new GZipStream(gzOut, CompressionLevel.Optimal, leaveOpen: true))
    using (var tar = new TarWriter(gz, TarEntryFormat.Pax, leaveOpen: true))
    {
      var files = Directory.GetFiles(backingDir, "*", SearchOption.AllDirectories)
        .Order(StringComparer.Ordinal)
        .ToArray();
      foreach (var full in files)
      {
        var rel = Path.GetRelativePath(backingDir, full).Replace('\\', '/');
        var data = File.ReadAllBytes(full);
        var entry = new PaxTarEntry(TarEntryType.RegularFile, rel)
        {
          DataStream = new MemoryStream(data, writable: false)
        };
        tar.WriteEntry(entry);
      }
    }
    return Task.FromResult(gzOut.ToArray());
  }

  public Task CloseAsync()
  {
    if (closed) return Task.CompletedTask;
    closed = true;
    try { db.Close(); }
    finally
    {
      SqliteConnection.ClearPool(db);
      db.Dispose();
      if (ownsTempDir && backingDir != null && Directory.Exists(backingDir))
      {
        try { Directory.Delete(backingDir, recursive: true); }
        catch (Exception) { }
      }
    }
    return Task.CompletedTask;
  }

  public async ValueTask DisposeAsync() => await CloseAsync();
}

public static class PgliteInstanceRegistry
{
  public const string MemoryDataDir = "memory://";
  public const string DefaultNodeDataDir = "./data/pglite";

  static readonly Regex SchemePattern = new(@"^[a-z][a-z0-9+.-]*://", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Lock Gate = new();
  static readonly Dictionary<string, Task<PgliteInstance>> Shared = new(StringComparer.Ordinal);
  static readonly Dictionary<string, Task> Closing = new(StringComparer.Ordinal);

  public static string ChooseDataDir(PgliteConfig? config = null, Func<string, string?>? env = null, bool hasNodeRuntime = true)
  {
    if (!string.IsNullOrEmpty(config?.DataDir)) return config.DataDir;
    var fromEnv = (env ?? Environment.GetEnvironmentVariable)("PGLITE_DATA_DIR");
    if (!string.IsNullOrEmpty(fromEnv)) return fromEnv;
    return hasNodeRuntime ? DefaultNodeDataDir : MemoryDataDir;
  }

  public static bool IsFilesystemPath(string dataDir) => !SchemePattern.IsMatch(dataDir);

  static async Task<PgliteInstance> OpenInstanceAsync(string dataDir, string? key, PgliteConfig? config)
  {
    var engine = config?.EngineFactory != null
      ? await config.EngineFactory(dataDir, config)
      : await EmbeddedPgliteEngine.OpenAsync(dataDir, config);
    return new PgliteInstance(engine, new EmbeddedConnectionLock("PGlite"), dataDir, key);
  }

  public static async Task<PgliteInstance> AcquireInstanceAsync(
    PgliteConfig? config = null,
    Func<string, string?>? env = null,
    bool hasNodeRuntime = true)
  {
    var dataDir = ChooseDataDir(config, env, hasNodeRuntime);
    if (dataDir == MemoryDataDir) return await OpenInstanceAsync(dataDir, null, config);

    if (IsFilesystemPath(dataDir))
    {
      if (!hasNodeRuntime)
      {
        throw new InvalidOperationException(
          $"PGlite: dataDir \"{dataDir}\" is a filesystem path, which needs a Node runtime. " +
          "In a browser use \"idb://<name>\" (IndexedDB) or \"memory://\".");
      }
      dataDir = Path.GetFullPath(dataDir);
      var parent = Path.GetDirectoryName(dataDir);
      if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent)) Directory.CreateDirectory(parent);
    }

    var key = dataDir;
    while (true)
    {
      Task? waitClose = null;
      Task<PgliteInstance>? existing = null;
      Task<PgliteInstance>? started = null;
      lock (Gate)
      {
        if (Shared.TryGetValue(key, out existing))
        {
          // Will await and increment refcount below.
        }
        else if (Closing.TryGetValue(key, out waitClose))
        {
          // Wait for in-flight close to finish before opening.
        }
        else
        {
          started = OpenInstanceAsync(dataDir, key, config);
          Shared[key] = started;
        }
      }
      if (started != null) return await TrackOpeningAsync(key, started);
      if (waitClose != null)
      {
        await waitClose;
        continue;
      }
      var inst = await existing!;
      lock (Gate)
      {
        if (!inst.Engine.IsClosed && Shared.ContainsKey(key))
        {
          inst.Refs++;
          return inst;
        }
      }
    }
  }

  static async Task<PgliteInstance> TrackOpeningAsync(string key, Task<PgliteInstance> opening)
  {
    try { return await opening; }
    catch
    {
      lock (Gate) Shared.Remove(key);
      throw;
    }
  }

  public static async Task ReleaseInstanceAsync(PgliteInstance instance)
  {
    bool shouldClose = false;
    string? closingKey = null;
    TaskCompletionSource? closeDone = null;
    lock (Gate)
    {
      instance.Refs--;
      if (instance.Refs > 0) return;
      if (instance.Engine.IsClosed)
      {
        if (instance.Key != null) Shared.Remove(instance.Key);
        return;
      }
      if (instance.Key == null)
      {
        shouldClose = true;
      }
      else
      {
        closingKey = instance.Key;
        Shared.Remove(closingKey);
        closeDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Closing[closingKey] = closeDone.Task;
      }
    }
    if (shouldClose)
    {
      await instance.Engine.CloseAsync();
    }
    else if (closingKey != null && closeDone != null)
    {
      try { await instance.Engine.CloseAsync(); }
      finally
      {
        lock (Gate) Closing.Remove(closingKey);
        closeDone.TrySetResult();
      }
    }
  }
}

public sealed class PglitePool : ISqlPool, IAsyncDisposable
{
  const int DefaultAcquireTimeoutMs = 10_000;
  static readonly Regex SqlStatePattern = new(@"^[A-Z0-9]{5}$", RegexOptions.CultureInvariant);
  static readonly ConditionalWeakTable<ISqlTransaction, PgliteInstance> TransactionInstances = new();

  readonly PgliteConfig? config;
  readonly int timeoutMs;
  readonly DatabaseApi? api;
  readonly Func<string, string?>? env;
  readonly AnalyticsApi? analytics;
  readonly ILogSink? logger;
  readonly Lock gate = new();

  Task<PgliteInstance>? opening;
  PgliteInstance? opened;
  bool ended;
  Task? closing;

  public PglitePool(
    PgliteConfig? config = null,
    DatabaseApi? api = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    this.config = config;
    timeoutMs = config?.AcquireTimeoutMillis ?? DefaultAcquireTimeoutMs;
    this.api = api;
    this.env = env;
    this.analytics = analytics;
    this.logger = logger;
  }

  public string? DataDir => opened?.DataDir;

  void ReportFailure(string operation, Exception error)
  {
    if (analytics == null) return;
    var code = error is PgliteException pe ? pe.Code : error.Data["code"] as string;
    var name = !string.IsNullOrEmpty(code) && SqlStatePattern.IsMatch(code) ? code : "DatabaseError";
    _ = analytics.TrackBondFailure("database-pglite", operation, new { name });
  }

  Task<PgliteInstance> GetInstanceAsync()
  {
    lock (gate)
    {
      if (ended) return Task.FromException<PgliteInstance>(new InvalidOperationException("PGlite: this pool has been ended"));
      opening ??= OpenCoreAsync();
      return opening;
    }
  }

  async Task<PgliteInstance> OpenCoreAsync()
  {
    try
    {
      var inst = await PgliteInstanceRegistry.AcquireInstanceAsync(config, env);
      opened = inst;
      return inst;
    }
    catch (Exception error)
    {
      ReportFailure("connect", error);
      lock (gate) opening = null;
      throw;
    }
  }

  void EnsureIndependentCheckout(PgliteInstance inst)
  {
    if (api?.GetActiveTransaction() is { } active &&
        TransactionInstances.TryGetValue(active, out var activeInst) &&
        ReferenceEquals(activeInst, inst))
    {
      throw new InvalidOperationException(
        "PGlite: use pool.query() inside withTransaction(); nested checkouts would leave the transaction");
    }
  }

  async Task<(PgliteInstance Inst, Action Release)> HoldAsync(string purpose)
  {
    var inst = await GetInstanceAsync();
    EnsureIndependentCheckout(inst);
    Action release;
    try { release = await inst.Lock.Acquire(purpose, timeoutMs); }
    catch (Exception error) { ReportFailure("acquire", error); throw; }
    if (inst.NeedsRollback)
    {
      try
      {
        await inst.Engine.ExecAsync("ROLLBACK");
        inst.NeedsRollback = false;
      }
      catch (Exception error)
      {
        release();
        ReportFailure("rollback", error);
        throw;
      }
    }
    return (inst, release);
  }

  async Task<SqlResult> RunOnInstanceAsync(PgliteInstance inst, string text, object?[] values)
  {
    try
    {
      if (values.Length > 0) return await inst.Engine.QueryAsync(text, values);
      var results = await inst.Engine.ExecAsync(text);
      return results.Length > 0 ? results[^1] : new SqlResult([], null, []);
    }
    catch (Exception error)
    {
      ReportFailure("query", error);
      throw;
    }
  }

  async Task<T> StandaloneAsync<T>(string purpose, Func<PgliteInstance, Task<T>> operation)
  {
    var (inst, release) = await HoldAsync(purpose);
    try
    {
      var result = await operation(inst);
      if (inst.Engine.IsInTransaction())
        throw new InvalidOperationException("Use pool.connect() or withTransaction() for a PGlite transaction");
      return result;
    }
    finally
    {
      inst.NeedsRollback = inst.Engine.IsInTransaction();
      release();
    }
  }

  async Task<ISqlTransaction?> ResolveActiveTransactionAsync()
  {
    var active = api?.GetActiveTransaction();
    if (active == null) return null;
    bool allow;
    lock (gate) allow = !ended || closing != null;
    if (!allow) return null;
    var inst = opened ?? await GetInstanceAsync();
    return TransactionInstances.TryGetValue(active, out var txInst) && ReferenceEquals(txInst, inst) ? active : null;
  }

  public async Task<SqlResult> Query(string text, params object?[] values)
  {
    if (await ResolveActiveTransactionAsync() is { } active) return await active.Query(text, values);
    return await StandaloneAsync("query", inst => RunOnInstanceAsync(inst, text, values));
  }

  public async Task Exec(string sql)
  {
    if (await ResolveActiveTransactionAsync() is { } active)
    {
      await active.Query(sql);
      return;
    }
    await StandaloneAsync("exec", async inst =>
    {
      try { await inst.Engine.ExecAsync(sql); return 0; }
      catch (Exception error) { ReportFailure("exec", error); throw; }
    });
  }

  public async Task<ISqlConnection> Connect()
  {
    var (inst, release) = await HoldAsync("connect()");
    return new PgliteConnectionHandle(this, inst, release);
  }

  public async Task<ISqlTransaction> Transaction()
  {
    var (inst, release) = await HoldAsync("transaction()");
    try { await inst.Engine.ExecAsync("BEGIN"); }
    catch (Exception error)
    {
      inst.NeedsRollback = true;
      release();
      ReportFailure("begin", error);
      throw;
    }
    var tx = new PgliteTransactionHandle(this, inst, release);
    TransactionInstances.AddOrUpdate(tx, inst);
    return tx;
  }

  public async Task End()
  {
    if (opened != null) EnsureIndependentCheckout(opened);
    Task? currentClose;
    Task<PgliteInstance>? currentOpen;
    lock (gate)
    {
      if (ended) { currentClose = closing; currentOpen = null; }
      else
      {
        ended = true;
        if (opening == null) return;
        currentOpen = opening;
        closing = CloseCoreAsync(currentOpen);
        currentClose = closing;
      }
    }
    if (currentClose != null) await currentClose;
  }

  async Task CloseCoreAsync(Task<PgliteInstance> openTask)
  {
    try
    {
      PgliteInstance inst;
      try { inst = await openTask; }
      catch { return; }
      Action release;
      try
      {
        EnsureIndependentCheckout(inst);
        release = await inst.Lock.Acquire("end()", timeoutMs);
      }
      catch (Exception error)
      {
        lock (gate) ended = false;
        ReportFailure("acquire", error);
        throw;
      }
      try
      {
        await PgliteInstanceRegistry.ReleaseInstanceAsync(inst);
      }
      catch (Exception error)
      {
        ReportFailure("end", error);
        throw;
      }
      finally
      {
        release();
      }
    }
    finally
    {
      lock (gate) closing = null;
    }
  }

  public async ValueTask DisposeAsync()
  {
    if (opened != null && api?.GetActiveTransaction() is { } active &&
        TransactionInstances.TryGetValue(active, out var activeInst) && ReferenceEquals(activeInst, opened))
      return;
    await End();
  }

  public SqlPoolStats Stats() =>
    new(1, opened?.Lock.IsLocked == true ? 0 : 1, opened?.Lock.Waiting ?? 0);

  sealed class PgliteConnectionHandle(PglitePool pool, PgliteInstance inst, Action release) : ISqlConnection
  {
    int released;
    int pending;

    public async Task<SqlResult> Query(string text, params object?[] values)
    {
      if (Volatile.Read(ref released) != 0)
        throw new InvalidOperationException("PGlite: query on a released connection");
      Interlocked.Increment(ref pending);
      try { return await pool.RunOnInstanceAsync(inst, text, values); }
      finally { Interlocked.Decrement(ref pending); }
    }

    public ValueTask DisposeAsync()
    {
      if (Interlocked.Exchange(ref released, 1) != 0) return ValueTask.CompletedTask;
      inst.NeedsRollback = Volatile.Read(ref pending) > 0 || inst.Engine.IsInTransaction();
      release();
      return ValueTask.CompletedTask;
    }
  }

  sealed class PgliteTransactionHandle(PglitePool pool, PgliteInstance inst, Action release) : ISqlTransaction
  {
    readonly Lock finishGate = new();
    string? outcome;
    Task completion = Task.CompletedTask;

    async Task SendAsync(string command)
    {
      try { await inst.Engine.ExecAsync(command); }
      catch (Exception error)
      {
        inst.NeedsRollback = true;
        pool.ReportFailure(command.ToLowerInvariant(), error);
        throw;
      }
      finally
      {
        release();
      }
    }

    Task Finish(string command)
    {
      lock (finishGate)
      {
        if (outcome == command) return completion;
        if (outcome != null && command == "COMMIT")
          return Task.FromException(new InvalidOperationException("PGlite: transaction was rolled back"));
        if (outcome != null) return Swallow(completion);
        outcome = command;
        completion = SendAsync(command);
        return completion;
      }
    }

    static async Task Swallow(Task task)
    {
      try { await task; }
      catch (Exception) { }
    }

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      lock (finishGate)
      {
        if (outcome != null)
          throw new InvalidOperationException("PGlite: query on a finished transaction");
      }
      return pool.RunOnInstanceAsync(inst, text, values);
    }

    public Task Commit() => Finish("COMMIT");
    public Task Rollback() => Finish("ROLLBACK");

    public async ValueTask DisposeAsync()
    {
      Task? task = null;
      lock (finishGate)
      {
        if (outcome != null) return;
        outcome = "ROLLBACK";
        completion = SendAsync("ROLLBACK");
        task = completion;
      }
      try { await task; }
      catch (Exception error)
      {
        pool.logger?.Write(Severity.Error, "PGlite: rollback on transaction release() failed", new { error = error.Message });
      }
    }
  }
}

public sealed partial class PgliteStore(ISqlPool pool, DatabaseApi? api = null) : IDataStore
{
  [GeneratedRegex(@"\A[a-zA-Z_][a-zA-Z0-9_-]*\z", RegexOptions.CultureInvariant)]
  private static partial Regex SafeIdentifierPattern();

  [GeneratedRegex(@"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
  private static partial Regex UuidPattern();

  readonly ConcurrentDictionary<string, bool> hasIdCache = new(StringComparer.Ordinal);
  readonly ConcurrentDictionary<string, HashSet<string>> jsonColsCache = new(StringComparer.Ordinal);

  static string Quote(string name)
  {
    if (!SafeIdentifierPattern().IsMatch(name)) throw new ArgumentException($"Invalid SQL identifier: {name}");
    return $"\"{name}\"";
  }

  static bool IsInvalidUuidInputError(Exception error, object id)
  {
    var code = error is PgliteException pe ? pe.Code : error.Data["code"] as string;
    return code == "22P02" &&
           error.Message.Contains("invalid input syntax for type uuid", StringComparison.OrdinalIgnoreCase) &&
           !UuidPattern().IsMatch(id.ToString() ?? "");
  }

  static JsonElement GetProp(JsonElement parent, string key) =>
    parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var v) ? v : default;

  static object? ElementValue(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.Null or JsonValueKind.Undefined => null,
    JsonValueKind.True or JsonValueKind.False => value.GetBoolean(),
    JsonValueKind.String => value.GetString(),
    JsonValueKind.Number when value.TryGetInt64(out var n) => n,
    JsonValueKind.Number => value.GetDouble(),
    _ => value
  };

  static (string Clause, List<object?> Values) BuildWhere(JsonElement conditions, int startIndex = 1)
  {
    List<object?> values = [];
    if (conditions.ValueKind == JsonValueKind.Undefined || conditions.GetArrayLength() == 0)
      return ("", values);
    List<string> parts = [];
    int idx = startIndex;
    foreach (var cond in conditions.EnumerateArray())
    {
      var fieldName = cond.GetProperty("field").GetString()!;
      var field = Quote(fieldName);
      var op = cond.GetProperty("operator").GetString();
      var value = GetProp(cond, "value");
      switch (op)
      {
        case "=" or "!=" or ">" or "<" or ">=" or "<=":
          if (value.ValueKind == JsonValueKind.Array)
            throw new ArgumentException($"'{op}' operator takes one value, not a list (field \"{fieldName}\"); use 'in' for a list");
          parts.Add($"{field} {op} ${idx++}");
          values.Add(ElementValue(value));
          break;
        case "in":
          if (value.ValueKind != JsonValueKind.Array)
            throw new ArgumentException($"'{op}' operator requires an array value (field \"{fieldName}\")");
          parts.Add($"{field} = ANY(${idx++})");
          values.Add(value);
          break;
        case "not_in":
          if (value.ValueKind != JsonValueKind.Array)
            throw new ArgumentException($"'{op}' operator requires an array value (field \"{fieldName}\")");
          parts.Add($"{field} != ALL(${idx++})");
          values.Add(value);
          break;
        case "like":
          parts.Add($"{field} ILIKE ${idx++} ESCAPE '\\'");
          values.Add(ElementValue(value));
          break;
        case "ilike":
          {
            var raw = value.ValueKind == JsonValueKind.String ? value.GetString()! : value.ToString();
            var escaped = raw.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
            parts.Add($"{field} ILIKE ${idx++} ESCAPE '\\'");
            values.Add($"%{escaped}%");
            break;
          }
        case "is_null":
          parts.Add($"{field} IS NULL");
          break;
        case "is_not_null":
          parts.Add($"{field} IS NOT NULL");
          break;
        default:
          throw new ArgumentException($"Invalid SQL operator: {op}. The operators are lowercase: =, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null.");
      }
    }
    return ("WHERE " + string.Join(" AND ", parts), values);
  }

  async Task<bool> TableHasIdColumn(string table)
  {
    bool cacheable = api?.GetActiveTransaction() == null;
    if (cacheable && hasIdCache.TryGetValue(table, out var cached)) return cached;
    var res = await pool.Query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = 'id' LIMIT 1",
      table);
    bool has = res.Rows.Count > 0;
    if (cacheable) hasIdCache[table] = has;
    return has;
  }

  async Task<HashSet<string>> TableJsonColumns(string table)
  {
    bool cacheable = api?.GetActiveTransaction() == null;
    if (cacheable && jsonColsCache.TryGetValue(table, out var cached)) return cached;
    var res = await pool.Query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND data_type IN ('json', 'jsonb')",
      table);
    HashSet<string> cols = new(StringComparer.Ordinal);
    foreach (var node in res.Rows)
    {
      if (node is JsonObject row && row["column_name"] is { } n) cols.Add(n.ToString());
    }
    if (cacheable) jsonColsCache[table] = cols;
    return cols;
  }

  async Task<JsonObject> SerializeJsonValues(string table, JsonObject data)
  {
    if (!data.Any(p => p.Value is JsonObject or JsonArray)) return data;
    var jsonCols = await TableJsonColumns(table);
    if (jsonCols.Count == 0) return data;
    var clone = data.DeepClone().AsObject();
    foreach (var key in clone.Select(p => p.Key).ToArray())
    {
      if (jsonCols.Contains(key) && clone[key] is JsonObject or JsonArray)
        clone[key] = clone[key]!.ToJsonString(SqlMigrations.CompactJson);
    }
    return clone;
  }

  static object? NodeToParam(JsonNode? node) => node switch
  {
    null => null,
    JsonValue v => ElementValue(JsonSerializer.SerializeToElement(v)),
    _ => node.ToJsonString(SqlMigrations.CompactJson)
  };

  static JsonObject? First(SqlResult result) => result.Rows.FirstOrDefault()?.AsObject();

  static int SafeLimit(JsonElement value)
  {
    if (value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null) return 10_000;
    if (!double.TryParse(value.ToString(), CultureInfo.InvariantCulture, out var num) || !double.IsFinite(num)) return 10_000;
    return (int)Math.Clamp(Math.Floor(num), 0, 10_000);
  }

  static int SafeOffset(JsonElement value)
  {
    if (value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null) return 0;
    if (!double.TryParse(value.ToString(), CultureInfo.InvariantCulture, out var num) || !double.IsFinite(num)) return 0;
    return (int)Math.Max(0, Math.Floor(num));
  }

  public async Task<JsonObject?> FindById(string table, object id)
  {
    var t = Quote(table);
    try { return First(await pool.Query($"SELECT * FROM {t} WHERE \"id\" = $1 LIMIT 1", id)); }
    catch (Exception e) when (IsInvalidUuidInputError(e, id)) { return null; }
  }

  public async Task<JsonObject?> FindOne(string table, JsonElement where)
  {
    var t = Quote(table);
    QueryGuards.AssertWhereConditions(where, "findOne");
    var (clause, values) = BuildWhere(where);
    return First(await pool.Query($"SELECT * FROM {t} {clause} LIMIT 1", values.ToArray()));
  }

  public async Task<JsonArray> FindMany(string table, JsonElement options = default)
  {
    var t = Quote(table);
    QueryGuards.AssertFindManyOptions(options);
    var (clause, values) = BuildWhere(GetProp(options, "where"));
    var selectProp = GetProp(options, "select");
    var select = selectProp.ValueKind == JsonValueKind.Array
      ? string.Join(", ", selectProp.EnumerateArray().Select(s => Quote(s.GetString()!)))
      : "*";
    var orderProp = GetProp(options, "orderBy");
    var orderBy = "";
    if (orderProp.ValueKind == JsonValueKind.Array && orderProp.GetArrayLength() > 0)
    {
      orderBy = "ORDER BY " + string.Join(
        ", ",
        orderProp.EnumerateArray().Select(o =>
        {
          var f = Quote(o.GetProperty("field").GetString()!);
          var dir = GetProp(o, "direction").ToString().Equals("desc", StringComparison.OrdinalIgnoreCase) ? "DESC" : "ASC";
          return $"{f} {dir}";
        }));
    }
    var limit = $"LIMIT {SafeLimit(GetProp(options, "limit"))}";
    var offsetVal = SafeOffset(GetProp(options, "offset"));
    var offset = offsetVal > 0 ? $"OFFSET {offsetVal}" : "";
    var sql = $"SELECT {select} FROM {t} {clause} {orderBy} {limit} {offset}".Trim();
    return (await pool.Query(sql, values.ToArray())).Rows;
  }

  public async Task<long> Count(string table, JsonElement where = default)
  {
    var t = Quote(table);
    QueryGuards.AssertOptionalWhereConditions(where);
    var (clause, values) = BuildWhere(where);
    var res = await pool.Query($"SELECT COUNT(*) AS \"count\" FROM {t} {clause}", values.ToArray());
    var first = First(res);
    return first?["count"] != null ? long.Parse(first["count"]!.ToString(), CultureInfo.InvariantCulture) : 0;
  }

  public async Task<MutationResult> Create(string table, JsonObject data)
  {
    var t = Quote(table);
    var payload = data;
    if (payload["id"] is null && await TableHasIdColumn(table))
    {
      payload = payload.DeepClone().AsObject();
      payload.Remove("id");
      payload.Insert(0, "id", Guid.NewGuid().ToString());
    }
    payload = await SerializeJsonValues(table, payload);
    var keys = payload.Select(p => p.Key).ToArray();
    var cols = string.Join(", ", keys.Select(Quote));
    var placeholders = string.Join(", ", keys.Select((_, i) => $"${i + 1}"));
    var values = keys.Select(k => NodeToParam(payload[k])).ToArray();
    var res = await pool.Query($"INSERT INTO {t} ({cols}) VALUES ({placeholders}) RETURNING *", values);
    return new(First(res), res.RowCount ?? 0);
  }

  public async Task<MutationResult> UpdateById(string table, object id, JsonObject data)
  {
    var t = Quote(table);
    if (data.Count == 0)
    {
      try
      {
        var existing = await pool.Query($"SELECT * FROM {t} WHERE \"id\" = $1", id);
        return new(First(existing), existing.RowCount ?? 0);
      }
      catch (Exception e) when (IsInvalidUuidInputError(e, id)) { return new(null, 0); }
    }
    var payload = await SerializeJsonValues(table, data);
    var keys = payload.Select(p => p.Key).ToArray();
    var setClauses = string.Join(", ", keys.Select((k, i) => $"{Quote(k)} = ${i + 1}"));
    var values = keys.Select(k => NodeToParam(payload[k])).Append(id).ToArray();
    try
    {
      var res = await pool.Query($"UPDATE {t} SET {setClauses} WHERE \"id\" = ${keys.Length + 1} RETURNING *", values);
      return new(First(res), res.RowCount ?? 0);
    }
    catch (Exception e) when (IsInvalidUuidInputError(e, id)) { return new(null, 0); }
  }

  public async Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data)
  {
    QueryGuards.AssertWhereConditions(where, "updateMany");
    if (where.GetArrayLength() == 0)
      throw new ArgumentException("updateMany requires at least one WHERE condition to prevent accidental full-table updates");
    var t = Quote(table);
    var payload = await SerializeJsonValues(table, data);
    var keys = payload.Select(p => p.Key).ToArray();
    var setClauses = string.Join(", ", keys.Select((k, i) => $"{Quote(k)} = ${i + 1}"));
    var setValues = keys.Select(k => NodeToParam(payload[k])).ToList();
    var (clause, whereValues) = BuildWhere(where, keys.Length + 1);
    setValues.AddRange(whereValues);
    var res = await pool.Query($"UPDATE {t} SET {setClauses} {clause}", setValues.ToArray());
    return new(null, res.RowCount ?? 0);
  }

  public async Task<MutationResult> DeleteById(string table, object id)
  {
    var t = Quote(table);
    try
    {
      var res = await pool.Query($"DELETE FROM {t} WHERE \"id\" = $1", id);
      return new(null, res.RowCount ?? 0);
    }
    catch (Exception e) when (IsInvalidUuidInputError(e, id)) { return new(null, 0); }
  }

  public async Task<MutationResult> DeleteMany(string table, JsonElement where)
  {
    QueryGuards.AssertWhereConditions(where, "deleteMany");
    if (where.GetArrayLength() == 0)
      throw new ArgumentException("deleteMany requires at least one WHERE condition to prevent accidental full-table deletes");
    var t = Quote(table);
    var (clause, values) = BuildWhere(where);
    var res = await pool.Query($"DELETE FROM {t} {clause}", values.ToArray());
    return new(null, res.RowCount ?? 0);
  }
}

public static class PgliteMigrator
{
  public const string MigrationLedger = "_molecule_migrations";

  static readonly HashSet<string> IdempotentPgCodes = new(StringComparer.Ordinal)
  {
    "42P07", "42701", "42710", "42P06", "42P04", "42723"
  };

  public static bool IsIdempotencyError(Exception err)
  {
    var code = err is PgliteException pe ? pe.Code : err.Data["code"] as string;
    var msg = err.Message;
    if (code == "42P16") return Regex.IsMatch(msg, @"^multiple primary keys for table ", RegexOptions.IgnoreCase);
    if (!string.IsNullOrEmpty(code)) return IdempotentPgCodes.Contains(code);
    return Regex.IsMatch(msg, "already exists", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(msg, @"duplicate (column|key|object) name", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(msg, "multiple primary keys for table", RegexOptions.IgnoreCase);
  }

  public static async Task ApplyMigrations(PglitePool pool, IReadOnlyList<PgliteMigration> migrations, ILogSink? logger = null)
  {
    var sorted = migrations.OrderBy(m => m.Name, StringComparer.Ordinal).ToArray();
    if (sorted.Length == 0) return;

    var had = (await pool.Query("SELECT to_regclass($1) AS t", $"\"{MigrationLedger}\"")).Rows.FirstOrDefault()?["t"];
    var othersNode = (await pool.Query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"))
      .Rows.FirstOrDefault()?["n"];
    long others = othersNode != null ? long.Parse(othersNode.ToString(), CultureInfo.InvariantCulture) : 0;

    await pool.Query(
      $"CREATE TABLE IF NOT EXISTS \"{MigrationLedger}\" (\"file\" TEXT PRIMARY KEY, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now())");
    var ledgerRows = (await pool.Query($"SELECT \"file\" FROM \"{MigrationLedger}\"")).Rows;
    HashSet<string> applied = new(StringComparer.Ordinal);
    foreach (var row in ledgerRows)
    {
      if (row is JsonObject obj && obj["file"] is { } f) applied.Add(f.ToString());
    }
    bool adopting = had is null && others > 0;

    async Task Record(string file) =>
      await pool.Query($"INSERT INTO \"{MigrationLedger}\" (\"file\") VALUES ($1) ON CONFLICT DO NOTHING", file);

    List<(string File, string Message, Exception Error)> failures = [];
    foreach (var migration in sorted)
    {
      if (applied.Contains(migration.Name)) continue;
      try
      {
        await pool.Exec(migration.Sql);
        await Record(migration.Name);
        applied.Add(migration.Name);
      }
      catch (Exception err)
      {
        if (IsIdempotencyError(err))
        {
          if (adopting)
          {
            await Record(migration.Name);
            applied.Add(migration.Name);
            logger?.Write(Severity.Warn, $"⚠ {migration.Name}: {err.Message} (applied before; now recorded)");
          }
          else
          {
            logger?.Write(
              Severity.Warn,
              $"⚠ {migration.Name}: {err.Message} — nothing in this file was applied; an object it " +
              "creates already exists, so remove that statement or move the rest to a new migration file");
          }
        }
        else
        {
          logger?.Write(Severity.Error, $"✗ {migration.Name}: {err.Message}");
          failures.Add((migration.Name, err.Message, err));
        }
      }
    }

    if (failures.Count > 0)
    {
      throw new AggregateException(
        $"Migrations failed — {failures.Count} file(s) had non-idempotency errors; " +
        "the app would boot with a missing/partial schema:\n" +
        string.Join("\n", failures.Select(f => $"  - {f.File}: {f.Message}")),
        failures.Select(f => f.Error));
    }
  }

  public static Func<Task> CreateMigrator(string migrationsDir, PglitePool pool, ILogSink? logger = null)
  {
    return async () =>
    {
      var files = Directory.Exists(migrationsDir)
        ? Directory.GetFiles(migrationsDir, "*.sql").Select(Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal).ToArray()
        : [];
      var migrations = files.Select(name => new PgliteMigration(name, File.ReadAllText(Path.Combine(migrationsDir, name)))).ToArray();
      await ApplyMigrations(pool, migrations, logger);
    };
  }
}
