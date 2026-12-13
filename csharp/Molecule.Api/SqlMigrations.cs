using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.Sqlite;
using Molecule.Core;
using MySqlConnector;
using Npgsql;
using System.Data;
using System.Globalization;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Api;

public sealed record MysqlSyntax(bool BackslashEscapes, bool AnsiQuotes, int Version, bool Maria);

public sealed record UniquePartialIndex(string Detail, string Statement);

public sealed class UnsupportedSqlFeatureError : Exception
{
  public string Feature { get; }
  public string Detail { get; }
  public new string? Source { get; }
  public UnsupportedSqlFeatureError(SqlCompatibilityIssue issue) : base(issue.Message)
  {
    Feature = issue.Feature;
    Detail = issue.Detail;
    Source = issue.Source;
  }
}

public sealed record MysqlFieldMeta(string Name, int? Type = null, long? ColumnLength = null);

public sealed record SqliteColumnMeta(string Name, string? Type);

internal sealed class SqliteOperationQueue
{
  readonly Lock gate = new();
  readonly Queue<Waiter> waiters = new();
  readonly ConditionalWeakTable<ISqlTransaction, object> transactions = new();
  bool locked;
  public int Pools;

  sealed class Waiter
  {
    public readonly TaskCompletionSource<Action> Source = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public bool Cancelled;
  }

  public void TrackTransaction(ISqlTransaction tx) => transactions.AddOrUpdate(tx, new object());
  public bool OwnsTransaction(ISqlTransaction tx) => transactions.TryGetValue(tx, out _);

  public Task<Action> Acquire(int waitLimitMs = 30_000)
  {
    lock (gate)
    {
      if (!locked)
      {
        locked = true;
        return Task.FromResult<Action>(Release);
      }
      var waiter = new Waiter();
      waiters.Enqueue(waiter);
      if (waitLimitMs > 0)
      {
        var cts = new CancellationTokenSource(waitLimitMs);
        var reg = cts.Token.Register(() =>
        {
          lock (gate) waiter.Cancelled = true;
          var seconds = (waitLimitMs / 1000.0).ToString("0.###", CultureInfo.InvariantCulture);
          waiter.Source.TrySetException(new InvalidOperationException(
            $"SQLite: waited {seconds}s behind an open transaction. If this call is part of that transaction, run the work in withTransaction() from @molecule/api-database (the CRUD helpers and query() join it), or use the transaction's own query()."));
        });
        _ = waiter.Source.Task.ContinueWith(
          t => { _ = t.Exception; reg.Dispose(); cts.Dispose(); },
          TaskContinuationOptions.ExecuteSynchronously);
      }
      return waiter.Source.Task;
    }
  }

  void Release()
  {
    Waiter? next = null;
    lock (gate)
    {
      while (waiters.Count > 0)
      {
        var candidate = waiters.Dequeue();
        if (!candidate.Cancelled)
        {
          next = candidate;
          break;
        }
      }
      if (next == null)
      {
        locked = false;
        return;
      }
    }
    if (!next.Source.TrySetResult(Release)) Release();
  }
}

internal sealed class OpenedSqlite(SqliteConnection db, Action release, Action closeDatabase)
{
  public SqliteConnection Db => db;
  public Action Release => release;
  public Action CloseDatabase => closeDatabase;
}

public static class SqlMigrations
{
  public const string MigrationLedger = "_molecule_migrations";
  const int IdxPrefix = 191;
  const string SqliteIsoNow = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

  internal static readonly JsonSerializerOptions CompactJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };

  public static readonly IReadOnlyDictionary<string, SqlCapability> MysqlCapabilities = new Dictionary<string, SqlCapability>
  {
    ["fk-referential-action"] = new(
      "native",
      "The translator hoists an inline REFERENCES into a table-level FOREIGN KEY and keeps ON DELETE/ON UPDATE, which InnoDB enforces (CASCADE, SET NULL, RESTRICT, NO ACTION). InnoDB does not implement SET DEFAULT."),
    ["partial-index"] = new(
      "translated",
      "MySQL has no partial indexes; the bond applies a full index on the same columns. The WHERE clause only narrows which rows the index covers, so query results are unchanged."),
    ["unique-partial-index"] = new(
      "unsupported",
      "MySQL has no partial indexes, and rebuilding this UNIQUE index from its column list would forbid rows PostgreSQL allows (for example a second non-default payment method). The bond refuses this construct before running the migration; select PostgreSQL, PGlite or SQLite, or remove the resource whose schema needs it.")
  };

  public static readonly IReadOnlyDictionary<string, SqlCapability> PostgresqlCapabilities = new Dictionary<string, SqlCapability>
  {
    ["fk-referential-action"] = new(
      "native",
      "PostgreSQL is the dialect this setup library is authored in; the bond applies the statement as written and the engine enforces the action."),
    ["partial-index"] = new(
      "native",
      "PostgreSQL supports partial indexes; the bond applies the statement as written."),
    ["unique-partial-index"] = new(
      "native",
      "PostgreSQL supports UNIQUE partial indexes; the bond applies the statement as written, so only rows matching the predicate are constrained.")
  };

  public static readonly IReadOnlyDictionary<string, SqlCapability> SqliteCapabilities = new Dictionary<string, SqlCapability>
  {
    ["fk-referential-action"] = new(
      "native",
      "SQLite enforces the action when PRAGMA foreign_keys = ON, which this bond sets on every connection; ON DELETE CASCADE was verified on the real engine."),
    ["partial-index"] = new(
      "native",
      "SQLite supports partial indexes; the bond passes the statement through with only Postgres type/function syntax translated."),
    ["unique-partial-index"] = new(
      "native",
      "SQLite supports UNIQUE partial indexes; only rows matching the predicate are constrained, verified on the real engine.")
  };

  public static IReadOnlyDictionary<string, SqlCapability> Capabilities(SqlDialect dialect) => dialect switch
  {
    SqlDialect.MySql => MysqlCapabilities,
    SqlDialect.PostgreSql => PostgresqlCapabilities,
    SqlDialect.Sqlite => SqliteCapabilities,
    _ => throw new ArgumentOutOfRangeException(nameof(dialect))
  };

  static readonly Regex MysqlDollarTag = new(@"\G\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$", RegexOptions.CultureInvariant);
  static readonly Regex MysqlCondHeader = new(@"^/\*(M?)!(\d{5,6})?", RegexOptions.CultureInvariant);
  static readonly Regex MysqlCreateIndexPattern = new(
    @"CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?""?([A-Za-z0-9_-]+)""?\s+ON\s+""?([A-Za-z0-9_-]+)""?\s*([^;]*);",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex MysqlNamedPlaceholder = new(@"(?<![\p{L}\p{N}_$])\$(\d+)", RegexOptions.CultureInvariant);
  static readonly Regex MysqlQuestionTokens = new(@"\?\??", RegexOptions.CultureInvariant);
  static readonly Regex MysqlCast = new(
    @"::\s*(?:[\p{L}_][\p{L}\p{N}_$]*\.)*[\p{L}_][\p{L}\p{N}_$]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\s*\])*",
    RegexOptions.CultureInvariant);
  static readonly Regex AddColumnIfNotExistsWord = new(@"\bADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex DropColumnIfExistsWord = new(@"\bDROP\s+COLUMN\s+IF\s+EXISTS\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex CreateIndexIfNotExistsWord = new(@"\bCREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex IndexUsingMethod = new(@"\s+USING\s+(gin|btree|hash|gist)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex UuidTypeWord = new(@"\bUUID\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex DefaultGenRandomUuid = new(@"DEFAULT\s+gen_random_uuid\(\)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex TimestamptzWord = new(@"\bTIMESTAMPTZ\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex JsonbWord = new(@"\bJSONB\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex DefaultCurrentDateOrTime = new(@"\bDEFAULT\s+(CURRENT_DATE|CURRENT_TIME)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex MysqlSimpleQuotedIdent = new(@"^(?:""[-A-Za-z0-9_]+""|`[-A-Za-z0-9_]+`)$", RegexOptions.CultureInvariant);
  static readonly Regex MysqlLiteralDefaultWrap = new(
    @"(\b(?:JSON|TEXT|BLOB|LONGTEXT|MEDIUMTEXT)\b[^,\n]*?\bDEFAULT\s+)('(?:[^']|'')*')",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex MysqlCreateTableBlock = new(
    @"CREATE TABLE(?:\s+IF NOT EXISTS)?\s+""?([A-Za-z0-9_-]+)""?\s*\(([\s\S]*?)\n\)",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex TableConstraintHead = new(@"^\s*(PRIMARY|UNIQUE|FOREIGN|CONSTRAINT|CHECK|KEY|INDEX)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex ColumnDeclHead = new(@"^\s*""?([A-Za-z0-9_]+)""?\s+([A-Za-z]+(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)", RegexOptions.CultureInvariant);
  static readonly Regex UniqueWord = new(@"\bUNIQUE\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex InlineUnique = new(@"\s+UNIQUE\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex InlineReferences = new(
    @"\s+REFERENCES\s+""?([A-Za-z0-9_]+)""?\s*\(\s*""?([A-Za-z0-9_]+)""?\s*\)(\s+ON\s+DELETE\s+(?:CASCADE|SET NULL|RESTRICT|NO ACTION|SET DEFAULT))?(\s+ON\s+UPDATE\s+(?:CASCADE|SET NULL|RESTRICT|NO ACTION|SET DEFAULT))?",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex TableUniqueClause = new(@"\bUNIQUE\s*\(([^)]*)\)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex TrailingSpace = new(@"\s*\z", RegexOptions.CultureInvariant);
  static readonly Regex MysqlIndexRewrite = new(
    @"CREATE\s+(UNIQUE\s+)?INDEX\s+""?([A-Za-z0-9_-]+)""?\s+ON\s+""?([A-Za-z0-9_-]+)""?\s*([^;]*);",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex LeadingParenList = new(@"^\s*\(([\s\S]*?)\)", RegexOptions.CultureInvariant);
  static readonly Regex FunctionalIndexExpr = new(@"[A-Za-z_][A-Za-z0-9_]*\s*\(", RegexOptions.CultureInvariant);
  static readonly Regex QuotedWord = new(@"""?([A-Za-z0-9_]+)""?", RegexOptions.CultureInvariant);
  static readonly Regex LeadingColName = new(@"^\s*""?([A-Za-z0-9_]+)""?", RegexOptions.CultureInvariant);
  static readonly Regex FirstColToken = new(@"(""?[A-Za-z0-9_]+""?)", RegexOptions.CultureInvariant);
  static readonly Regex TextBlobType = new(@"\b(TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT|BLOB)\b", RegexOptions.CultureInvariant);
  static readonly Regex VarcharLength = new(@"VARCHAR\s*\(\s*(\d+)\s*\)", RegexOptions.CultureInvariant);
  static readonly Regex JsonTypeWord = new(@"\bJSON\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex AddColumnIfNotExistsHead = new(
    @"ALTER\s+TABLE\s+[""`]?([A-Za-z_][A-Za-z0-9_]*)[""`]?\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+[""`]?([A-Za-z_][A-Za-z0-9_]*)[""`]?",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex DropColumnIfExistsHead = new(
    @"ALTER\s+TABLE\s+[""`]?([A-Za-z_][A-Za-z0-9_]*)[""`]?\s+DROP\s+COLUMN\s+IF\s+EXISTS\s+[""`]?([A-Za-z_][A-Za-z0-9_]*)[""`]?",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  static readonly Regex SqliteDelimiter = new(
    """['"`[]|--|/\*|\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$""",
    RegexOptions.CultureInvariant);
  static readonly Regex SqliteSimpleIdent = new(@"^(?:""[A-Za-z0-9_]+""|`[A-Za-z0-9_]+`)$", RegexOptions.CultureInvariant);
  static readonly Regex SqliteNamedPlaceholder = new(@"(?<![A-Za-z0-9_$\u0080-\uFFFF])\$(\d+)", RegexOptions.CultureInvariant);
  static readonly Regex SqliteNowCall = new(@"\bnow\(\)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteDefaultCurrentTimestamp = new(@"DEFAULT\s+current_timestamp\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteCast = new(
    @"::\s*(?:[a-z_][a-z0-9_$]*\.)*[a-z_][a-z0-9_$]*(?:\s+(?:precision|varying)\b)?(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s+(?:with|without)\s+time\s+zone\b)?(?:\s*\[\])*",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteCreateTableHead = new(
    @"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[""`]?([A-Za-z_][A-Za-z0-9_]*)[""`]?\s*\(",
    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteTableConstraint = new(@"^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteColName = new(@"^[""`]?([A-Za-z_][A-Za-z0-9_]*)", RegexOptions.CultureInvariant);
  static readonly Regex SqliteCommandSplit = new(@"[^;]+;?", RegexOptions.CultureInvariant);
  static readonly Regex SqliteCreateTrigger = new(@"^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteBeginHead = new(@"^BEGIN\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteValidBegin = new(@"^BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteEndTxHead = new(@"^(?:COMMIT|END|ROLLBACK(?!\s+(?:TRANSACTION\s+)?TO\b))\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteValidCommit = new(@"^(?:COMMIT|END)(?:\s+TRANSACTION)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SqliteWrapperMessage = new(@"^SQLite Error \d+:\s*'(.*)'\.?$", RegexOptions.CultureInvariant);

  static readonly HashSet<string> IdempotentMysqlCodes = new(StringComparer.Ordinal)
  {
    "ER_TABLE_EXISTS_ERROR",
    "ER_DUP_FIELDNAME",
    "ER_DUP_KEYNAME",
    "ER_DB_CREATE_EXISTS"
  };

  static readonly HashSet<int> IdempotentMysqlNumbers = [1050, 1060, 1061, 1007];

  static readonly HashSet<string> IdempotentPgCodes = new(StringComparer.Ordinal)
  {
    "42P07",
    "42701",
    "42710",
    "42P06",
    "42P04",
    "42723"
  };

  static readonly Regex MysqlErrorCodePattern = new(@"^(?:ER_[A-Z0-9_]+|[A-Z0-9_]{2,32})$", RegexOptions.CultureInvariant);
  static readonly Regex PgErrorCodePattern = new(@"^(?:[A-Z0-9]{5}|E[A-Z]{2,20})$", RegexOptions.CultureInvariant);
  static readonly Regex SqliteErrorCodePattern = new(@"^SQLITE_[A-Z0-9_]+$", RegexOptions.CultureInvariant);

  static readonly Lock SharedSqliteGate = new();
  static SqliteConnection? SharedInMemory;
  static readonly ConditionalWeakTable<SqliteConnection, SqliteOperationQueue> SqliteQueues = new();

  internal static SqliteOperationQueue GetSqliteQueue(SqliteConnection db) =>
    SqliteQueues.GetValue(db, _ => new SqliteOperationQueue());

  static bool IsUnicodeIdentOrDollar(char c) => char.IsLetterOrDigit(c) || c is '_' or '$';

  static bool IsSqliteIdentOrDollar(char c) =>
    (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c is '_' or '$' || c >= '\u0080';

  // --- Telemetry classification ---

  internal static string ClassifyMysqlError(Exception error)
  {
    string? code = error.Data["code"] as string;
    if (code == null && error is MySqlException mysql)
    {
      code = mysql.Number switch
      {
        1007 => "ER_DB_CREATE_EXISTS",
        1045 => "ER_ACCESS_DENIED_ERROR",
        1049 => "ER_BAD_DB_ERROR",
        1050 => "ER_TABLE_EXISTS_ERROR",
        1054 => "ER_BAD_FIELD_ERROR",
        1060 => "ER_DUP_FIELDNAME",
        1061 => "ER_DUP_KEYNAME",
        1062 => "ER_DUP_ENTRY",
        1064 => "ER_PARSE_ERROR",
        1146 => "ER_NO_SUCH_TABLE",
        1451 => "ER_ROW_IS_REFERENCED_2",
        1452 => "ER_NO_REFERENCED_ROW_2",
        _ => mysql.SqlState
      };
    }
    return code != null && MysqlErrorCodePattern.IsMatch(code) ? code : "DatabaseError";
  }

  internal static string ClassifyPostgresError(Exception error)
  {
    string? code = error is PostgresException pg ? pg.SqlState : error.Data["code"] as string;
    return code != null && PgErrorCodePattern.IsMatch(code) ? code : "DatabaseError";
  }

  internal static string ClassifySqliteError(Exception error)
  {
    string? code = error.Data["code"] as string;
    if (code == null && error is SqliteException sq)
    {
      code = sq.SqliteExtendedErrorCode switch
      {
        2067 => "SQLITE_CONSTRAINT_UNIQUE",
        1299 => "SQLITE_CONSTRAINT_NOTNULL",
        787 => "SQLITE_CONSTRAINT_FOREIGNKEY",
        1555 => "SQLITE_CONSTRAINT_PRIMARYKEY",
        275 => "SQLITE_CONSTRAINT_CHECK",
        _ => sq.SqliteErrorCode switch
        {
          1 => "SQLITE_ERROR",
          5 => "SQLITE_BUSY",
          6 => "SQLITE_LOCKED",
          8 => "SQLITE_READONLY",
          11 => "SQLITE_CORRUPT",
          14 => "SQLITE_CANTOPEN",
          19 => "SQLITE_CONSTRAINT",
          20 => "SQLITE_MISMATCH",
          _ => null
        }
      };
    }
    return code != null && SqliteErrorCodePattern.IsMatch(code) ? code : "SQLiteError";
  }

  internal static Task ReportFailure(AnalyticsApi? analytics, SqlDialect dialect, string operation, Exception error)
  {
    if (analytics == null) return Task.CompletedTask;
    var (bond, name) = dialect switch
    {
      SqlDialect.MySql => ("database-mysql", ClassifyMysqlError(error)),
      SqlDialect.PostgreSql => ("database-postgresql", ClassifyPostgresError(error)),
      SqlDialect.Sqlite => ("database-sqlite", ClassifySqliteError(error)),
      _ => ("database", "DatabaseError")
    };
    return analytics.TrackBondFailure(bond, operation, new { name });
  }

  // --- MySQL SQL dialect & utilities ---

  public static string MapSql(
    string text,
    Func<string, string> code,
    Func<string, string> protectedSpan,
    MysqlSyntax? syntax = null)
  {
    StringBuilder result = new();
    int last = 0;
    int index = 0;
    while (index < text.Length)
    {
      int start = index;
      char ch = text[index++];
      if (ch == '#' || (text.AsSpan(start).StartsWith("--") && (start + 2 >= text.Length || char.IsWhiteSpace(text[start + 2]))))
      {
        while (index < text.Length && text[index] is not ('\r' or '\n')) index++;
      }
      else if (text.AsSpan(start).StartsWith("/*"))
      {
        int close = text.IndexOf("*/", index + 1, StringComparison.Ordinal);
        index = close < 0 ? text.Length : close + 2;
        if (syntax != null && close >= 0)
        {
          var sliceLen = Math.Min(11, text.Length - start);
          var header = MysqlCondHeader.Match(text.Substring(start, sliceLen));
          if (header.Success)
          {
            int version = header.Groups[2].Success ? int.Parse(header.Groups[2].Value, CultureInfo.InvariantCulture) : 0;
            bool applies = header.Groups[1].Value.Length > 0
              ? syntax.Maria
              : !(syntax.Maria && version >= 50700 && version <= 99999);
            if (applies && syntax.Version >= version)
            {
              result.Append(code(text[last..start])).Append(protectedSpan(header.Value));
              result.Append(MapSql(text[(start + header.Length)..close], code, protectedSpan, syntax));
              result.Append(protectedSpan("*/"));
              last = index;
              continue;
            }
          }
        }
      }
      else if (ch is '\'' or '"' or '`')
      {
        while (index < text.Length)
        {
          char next = text[index++];
          if (next == '\\' && ch != '`' && (syntax?.BackslashEscapes ?? true) && !((syntax?.AnsiQuotes ?? false) && ch == '"'))
          {
            index = Math.Min(index + 1, text.Length);
          }
          else if (next == ch)
          {
            if (index >= text.Length || text[index] != ch) break;
            index++;
          }
        }
      }
      else if (ch == '$' && (start == 0 || !IsUnicodeIdentOrDollar(text[start - 1])))
      {
        var tagMatch = MysqlDollarTag.Match(text, start);
        if (!tagMatch.Success) continue;
        var delimiter = tagMatch.Value;
        int close = text.IndexOf(delimiter, start + delimiter.Length, StringComparison.Ordinal);
        index = close < 0 ? text.Length : close + delimiter.Length;
      }
      else
      {
        continue;
      }
      result.Append(code(text[last..start])).Append(protectedSpan(text[start..index]));
      last = index;
    }
    return result.Append(code(text[last..])).ToString();
  }

  public static string MaskSql(string text, bool protectIdentifiers = false, MysqlSyntax? syntax = null) =>
    MapSql(
      text,
      span => span,
      span => !protectIdentifiers && span.Length > 0 && span[0] is '"' or '`' ? span : new string(' ', span.Length),
      syntax);

  public static UniquePartialIndex? FindUniquePartialIndex(string sql)
  {
    var masked = MaskSql(sql);
    foreach (Match match in MysqlCreateIndexPattern.Matches(masked))
    {
      if (!match.Groups[1].Success) continue;
      var rest = match.Groups[4].Value;
      var where = Regex.Match(rest, @"\bWHERE\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
      if (!where.Success) continue;
      int restStart = match.Index + match.Length - 1 - rest.Length;
      int statementEnd = match.Index + match.Length;
      int predicateStart = restStart + where.Index + where.Length;
      var predicate = Regex.Replace(sql[predicateStart..(statementEnd - 1)].Trim(), @"\s+", " ");
      return new($"WHERE {predicate}", sql[match.Index..statementEnd].Trim());
    }
    return null;
  }

  static bool ColNeedsPrefix(string? type)
  {
    var t = (type ?? "").ToUpperInvariant();
    if (TextBlobType.IsMatch(t)) return true;
    var m = VarcharLength.Match(t);
    return m.Success && int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) > IdxPrefix;
  }

  static bool ColIsJson(string? type) => JsonTypeWord.IsMatch(type ?? "");

  static string PrefixColRef(string colRef, IReadOnlyDictionary<string, string>? types)
  {
    if (types == null) return colRef;
    var m = LeadingColName.Match(colRef);
    if (m.Success && types.TryGetValue(m.Groups[1].Value, out var type) && ColNeedsPrefix(type))
      return FirstColToken.Replace(colRef, match => $"{match.Groups[1].Value}({IdxPrefix})", 1);
    return colRef;
  }

  public static string TranslateDdlToMysql(string sql, string? source = null)
  {
    var capability = MysqlCapabilities["unique-partial-index"];
    if (capability.Support == "unsupported")
    {
      var refused = FindUniquePartialIndex(sql);
      if (refused != null)
      {
        var location = string.IsNullOrEmpty(source) ? "" : $" in {source}";
        var suffix = string.IsNullOrEmpty(capability.Note) ? "." : $" — {capability.Note}";
        throw new UnsupportedSqlFeatureError(new SqlCompatibilityIssue(
          "unsupported",
          "unique-partial-index",
          refused.Detail,
          refused.Statement,
          source,
          $"MySQL cannot apply {refused.Detail}{location}{suffix}"));
      }
    }

    string TranslateCode(string code)
    {
      var r = MysqlCast.Replace(code, "");
      r = AddColumnIfNotExistsWord.Replace(r, "ADD COLUMN");
      r = CreateIndexIfNotExistsWord.Replace(r, m => $"CREATE {(m.Groups[1].Success ? "UNIQUE " : "")}INDEX");
      r = IndexUsingMethod.Replace(r, "");
      r = UuidTypeWord.Replace(r, "CHAR(36)");
      r = DefaultGenRandomUuid.Replace(r, "DEFAULT (UUID())");
      r = TimestamptzWord.Replace(r, "TIMESTAMP");
      r = JsonbWord.Replace(r, "JSON");
      r = DefaultCurrentDateOrTime.Replace(r, "DEFAULT ($1)");
      return r;
    }

    var marker = "__mol_ddl_";
    while (sql.Contains(marker, StringComparison.Ordinal)) marker += "_";
    List<string> spans = [];
    var s = MapSql(sql, TranslateCode, span =>
    {
      if (MysqlSimpleQuotedIdent.IsMatch(span)) return span;
      char quote = span[0];
      if (quote is '\'' or '"' or '`' && span.Length >= 2 && span[^1] == quote)
      {
        spans.Add(span[1..^1]);
        return $"{quote}{marker}{spans.Count - 1}_{quote}";
      }
      spans.Add(span);
      return $"{marker}{spans.Count - 1}_";
    });
    s = MysqlLiteralDefaultWrap.Replace(s, "$1($2)");

    Dictionary<string, Dictionary<string, string>> tableTypes = new(StringComparer.Ordinal);
    s = MysqlCreateTableBlock.Replace(s, fullMatch =>
    {
      var tname = fullMatch.Groups[1].Value;
      var body = fullMatch.Groups[2].Value;
      Dictionary<string, string> types = new(StringComparer.Ordinal);
      List<string> extra = [];
      var lines = body.Split('\n').Select(line =>
      {
        if (TableConstraintHead.IsMatch(line)) return line;
        var cm = ColumnDeclHead.Match(line);
        var outLine = line;
        if (cm.Success)
        {
          types[cm.Groups[1].Value] = cm.Groups[2].Value;
          if (UniqueWord.IsMatch(outLine) && ColNeedsPrefix(cm.Groups[2].Value))
          {
            extra.Add($"  UNIQUE (\"{cm.Groups[1].Value}\"({IdxPrefix}))");
            outLine = InlineUnique.Replace(outLine, "", 1);
          }
          var fk = InlineReferences.Match(outLine);
          if (fk.Success)
          {
            extra.Add($"  FOREIGN KEY (\"{cm.Groups[1].Value}\") REFERENCES \"{fk.Groups[1].Value}\" (\"{fk.Groups[2].Value}\"){fk.Groups[3].Value}{fk.Groups[4].Value}");
            outLine = outLine.Remove(fk.Index, fk.Length);
          }
        }
        return outLine;
      }).ToArray();
      tableTypes[tname] = types;
      var bodyOut = TableUniqueClause.Replace(
        string.Join("\n", lines),
        mm => $"UNIQUE ({string.Join(", ", mm.Groups[1].Value.Split(',').Select(c => PrefixColRef(c, types)))})");
      if (extra.Count > 0)
        bodyOut = TrailingSpace.Replace(bodyOut, "") + ",\n" + string.Join(",\n", extra);
      return $"CREATE TABLE IF NOT EXISTS \"{tname}\" ({bodyOut}\n)";
    });

    s = MysqlIndexRewrite.Replace(s, fullMatch =>
    {
      var uniq = fullMatch.Groups[1].Success;
      var idx = fullMatch.Groups[2].Value;
      var tbl = fullMatch.Groups[3].Value;
      var rest = fullMatch.Groups[4].Value;
      var m = LeadingParenList.Match(rest);
      if (!m.Success) return fullMatch.Value;
      var colsRaw = m.Groups[1].Value;
      if (FunctionalIndexExpr.IsMatch(colsRaw)) return "";
      tableTypes.TryGetValue(tbl, out var types);
      var colParts = colsRaw.Split(',');
      foreach (var c in colParts)
      {
        var nm = QuotedWord.Match(c);
        if (nm.Success && types != null && types.TryGetValue(nm.Groups[1].Value, out var colType) && ColIsJson(colType))
          return "";
      }
      var fixedCols = string.Join(", ", colParts.Select(c => PrefixColRef(c, types)));
      return $"CREATE {(uniq ? "UNIQUE " : "")}INDEX \"{idx}\" ON \"{tbl}\" ({fixedCols});";
    });

    return Regex.Replace(
      s,
      Regex.Escape(marker) + @"(\d+)_",
      m => spans[int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture)]);
  }

  public static (string Body, string[] Statements) SplitAddColumnIfNotExists(string sql)
  {
    List<string> statements = [];
    StringBuilder body = new();
    int cursor = 0;
    var mask = MaskSql(sql);
    var code = MaskSql(sql, protectIdentifiers: true);
    foreach (Match m in AddColumnIfNotExistsHead.Matches(mask))
    {
      if (m.Index < cursor || code[m.Index] == ' ') continue;
      int semicolon = code.IndexOf(';', m.Index + m.Length);
      int to = semicolon < 0 ? sql.Length : semicolon + 1;
      body.Append(sql[cursor..m.Index]);
      statements.Add(sql[m.Index..to]);
      cursor = to;
    }
    body.Append(sql[cursor..]);
    return (body.ToString(), statements.ToArray());
  }

  public static string EscapeMysqlIdentifier(string identifier) =>
    "`" + identifier.Replace("`", "``", StringComparison.Ordinal).Replace(".", "`.`", StringComparison.Ordinal) + "`";

  public static (string Text, object?[] Values) ConvertMysqlPlaceholders(
    string text,
    object?[]? values = null,
    Func<string, string>? escapeIdentifier = null,
    MysqlSyntax? syntax = null)
  {
    var supplied = values ?? [];
    var mask = MaskSql(text, protectIdentifiers: true, syntax);
    var matches = MysqlNamedPlaceholder.Matches(mask);
    if (matches.Count == 0)
    {
      if (escapeIdentifier != null && mask.Contains("??", StringComparison.Ordinal))
      {
        StringBuilder convertedId = new();
        int idOffset = 0;
        int position = 0;
        List<object?> kept = [];
        foreach (Match match in MysqlQuestionTokens.Matches(mask))
        {
          if (position >= supplied.Length) throw new ArgumentException("Missing MySQL placeholder value");
          var value = supplied[position++];
          convertedId.Append(text[idOffset..match.Index]);
          if (match.Value == "??")
          {
            var coerced = CoerceMysqlParam(value);
            convertedId.Append(escapeIdentifier(Convert.ToString(coerced, CultureInfo.InvariantCulture) ?? ""));
          }
          else
          {
            convertedId.Append('?');
            kept.Add(value);
          }
          idOffset = match.Index + match.Length;
        }
        convertedId.Append(text[idOffset..]);
        return (convertedId.ToString(), kept.ToArray());
      }
      return (text, mask.Contains('?') ? supplied : []);
    }
    if (mask.Contains('?')) throw new ArgumentException("Use either $N or ? placeholders in one SQL statement");

    var named = matches.Select(m => int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture)).ToArray();
    var unbound = named.Where(n => n < 1 || n > supplied.Length).Distinct().Order().ToArray();
    if (unbound.Length > 0)
    {
      var because = unbound[0] < 1 ? "placeholders are $1-based" : "every $N placeholder needs a matching value";
      throw new ArgumentException(
        $"bind message supplies {supplied.Length} parameters, but the SQL names {string.Join(", ", unbound.Select(i => "$" + i))} with no value — {because}. SQL: {text}");
    }
    var maxIndex = named.Max();
    if (supplied.Length > maxIndex)
    {
      var unused = Enumerable.Range(maxIndex + 1, supplied.Length - maxIndex).ToArray();
      var list = string.Join(", ", unused.Select(p => "value " + p));
      throw new ArgumentException(
        $"bind message supplies {supplied.Length} parameters, but the statement requires only {maxIndex} — {list} {(unused.Length == 1 ? "has" : "have")} no $N placeholder. SQL: {text}");
    }

    StringBuilder converted = new();
    int offset = 0;
    foreach (Match match in matches)
    {
      converted.Append(text[offset..match.Index]).Append('?');
      offset = match.Index + match.Length;
    }
    converted.Append(text[offset..]);
    return (converted.ToString(), named.Select(i => supplied[i - 1]).ToArray());
  }

  public static object? CoerceMysqlParam(object? value) => value switch
  {
    null => null,
    string or bool or DateTime or DateTimeOffset or byte[] or sbyte or byte or short or ushort or int or uint or long or ulong or float or double or decimal or BigInteger => value,
    JsonElement e => e.ValueKind switch
    {
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      JsonValueKind.String => e.GetString(),
      JsonValueKind.Number => e.TryGetInt64(out var n) ? n : e.GetDouble(),
      _ => JsonSerializer.Serialize(e, CompactJson)
    },
    JsonValue v => v.GetValueKind() switch
    {
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.True => true,
      JsonValueKind.False => false,
      JsonValueKind.String => v.GetValue<string>(),
      JsonValueKind.Number => v.TryGetValue<long>(out var n) ? n : v.GetValue<double>(),
      _ => v.ToJsonString(CompactJson)
    },
    JsonNode n => n.ToJsonString(CompactJson),
    _ => JsonSerializer.Serialize(value, CompactJson)
  };

  public static JsonArray NormalizeMysqlRows(JsonArray rows, IReadOnlyList<MysqlFieldMeta>? fields)
  {
    if (fields == null || fields.Count == 0) return rows;
    var boolCols = fields.Where(f => f.Type == 1 && f.ColumnLength == 1).Select(f => f.Name).ToArray();
    if (boolCols.Length == 0) return rows;
    foreach (var node in rows)
    {
      if (node is not JsonObject row) continue;
      foreach (var name in boolCols)
      {
        if (row[name] is JsonValue val && val.GetValueKind() == JsonValueKind.Number)
        {
          var num = val.TryGetValue<long>(out var l) ? l : val.GetValue<double>();
          row[name] = num != 0;
        }
      }
    }
    return rows;
  }

  public static bool IsIdempotentMysqlError(Exception err)
  {
    if (err is MySqlException mysql)
    {
      if (IdempotentMysqlNumbers.Contains(mysql.Number)) return true;
      var mapped = ClassifyMysqlError(mysql);
      if (IdempotentMysqlCodes.Contains(mapped)) return true;
      return false;
    }
    if (err.Data["code"] is string code && code.Length > 0) return IdempotentMysqlCodes.Contains(code);
    var msg = err.Message;
    return Regex.IsMatch(msg, "already exists", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(msg, @"duplicate (column|key) name", RegexOptions.IgnoreCase);
  }

  internal static MySqlConnectionStringBuilder ParseMysqlConnectionString(string urlOrConnectionString)
  {
    if (urlOrConnectionString.StartsWith("mysql://", StringComparison.OrdinalIgnoreCase) ||
        urlOrConnectionString.StartsWith("mysql2://", StringComparison.OrdinalIgnoreCase))
    {
      var uri = new Uri(urlOrConnectionString);
      var builder = new MySqlConnectionStringBuilder
      {
        Server = string.IsNullOrEmpty(uri.Host) ? "localhost" : uri.Host,
        Port = (uint)(uri.Port > 0 ? uri.Port : 3306),
        UserID = "root"
      };
      if (!string.IsNullOrEmpty(uri.UserInfo))
      {
        var colon = uri.UserInfo.IndexOf(':');
        if (colon < 0)
        {
          var user = Uri.UnescapeDataString(uri.UserInfo);
          if (!string.IsNullOrEmpty(user)) builder.UserID = user;
        }
        else
        {
          var user = Uri.UnescapeDataString(uri.UserInfo[..colon]);
          if (!string.IsNullOrEmpty(user)) builder.UserID = user;
          builder.Password = Uri.UnescapeDataString(uri.UserInfo[(colon + 1)..]);
        }
      }
      var db = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/'));
      if (!string.IsNullOrEmpty(db)) builder.Database = db;
      if (!string.IsNullOrEmpty(uri.Query))
      {
        var query = QueryHelpers.ParseQuery(uri.Query);
        if (query.TryGetValue("sslmode", out var mode) || query.TryGetValue("ssl-mode", out mode))
        {
          builder.SslMode = mode.ToString().ToLowerInvariant() switch
          {
            "disabled" or "none" or "disable" => MySqlSslMode.None,
            "preferred" => MySqlSslMode.Preferred,
            "required" or "require" => MySqlSslMode.Required,
            "verify_ca" or "verify-ca" => MySqlSslMode.VerifyCA,
            "verify_identity" or "verify-full" => MySqlSslMode.VerifyFull,
            _ => builder.SslMode
          };
        }
      }
      return builder;
    }
    return new MySqlConnectionStringBuilder(urlOrConnectionString);
  }

  // --- SQLite SQL dialect & utilities ---

  public static string RewriteSqlCode(string sql, Func<string, string> rewrite, Func<string, string>? quoted = null)
  {
    quoted ??= span => span;
    StringBuilder output = new();
    int start = 0;
    int pos = 0;
    while (pos < sql.Length && SqliteDelimiter.Match(sql, pos) is { Success: true } match)
    {
      var token = match.Value;
      int end = match.Index + match.Length;
      if (token == "[" && end < sql.Length && sql[end] == ']')
      {
        pos = end;
        continue;
      }
      if (token == "--")
      {
        int newline = sql.IndexOf('\n', end);
        end = newline < 0 ? sql.Length : newline;
      }
      else if (token is "/*" or "[" || token.StartsWith('$'))
      {
        if (token.StartsWith('$') && match.Index > 0 && IsSqliteIdentOrDollar(sql[match.Index - 1]))
        {
          pos = end;
          continue;
        }
        var close = token switch { "/*" => "*/", "[" => "]", _ => token };
        int closing = sql.IndexOf(close, end, StringComparison.Ordinal);
        end = closing < 0 ? sql.Length : closing + close.Length;
      }
      else
      {
        bool escaped = token == "'" &&
          match.Index >= 1 &&
          sql[match.Index - 1] is 'E' or 'e' &&
          (match.Index == 1 || !IsSqliteIdentOrDollar(sql[match.Index - 2]));
        while (end < sql.Length)
        {
          if (escaped && sql[end] == '\\')
          {
            end = Math.Min(end + 2, sql.Length);
            continue;
          }
          if (escaped && sql[end] != token[0])
          {
            end++;
            continue;
          }
          int closing = sql.IndexOf(token[0], end);
          end = closing < 0 ? sql.Length : closing + 1;
          if (end >= sql.Length || sql[end] != token[0]) break;
          end++;
        }
      }
      output.Append(rewrite(sql[start..match.Index])).Append(quoted(sql[match.Index..end]));
      start = end;
      pos = end;
    }
    return output.Append(rewrite(sql[start..])).ToString();
  }

  public static string MaskSqliteSql(string sql, bool keepSimpleIdentifiers = false) =>
    RewriteSqlCode(
      sql,
      code => code,
      span => keepSimpleIdentifiers && SqliteSimpleIdent.IsMatch(span) ? span : new string(' ', span.Length));

  public static string TranslateDdlToSqlite(string sql) =>
    RewriteSqlCode(sql, code =>
    {
      var r = DefaultGenRandomUuid.Replace(code, "DEFAULT (lower(hex(randomblob(16))))");
      r = SqliteNowCall.Replace(r, SqliteIsoNow);
      r = SqliteDefaultCurrentTimestamp.Replace(r, $"DEFAULT {SqliteIsoNow}");
      r = SqliteCast.Replace(r, "");
      r = IndexUsingMethod.Replace(r, "");
      r = AddColumnIfNotExistsWord.Replace(r, "ADD COLUMN");
      r = DropColumnIfExistsWord.Replace(r, "DROP COLUMN");
      return r;
    });

  public static (string Text, object?[] Values) ConvertSqlitePlaceholders(string text, object?[]? values = null)
  {
    List<int> named = [];
    bool hasQuestion = false;
    var convertedText = RewriteSqlCode(text, code =>
    {
      hasQuestion |= code.Contains('?');
      return SqliteNamedPlaceholder.Replace(code, m =>
      {
        named.Add(int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture));
        return "?";
      });
    });

    if (named.Count > 0 && hasQuestion)
      throw new ArgumentException("Use either $N or ? placeholders in one statement.");
    if (values is null || values.Length == 0) return (convertedText, []);
    if (named.Count == 0) return (text, hasQuestion ? values : []);

    var unbound = named.Where(n => n < 1 || n > values.Length).Distinct().Order().ToArray();
    if (unbound.Length > 0)
    {
      var because = unbound[0] < 1 ? "placeholders are $1-based" : "every $N placeholder needs a matching value";
      throw new ArgumentException(
        $"bind message supplies {values.Length} parameters, but the SQL names {string.Join(", ", unbound.Select(i => "$" + i))} with no value — {because}. SQL: {text}");
    }
    var maxIndex = named.Max();
    if (values.Length > maxIndex)
    {
      var unused = Enumerable.Range(maxIndex + 1, values.Length - maxIndex).ToArray();
      var list = string.Join(", ", unused.Select(p => "value " + p));
      throw new ArgumentException(
        $"bind message supplies {values.Length} parameters, but the statement requires only {maxIndex} — {list} {(unused.Length == 1 ? "has" : "have")} no $N placeholder. SQL: {text}");
    }
    return (convertedText, named.Select(i => values[i - 1]).ToArray());
  }

  public static object? CoerceSqliteParam(object? value) => value switch
  {
    null => null,
    bool b => b ? 1 : 0,
    DateTimeOffset dto => dto.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
    DateTime dt => (dt.Kind == DateTimeKind.Local ? dt.ToUniversalTime() : DateTime.SpecifyKind(dt, DateTimeKind.Utc))
      .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
    JsonElement e => e.ValueKind switch
    {
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.True => 1,
      JsonValueKind.False => 0,
      JsonValueKind.String => e.GetString(),
      JsonValueKind.Number => e.TryGetInt64(out var n) ? n : e.GetDouble(),
      _ => JsonSerializer.Serialize(e, CompactJson)
    },
    JsonValue v => v.GetValueKind() switch
    {
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.True => 1,
      JsonValueKind.False => 0,
      JsonValueKind.String => v.GetValue<string>(),
      JsonValueKind.Number => v.TryGetValue<long>(out var n) ? n : v.GetValue<double>(),
      _ => v.ToJsonString(CompactJson)
    },
    JsonNode n => n.ToJsonString(CompactJson),
    string or byte[] or sbyte or byte or short or ushort or int or uint or long or ulong or float or double or decimal or BigInteger => value,
    _ => JsonSerializer.Serialize(value, CompactJson)
  };

  public static JsonArray NormalizeSqliteRows(JsonArray rows, IReadOnlyList<SqliteColumnMeta> columns)
  {
    List<string> boolCols = [];
    List<string> jsonCols = [];
    foreach (var c in columns)
    {
      var t = (c.Type ?? "").ToUpperInvariant();
      if (t is "BOOLEAN" or "BOOL") boolCols.Add(c.Name);
      else if (t is "JSON" or "JSONB") jsonCols.Add(c.Name);
    }
    if (boolCols.Count == 0 && jsonCols.Count == 0) return rows;
    foreach (var node in rows)
    {
      if (node is not JsonObject row) continue;
      foreach (var name in boolCols)
      {
        if (row[name] is JsonValue val && val.GetValueKind() == JsonValueKind.Number)
        {
          var num = val.TryGetValue<long>(out var l) ? l : val.GetValue<double>();
          row[name] = num != 0;
        }
      }
      foreach (var name in jsonCols)
      {
        if (row[name] is JsonValue val && val.GetValueKind() == JsonValueKind.String)
        {
          var text = val.GetValue<string>();
          try { row[name] = JsonNode.Parse(text); }
          catch (JsonException) { }
        }
      }
    }
    return rows;
  }

  public static bool IsIdempotentSqliteError(Exception err)
  {
    var msg = err.Message;
    var unwrapped = SqliteWrapperMessage.Match(msg);
    if (unwrapped.Success) msg = unwrapped.Groups[1].Value;
    return Regex.IsMatch(msg, @"^(?:table|index|trigger|view) .+ already exists$", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(msg, @"^duplicate column name: ", RegexOptions.IgnoreCase);
  }

  public static bool IsIdempotentPostgresError(Exception err)
  {
    string? code = err is PostgresException pg ? pg.SqlState : err.Data["code"] as string;
    var msg = err is PostgresException pge ? pge.MessageText : err.Message;
    if (code == "42P16") return Regex.IsMatch(msg, @"^multiple primary keys for table ", RegexOptions.IgnoreCase);
    if (!string.IsNullOrEmpty(code)) return IdempotentPgCodes.Contains(code);
    return Regex.IsMatch(msg, "already exists", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(msg, @"duplicate (column|key|object) name", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(msg, "multiple primary keys for table", RegexOptions.IgnoreCase);
  }

  // --- Shared SQLite connection management ---

  public static string ConfiguredSqlitePath(Func<string, string?>? env = null) =>
    (env ?? Environment.GetEnvironmentVariable)("SQLITE_PATH") ?? "./data/app.db";

  public static bool IsPrivateSqlitePath(string path) => path is ":memory:" or "";

  internal static bool IsSqliteInTransaction(SqliteConnection db) =>
    db.State == ConnectionState.Open &&
    db.Handle is { } handle &&
    SQLitePCL.raw.sqlite3_get_autocommit(handle) == 0;

  internal static void ApplySqlitePragmas(SqliteConnection db, bool isPrivate, bool walMode, bool foreignKeys)
  {
    ExecSqliteRaw(db, "PRAGMA busy_timeout = 5000;");
    if (!isPrivate && walMode) ExecSqliteRaw(db, "PRAGMA journal_mode = WAL;");
    ExecSqliteRaw(db, foreignKeys ? "PRAGMA foreign_keys = ON;" : "PRAGMA foreign_keys = OFF;");
  }

  static void ExecSqliteRaw(SqliteConnection db, string sql)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = sql;
    cmd.ExecuteNonQuery();
  }

  internal static OpenedSqlite OpenSqlite(
    string pathOrConnectionString,
    bool fromEnvironment,
    bool walMode = true,
    bool foreignKeys = true)
  {
    SqliteConnectionStringBuilder builder;
    string dataSource;
    if (pathOrConnectionString.Contains('='))
    {
      builder = new SqliteConnectionStringBuilder(pathOrConnectionString);
      dataSource = builder.DataSource;
      builder.ForeignKeys ??= foreignKeys;
      if (IsPrivateSqlitePath(dataSource)) builder.Pooling = false;
    }
    else
    {
      dataSource = pathOrConnectionString;
      builder = new SqliteConnectionStringBuilder
      {
        DataSource = dataSource,
        ForeignKeys = foreignKeys,
        Pooling = false
      };
    }

    var isPrivate = IsPrivateSqlitePath(dataSource);
    if (fromEnvironment && isPrivate)
    {
      lock (SharedSqliteGate)
      {
        bool existed = SharedInMemory != null && SharedInMemory.State == ConnectionState.Open;
        if (!existed)
        {
          SharedInMemory = new SqliteConnection(builder.ToString());
          SharedInMemory.Open();
          ApplySqlitePragmas(SharedInMemory, isPrivate: true, walMode, foreignKeys);
        }
        var shared = SharedInMemory!;
        return new OpenedSqlite(
          shared,
          () => { },
          () =>
          {
            lock (SharedSqliteGate)
            {
              if (ReferenceEquals(SharedInMemory, shared)) SharedInMemory = null;
            }
            if (shared.State != ConnectionState.Closed) shared.Close();
            shared.Dispose();
          });
      }
    }

    if (!isPrivate)
    {
      var dir = Path.GetDirectoryName(dataSource);
      if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
    }

    var connection = new SqliteConnection(builder.ToString());
    try
    {
      connection.Open();
      ApplySqlitePragmas(connection, isPrivate, walMode, foreignKeys);
    }
    catch
    {
      connection.Dispose();
      throw;
    }

    void Close()
    {
      if (connection.State != ConnectionState.Closed) connection.Close();
      SqliteConnection.ClearPool(connection);
      connection.Dispose();
    }
    return new OpenedSqlite(connection, Close, Close);
  }

  // --- SQLite migration helpers ---

  sealed record DeclaredTable(string Table, (string Name, string Definition)[] Columns);

  static DeclaredTable[] DeclaredTables(string sql)
  {
    List<DeclaredTable> output = [];
    var mask = MaskSqliteSql(sql, keepSimpleIdentifiers: true);
    int pos = 0;
    while (pos < mask.Length && SqliteCreateTableHead.Match(mask, pos) is { Success: true } m)
    {
      int depth = 1;
      int i = m.Index + m.Length;
      int start = i;
      for (; i < sql.Length && depth > 0; i++)
      {
        if (mask[i] == '(') depth++;
        else if (mask[i] == ')') depth--;
      }
      int bodyEnd = Math.Max(start, i - 1);
      var body = RewriteSqlCode(
        sql[start..bodyEnd],
        code => code,
        span => span.StartsWith("--", StringComparison.Ordinal) || span.StartsWith("/*", StringComparison.Ordinal)
          ? new string(' ', span.Length)
          : span);
      List<string> parts = [];
      int level = 0;
      int partStart = 0;
      for (int offset = 0; offset < body.Length; offset++)
      {
        char ch = mask[start + offset];
        if (ch == '(') level++;
        if (ch == ')') level--;
        if (ch == ',' && level == 0)
        {
          parts.Add(body[partStart..offset]);
          partStart = offset + 1;
        }
      }
      parts.Add(body[partStart..]);
      var columns = parts
        .Select(p => p.Trim())
        .Where(p => p.Length > 0 && !SqliteTableConstraint.IsMatch(p))
        .Select(p => (Name: SqliteColName.Match(p) is { Success: true } cm ? cm.Groups[1].Value : "", Definition: p))
        .Where(c => c.Name.Length > 0)
        .ToArray();
      output.Add(new(m.Groups[1].Value, columns));
      pos = i;
    }
    return output.ToArray();
  }

  static (string Table, string Column, int From, int To)[] ConditionalColumnSpans(string sql, Regex pattern)
  {
    List<(string, string, int, int)> output = [];
    var mask = MaskSqliteSql(sql, keepSimpleIdentifiers: true);
    int pos = 0;
    while (pos < mask.Length && pattern.Match(mask, pos) is { Success: true } m)
    {
      int semicolon = mask.IndexOf(';', m.Index + m.Length);
      int to = semicolon < 0 ? sql.Length : semicolon + 1;
      output.Add((m.Groups[1].Value, m.Groups[2].Value, m.Index, to));
      pos = to;
    }
    return output.ToArray();
  }

  static List<string> SqliteTableColumns(SqliteConnection db, string table)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = "SELECT name FROM pragma_table_info(@p1)";
    cmd.Parameters.AddWithValue("@p1", table);
    using var reader = cmd.ExecuteReader();
    List<string> cols = [];
    while (reader.Read()) cols.Add(reader.GetString(0));
    return cols;
  }

  static string DropSatisfiedAddColumns(SqliteConnection db, string sql)
  {
    var declared = new HashSet<string>(
      DeclaredTables(sql).SelectMany(t => t.Columns.Select(c => $"{t.Table}.{c.Name}".ToLowerInvariant())),
      StringComparer.Ordinal);
    var output = sql;
    foreach (var span in ConditionalColumnSpans(sql, AddColumnIfNotExistsHead).Reverse())
    {
      var key = $"{span.Table}.{span.Column}".ToLowerInvariant();
      var existing = SqliteTableColumns(db, span.Table);
      bool has = existing.Any(c => c.Equals(span.Column, StringComparison.OrdinalIgnoreCase)) ||
                 (existing.Count == 0 && declared.Contains(key));
      if (has) output = output[..span.From] + output[span.To..];
    }
    return output;
  }

  static string DropSatisfiedDropColumns(SqliteConnection db, string sql)
  {
    var declared = DeclaredTables(sql)
      .GroupBy(t => t.Table.ToLowerInvariant(), StringComparer.Ordinal)
      .ToDictionary(
        g => g.Key,
        g => new HashSet<string>(g.SelectMany(t => t.Columns.Select(c => c.Name.ToLowerInvariant())), StringComparer.Ordinal),
        StringComparer.Ordinal);
    var output = sql;
    foreach (var span in ConditionalColumnSpans(sql, DropColumnIfExistsHead).Reverse())
    {
      var existing = SqliteTableColumns(db, span.Table);
      if (existing.Count == 0)
      {
        if (declared.TryGetValue(span.Table.ToLowerInvariant(), out var own) && !own.Contains(span.Column.ToLowerInvariant()))
          output = output[..span.From] + output[span.To..];
        continue;
      }
      bool has = existing.Any(c => c.Equals(span.Column, StringComparison.OrdinalIgnoreCase));
      if (!has) output = output[..span.From] + output[span.To..];
    }
    return output;
  }

  static Dictionary<string, string> TableOwners(IReadOnlyList<string> files, IReadOnlyDictionary<string, string> sources)
  {
    Dictionary<string, string> owners = new(StringComparer.Ordinal);
    foreach (var file in files)
    {
      foreach (var item in DeclaredTables(sources[file]))
      {
        var key = item.Table.ToLowerInvariant();
        owners.TryAdd(key, file);
      }
    }
    return owners;
  }

  static bool AddableColumn(string definition)
  {
    var def = Regex.Replace(Regex.Replace(definition, @"--[^\n]*", ""), @"'(?:[^']|'')*'", "''");
    return !Regex.IsMatch(def, @"\bNOT\s+NULL\b", RegexOptions.IgnoreCase) ||
           Regex.IsMatch(def, @"\bDEFAULT\b", RegexOptions.IgnoreCase);
  }

  static async Task AddMissingColumns(
    SqliteConnection db,
    string sql,
    string file,
    IReadOnlyDictionary<string, string> owners,
    AnalyticsApi? analytics,
    ILogSink? logger)
  {
    foreach (var table in DeclaredTables(sql))
    {
      var existing = SqliteTableColumns(db, table.Table);
      if (existing.Count == 0) continue;
      var have = new HashSet<string>(existing.Select(c => c.ToLowerInvariant()), StringComparer.Ordinal);
      if (owners.TryGetValue(table.Table.ToLowerInvariant(), out var owner) && owner != file)
      {
        var missing = table.Columns.Where(c => !have.Contains(c.Name.ToLowerInvariant())).Select(c => c.Name).ToArray();
        if (missing.Length > 0)
        {
          logger?.Write(
            Severity.Warn,
            $"⚠ {file}: CREATE TABLE IF NOT EXISTS \"{table.Table}\" is a no-op — {owner} creates it, so " +
            $"{string.Join(", ", missing)} {(missing.Length == 1 ? "is" : "are")} not added; " +
            "add columns with ALTER TABLE … ADD COLUMN in a new migration");
        }
        continue;
      }
      foreach (var column in table.Columns)
      {
        if (have.Contains(column.Name.ToLowerInvariant())) continue;
        if (!AddableColumn(column.Definition))
        {
          logger?.Write(
            Severity.Warn,
            $"⚠ {file}: {table.Table}.{column.Name} is NOT NULL with no DEFAULT, and SQLite cannot add " +
            "a NOT NULL column with no default to a table that already exists; add it in a new " +
            "migration file (ALTER TABLE … ADD COLUMN with a DEFAULT)");
          continue;
        }
        try
        {
          ExecSqliteRaw(db, $"ALTER TABLE \"{table.Table}\" ADD COLUMN {column.Definition}");
        }
        catch (Exception err)
        {
          await ReportFailure(analytics, SqlDialect.Sqlite, "reconcileColumn", err);
          logger?.Write(
            Severity.Warn,
            $"⚠ {file}: {table.Table}.{column.Name} is in the migration but not in the database, and SQLite cannot add it in place ({err.Message}); " +
            "add it in a new migration file (ALTER TABLE … ADD COLUMN with a DEFAULT), or recreate the table");
        }
      }
    }
  }

  public static (string Begin, string Body) ParseSqliteMigrationTransaction(string sql)
  {
    var mask = MaskSqliteSql(sql);
    bool inTrigger = false;
    bool sawStatement = false;
    string begin = "BEGIN";
    int from = 0;
    int to = sql.Length;
    foreach (Match match in SqliteCommandSplit.Matches(mask))
    {
      var command = match.Value.TrimEnd(';').Trim();
      if (command.Length == 0) continue;
      if (inTrigger)
      {
        if (command.Equals("END", StringComparison.OrdinalIgnoreCase)) inTrigger = false;
        continue;
      }
      if (to < sql.Length) throw new InvalidOperationException("A migration must commit only at the end of the file.");
      if (SqliteCreateTrigger.IsMatch(command))
      {
        inTrigger = true;
      }
      else if (SqliteBeginHead.IsMatch(command))
      {
        if (sawStatement || !SqliteValidBegin.IsMatch(command))
          throw new InvalidOperationException("A migration may use one outer BEGIN/COMMIT transaction.");
        begin = command;
        from = match.Index + match.Length;
      }
      else if (SqliteEndTxHead.IsMatch(command))
      {
        if (from == 0 || !SqliteValidCommit.IsMatch(command))
          throw new InvalidOperationException("A migration may use one outer BEGIN/COMMIT transaction.");
        to = match.Index;
      }
      sawStatement = true;
    }
    if (from > 0 && to == sql.Length) throw new InvalidOperationException("Migration ended with an open SQLite transaction.");
    return (begin, sql[from..to]);
  }

  static (Dictionary<string, string?> Applied, bool Adopting) OpenSqliteLedger(SqliteConnection db)
  {
    bool had;
    using (var cmd = db.CreateCommand())
    {
      cmd.CommandText = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = @p1";
      cmd.Parameters.AddWithValue("@p1", MigrationLedger);
      had = cmd.ExecuteScalar() != null;
    }
    long others;
    using (var cmd = db.CreateCommand())
    {
      cmd.CommandText = "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'";
      others = Convert.ToInt64(cmd.ExecuteScalar() ?? 0L, CultureInfo.InvariantCulture);
    }
    ExecSqliteRaw(db, $"CREATE TABLE IF NOT EXISTS \"{MigrationLedger}\" (\"file\" TEXT PRIMARY KEY, \"applied_at\" TEXT NOT NULL, \"namespace\" TEXT)");
    var ledgerCols = SqliteTableColumns(db, MigrationLedger);
    if (!ledgerCols.Contains("namespace", StringComparer.Ordinal))
      ExecSqliteRaw(db, $"ALTER TABLE \"{MigrationLedger}\" ADD COLUMN \"namespace\" TEXT");

    Dictionary<string, string?> applied = new(StringComparer.Ordinal);
    using (var cmd = db.CreateCommand())
    {
      cmd.CommandText = $"SELECT \"file\", \"namespace\" FROM \"{MigrationLedger}\"";
      using var reader = cmd.ExecuteReader();
      while (reader.Read())
      {
        applied[reader.GetString(0)] = reader.IsDBNull(1) ? null : reader.GetString(1);
      }
    }
    return (applied, !had && others > 0);
  }

  static void RecordSqliteMigration(SqliteConnection db, string file, string ns)
  {
    using var cmd = db.CreateCommand();
    cmd.CommandText = $"INSERT OR IGNORE INTO \"{MigrationLedger}\" (\"file\", \"applied_at\", \"namespace\") VALUES (@p1, @p2, @p3)";
    cmd.Parameters.AddWithValue("@p1", file);
    cmd.Parameters.AddWithValue("@p2", DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
    cmd.Parameters.AddWithValue("@p3", ns);
    cmd.ExecuteNonQuery();
  }

  static void AdoptLegacySqliteKey(
    SqliteConnection db,
    Dictionary<string, string?> applied,
    string file,
    string key,
    string ns,
    MigrationOptions options)
  {
    if (!applied.TryGetValue(file, out var recordedNs) || recordedNs != null) return;
    if (key == file && options.LegacyDirectories is null) return;
    if (options.LegacyDirectories is null ||
        options.LegacyDirectories.Any(directory => File.Exists(Path.Combine(directory, file))))
    {
      throw new InvalidOperationException(
        $"Ambiguous legacy migration {file}: the ledger has no source directory. " +
        "Confirm which SQL file was applied, then assign that row its matching file identity " +
        "and namespace before retrying. No SQL from this file was run.");
    }
    using (var cmd = db.CreateCommand())
    {
      cmd.CommandText = $"UPDATE \"{MigrationLedger}\" SET \"file\" = @p1, \"namespace\" = @p2 WHERE \"file\" = @p3";
      cmd.Parameters.AddWithValue("@p1", key);
      cmd.Parameters.AddWithValue("@p2", ns);
      cmd.Parameters.AddWithValue("@p3", file);
      cmd.ExecuteNonQuery();
    }
    applied.Remove(file);
    applied[key] = ns;
  }

  // --- SQLite Migrator ---

  public static Func<Task> CreateSqliteMigrator(
    string migrationsDir,
    MigrationOptions? options = null,
    string? databasePath = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var opts = options ?? new MigrationOptions();
    var ns = opts.Namespace ?? "";
    return async () =>
    {
      var fromEnv = databasePath == null;
      var target = databasePath ?? ConfiguredSqlitePath(env);
      OpenedSqlite opened;
      try { opened = OpenSqlite(target, fromEnv); }
      catch (Exception err)
      {
        await ReportFailure(analytics, SqlDialect.Sqlite, "connect", err);
        throw;
      }
      var db = opened.Db;
      try
      {
        if (IsSqliteInTransaction(db))
          throw new InvalidOperationException("Run SQLite migrations outside an open transaction.");

        var sqlFiles = Directory.Exists(migrationsDir)
          ? Directory.GetFiles(migrationsDir, "*.sql").Select(Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal).ToArray()
          : [];
        if (sqlFiles.Length == 0) return;

        List<(string File, string Message, Exception Error)> failures = [];
        var (applied, adopting) = OpenSqliteLedger(db);
        var sources = sqlFiles.ToDictionary(f => f, f => File.ReadAllText(Path.Combine(migrationsDir, f)), StringComparer.Ordinal);
        var owners = TableOwners(sqlFiles, sources);

        foreach (var file in sqlFiles)
        {
          var key = ns.Length > 0 ? $"{ns}/{file}" : file;
          if (!applied.ContainsKey(key) || key == file)
            AdoptLegacySqliteKey(db, applied, file, key, ns, opts);

          var sql = TranslateDdlToSqlite(DropSatisfiedAddColumns(db, DropSatisfiedDropColumns(db, sources[file])));
          if (applied.ContainsKey(key))
          {
            await AddMissingColumns(db, sql, file, owners, analytics, logger);
            continue;
          }

          try
          {
            var (begin, body) = ParseSqliteMigrationTransaction(sql);
            ExecSqliteRaw(db, begin);
            if (!string.IsNullOrWhiteSpace(body)) ExecSqliteRaw(db, body);
            RecordSqliteMigration(db, key, ns);
            ExecSqliteRaw(db, "COMMIT");
            applied[key] = ns;
            await AddMissingColumns(db, sql, file, owners, analytics, logger);
          }
          catch (Exception err)
          {
            await ReportFailure(analytics, SqlDialect.Sqlite, "migrate", err);
            if (IsSqliteInTransaction(db))
            {
              try { ExecSqliteRaw(db, "ROLLBACK"); }
              catch (Exception rbErr)
              {
                await ReportFailure(analytics, SqlDialect.Sqlite, "rollback", rbErr);
                throw;
              }
            }
            if (IsIdempotentSqliteError(err))
            {
              if (adopting)
              {
                RecordSqliteMigration(db, key, ns);
                applied[key] = ns;
                logger?.Write(Severity.Warn, $"⚠ {file}: {err.Message} (applied before; now recorded)");
              }
              else
              {
                logger?.Write(
                  Severity.Warn,
                  $"⚠ {file}: {err.Message} — nothing in this file was applied; an object it creates " +
                  "already exists, so remove that statement or move the rest to a new migration file");
              }
              await AddMissingColumns(db, sql, file, owners, analytics, logger);
            }
            else
            {
              logger?.Write(Severity.Error, $"✗ {file}: {err.Message}");
              failures.Add((file, err.Message, err));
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
      catch (Exception err)
      {
        if (err is not AggregateException) await ReportFailure(analytics, SqlDialect.Sqlite, "migrate", err);
        throw;
      }
      finally
      {
        try { opened.Release(); }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.Sqlite, "close", err); }
      }
    };
  }

  // --- MySQL Migrator ---

  public static Func<Task> CreateMysqlMigrator(
    string migrationsDir,
    MigrationOptions? options = null,
    string? connectionString = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var ns = options?.Namespace;
    return async () =>
    {
      var readEnv = env ?? Environment.GetEnvironmentVariable;
      MySqlConnectionStringBuilder builder;
      if (!string.IsNullOrEmpty(connectionString))
      {
        builder = ParseMysqlConnectionString(connectionString);
      }
      else if (readEnv("MYSQL_URL") is { Length: > 0 } url)
      {
        builder = ParseMysqlConnectionString(url);
      }
      else
      {
        builder = new MySqlConnectionStringBuilder
        {
          Server = readEnv("MYSQL_HOST") ?? "localhost",
          Port = uint.TryParse(readEnv("MYSQL_PORT"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var port) ? port : 3306,
          UserID = readEnv("MYSQL_USER") ?? "root",
          Password = readEnv("MYSQL_PASSWORD") ?? "",
          Database = readEnv("MYSQL_DATABASE") ?? ""
        };
      }

      var targetDb = builder.Database;
      if (!string.IsNullOrEmpty(targetDb))
      {
        try
        {
          var adminBuilder = new MySqlConnectionStringBuilder(builder.ConnectionString) { Database = "", Pooling = false };
          await using var admin = new MySqlConnection(adminBuilder.ConnectionString);
          try { await admin.OpenAsync(); }
          catch (Exception err) { await ReportFailure(analytics, SqlDialect.MySql, "connect", err); throw; }
          await using var cmd = admin.CreateCommand();
          cmd.CommandText = $"CREATE DATABASE IF NOT EXISTS {EscapeMysqlIdentifier(targetDb)}";
          try { await cmd.ExecuteNonQueryAsync(); }
          catch (Exception err) { await ReportFailure(analytics, SqlDialect.MySql, "migrate", err); throw; }
        }
        catch (Exception err)
        {
          logger?.Write(Severity.Warn, $"⚠ Could not auto-create database: {err.Message}");
        }
      }

      var runBuilder = new MySqlConnectionStringBuilder(builder.ConnectionString)
      {
        AllowUserVariables = true,
        Pooling = false
      };
      await using var connection = new MySqlConnection(runBuilder.ConnectionString);
      try { await connection.OpenAsync(); }
      catch (Exception err) { await ReportFailure(analytics, SqlDialect.MySql, "connect", err); throw; }

      async Task Exec(string text, params object?[] parameters)
      {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = text;
        for (int i = 0; i < parameters.Length; i++) cmd.Parameters.AddWithValue("@p" + (i + 1), parameters[i] ?? DBNull.Value);
        try { await cmd.ExecuteNonQueryAsync(); }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.MySql, "migrate", err); throw; }
      }

      await Exec("SET SESSION sql_mode=CONCAT(@@sql_mode, ',ANSI_QUOTES')");
      await Exec("SET FOREIGN_KEY_CHECKS=0");

      var sqlFiles = Directory.Exists(migrationsDir)
        ? Directory.GetFiles(migrationsDir, "*.sql").Select(Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal).ToArray()
        : [];
      if (sqlFiles.Length == 0) return;

      async Task<long> CountTables(string sql, params object?[] parameters)
      {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        for (int i = 0; i < parameters.Length; i++) cmd.Parameters.AddWithValue("@p" + (i + 1), parameters[i] ?? DBNull.Value);
        try { return Convert.ToInt64(await cmd.ExecuteScalarAsync() ?? 0L, CultureInfo.InvariantCulture); }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.MySql, "migrate", err); throw; }
      }

      const string tablesQuery = "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()";
      var had = await CountTables($"{tablesQuery} AND table_name = @p1", MigrationLedger);
      var others = await CountTables(tablesQuery);
      await Exec($"CREATE TABLE IF NOT EXISTS \"{MigrationLedger}\" (\"file\" VARCHAR(255) PRIMARY KEY, \"applied_at\" VARCHAR(40) NOT NULL)");

      HashSet<string> applied = new(StringComparer.Ordinal);
      await using (var selectCmd = connection.CreateCommand())
      {
        selectCmd.CommandText = $"SELECT \"file\" FROM \"{MigrationLedger}\"";
        try
        {
          await using var reader = await selectCmd.ExecuteReaderAsync();
          while (await reader.ReadAsync()) applied.Add(reader.GetString(0));
        }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.MySql, "migrate", err); throw; }
      }
      bool adopting = had == 0 && others > 0;

      async Task Record(string fileKey) =>
        await Exec(
          $"INSERT IGNORE INTO \"{MigrationLedger}\" (\"file\", \"applied_at\") VALUES (@p1, @p2)",
          fileKey,
          DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));

      List<(string File, string Message, Exception Error)> failures = [];
      foreach (var file in sqlFiles)
      {
        var key = !string.IsNullOrEmpty(ns) ? $"{ns}/{file}" : file;
        if (applied.Contains(key)) continue;

        var raw = File.ReadAllText(Path.Combine(migrationsDir, file));
        var (body, addColumns) = SplitAddColumnIfNotExists(raw);
        // Deliberately outside try/catch so UnsupportedSqlFeatureError aborts immediately.
        var sql = TranslateDdlToMysql(body, file);
        try
        {
          if (!string.IsNullOrWhiteSpace(sql)) await Exec(sql);
          foreach (var statement in addColumns)
          {
            try { await Exec(TranslateDdlToMysql(statement, file)); }
            catch (Exception err) when (IsIdempotentMysqlError(err)) { }
          }
          await Record(key);
          applied.Add(key);
        }
        catch (Exception err)
        {
          if (IsIdempotentMysqlError(err))
          {
            if (adopting)
            {
              await Record(key);
              applied.Add(key);
              logger?.Write(Severity.Warn, $"⚠ {file}: {err.Message} (applied before; now recorded)");
            }
            else
            {
              logger?.Write(
                Severity.Warn,
                $"⚠ {file}: {err.Message} — the statements after this one did NOT run; move them to a new migration file");
            }
          }
          else
          {
            logger?.Write(Severity.Error, $"✗ {file}: {err.Message}");
            failures.Add((file, err.Message, err));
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
    };
  }

  // --- PostgreSQL Migrator ---

  public static Func<Task> CreatePostgresMigrator(
    string migrationsDir,
    MigrationOptions? options = null,
    string? connectionString = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var ns = options?.Namespace;
    return async () =>
    {
      var readEnv = env ?? Environment.GetEnvironmentVariable;
      var databaseUrl = connectionString ?? readEnv("DATABASE_URL") ?? "postgres://localhost:5432/myapp";
      var ssl = PostgresSsl.DeriveSsl(databaseUrl, readEnv, logger);
      var caPath = readEnv("PGSSLROOTCERT");
      var dbName = PostgresSsl.DeriveDbName(databaseUrl);

      // Step 1: auto-create target database via admin 'postgres' connection.
      try
      {
        var adminConnStr = PostgresSsl.BuildAdminConnectionString(databaseUrl, ssl, caPath);
        await using var admin = new NpgsqlConnection(adminConnStr);
        try { await admin.OpenAsync(); }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "connect", err); throw; }
        bool exists;
        await using (var checkCmd = admin.CreateCommand())
        {
          checkCmd.CommandText = "SELECT 1 FROM pg_database WHERE datname = $1";
          checkCmd.Parameters.AddWithValue(dbName);
          try { exists = await checkCmd.ExecuteScalarAsync() != null; }
          catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "migrate", err); throw; }
        }
        if (!exists)
        {
          await using var createCmd = admin.CreateCommand();
          createCmd.CommandText = $"CREATE DATABASE \"{dbName.Replace("\"", "\"\"", StringComparison.Ordinal)}\"";
          try { await createCmd.ExecuteNonQueryAsync(); }
          catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "migrate", err); throw; }
        }
      }
      catch (Exception err)
      {
        logger?.Write(Severity.Warn, $"⚠ Could not auto-create database: {err.Message}");
      }

      // Step 2: run migrations.
      var targetBuilder = PostgresSsl.BuildConnectionStringBuilder(databaseUrl, ssl, caPath);
      targetBuilder.Pooling = false;
      await using var client = new NpgsqlConnection(targetBuilder.ConnectionString);
      try
      {
        await client.OpenAsync();
      }
      catch (Exception err)
      {
        await ReportFailure(analytics, SqlDialect.PostgreSql, "connect", err);
        logger?.Write(Severity.Error, $"✗ Could not connect to database: {err.Message}");
        logger?.Write(Severity.Error, $"  Check {PostgresSsl.FormatSafeTarget(databaseUrl)} in .env");
        throw;
      }

      var sqlFiles = Directory.Exists(migrationsDir)
        ? Directory.GetFiles(migrationsDir, "*.sql").Select(Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal).ToArray()
        : [];
      if (sqlFiles.Length == 0) return;

      async Task<object?> Scalar(string sql, params object?[] parameters)
      {
        await using var cmd = client.CreateCommand();
        cmd.CommandText = sql;
        foreach (var p in parameters) cmd.Parameters.AddWithValue(p ?? DBNull.Value);
        try { return await cmd.ExecuteScalarAsync(); }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "migrate", err); throw; }
      }

      async Task Exec(string sql, NpgsqlTransaction? tx = null, params object?[] parameters)
      {
        await using var cmd = client.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        foreach (var p in parameters) cmd.Parameters.AddWithValue(p ?? DBNull.Value);
        try { await cmd.ExecuteNonQueryAsync(); }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "migrate", err); throw; }
      }

      var had = await Scalar("SELECT to_regclass($1)::text AS t", $"\"{MigrationLedger}\"");
      var others = Convert.ToInt64(
        await Scalar("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'") ?? 0L,
        CultureInfo.InvariantCulture);
      await Exec($"CREATE TABLE IF NOT EXISTS \"{MigrationLedger}\" (\"file\" TEXT PRIMARY KEY, \"applied_at\" TIMESTAMPTZ NOT NULL DEFAULT now())");

      HashSet<string> applied = new(StringComparer.Ordinal);
      await using (var selectCmd = client.CreateCommand())
      {
        selectCmd.CommandText = $"SELECT \"file\" FROM \"{MigrationLedger}\"";
        try
        {
          await using var reader = await selectCmd.ExecuteReaderAsync();
          while (await reader.ReadAsync()) applied.Add(reader.GetString(0));
        }
        catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "migrate", err); throw; }
      }
      bool adopting = (had is null or DBNull) && others > 0;

      async Task Record(string fileKey, NpgsqlTransaction? tx = null) =>
        await Exec($"INSERT INTO \"{MigrationLedger}\" (\"file\") VALUES ($1) ON CONFLICT DO NOTHING", tx, fileKey);

      List<(string File, string Message, Exception Error)> failures = [];
      foreach (var file in sqlFiles)
      {
        var key = !string.IsNullOrEmpty(ns) ? $"{ns}/{file}" : file;
        if (applied.Contains(key)) continue;

        var sql = File.ReadAllText(Path.Combine(migrationsDir, file));
        var masked = MaskSqliteSql(sql);
        bool manualTx = Regex.IsMatch(masked.TrimStart(), @"^BEGIN\b", RegexOptions.IgnoreCase) ||
                        Regex.IsMatch(masked, @"\bCONCURRENTLY\b", RegexOptions.IgnoreCase);
        try
        {
          if (manualTx)
          {
            await Exec(sql);
            await Record(key);
          }
          else
          {
            await using var tx = await client.BeginTransactionAsync();
            await Exec(sql, tx);
            await Record(key, tx);
            await tx.CommitAsync();
          }
          applied.Add(key);
        }
        catch (Exception err)
        {
          if (IsIdempotentPostgresError(err))
          {
            if (adopting)
            {
              await Record(key);
              applied.Add(key);
              logger?.Write(Severity.Warn, $"⚠ {file}: {err.Message} (applied before; now recorded)");
            }
            else
            {
              logger?.Write(
                Severity.Warn,
                $"⚠ {file}: {err.Message} — nothing in this file was applied; an object it creates " +
                "already exists, so remove that statement or move the rest to a new migration file");
            }
          }
          else
          {
            logger?.Write(Severity.Error, $"✗ {file}: {err.Message}");
            failures.Add((file, err.Message, err));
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
    };
  }

  public static Func<Task> CreateMigrator(
    SqlDialect dialect,
    string migrationsDir,
    MigrationOptions? options = null,
    string? connection = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null) => dialect switch
    {
      SqlDialect.MySql => CreateMysqlMigrator(migrationsDir, options, connection, env, analytics, logger),
      SqlDialect.PostgreSql => CreatePostgresMigrator(migrationsDir, options, connection, env, analytics, logger),
      SqlDialect.Sqlite => CreateSqliteMigrator(migrationsDir, options, connection, env, analytics, logger),
      _ => throw new ArgumentOutOfRangeException(nameof(dialect))
    };

  // --- PostgreSQL setup (__setup__/*.sql) ---

  public static async Task RunPostgresSetupSql(
    NpgsqlConnection client,
    string sqlFilename,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    var sql = File.ReadAllText(sqlFilename)
      .Replace("molecule-database", readEnv("PGDATABASE") is { Length: > 0 } db ? db : "molecule-database", StringComparison.Ordinal)
      .Replace("molecule-user", readEnv("PGUSER") is { Length: > 0 } user ? user : "molecule-user", StringComparison.Ordinal)
      .Replace("molecule-password", readEnv("PGPASSWORD") is { Length: > 0 } pass ? pass : "molecule-password", StringComparison.Ordinal);

    try
    {
      await using var cmd = client.CreateCommand();
      cmd.CommandText = sql;
      await cmd.ExecuteNonQueryAsync();
      logger?.Write(Severity.Info, $"Successfully executed {Path.GetFileName(sqlFilename)}.");
    }
    catch (Exception error)
    {
      await ReportFailure(analytics, SqlDialect.PostgreSql, "setup", error);
      logger?.Write(Severity.Error, $"Error executing {Path.GetFileName(sqlFilename)}:", error);
      throw;
    }
  }

  public static async Task SetupPostgres(
    string basePath,
    string? connectionString = null,
    Func<string, string?>? env = null,
    AnalyticsApi? analytics = null,
    ILogSink? logger = null)
  {
    var readEnv = env ?? Environment.GetEnvironmentVariable;
    var files = Directory.Exists(basePath)
      ? Directory.GetDirectories(basePath, "__setup__", SearchOption.AllDirectories)
        .SelectMany(d => Directory.GetFiles(d, "*.sql"))
        .Order(StringComparer.Ordinal)
        .ToArray()
      : [];

    var url = connectionString ?? readEnv("DATABASE_URL");
    var builder = string.IsNullOrEmpty(url)
      ? new NpgsqlConnectionStringBuilder()
      : PostgresSsl.BuildConnectionStringBuilder(url, PostgresSsl.DeriveSsl(url, readEnv, logger), readEnv("PGSSLROOTCERT"));
    builder.Pooling = false;

    await using var client = new NpgsqlConnection(builder.ConnectionString);
    try { await client.OpenAsync(); }
    catch (Exception err) { await ReportFailure(analytics, SqlDialect.PostgreSql, "connect", err); throw; }

    List<string> failures = [];
    foreach (var file in files)
    {
      try { await RunPostgresSetupSql(client, file, readEnv, analytics, logger); }
      catch (Exception error) { failures.Add($"{Path.GetFileName(file)}: {error.Message}"); }
    }
    if (failures.Count > 0)
    {
      throw new InvalidOperationException(
        $"setup() failed — {failures.Count} SQL file(s) errored; the database is left partially provisioned:\n" +
        string.Join("\n", failures.Select(f => $"  - {f}")));
    }
  }
}
