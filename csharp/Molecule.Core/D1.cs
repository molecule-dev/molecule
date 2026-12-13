using System.Numerics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record D1Response(JsonArray? Results = null, long Changes = 0);
public delegate Task<D1Response> D1Binding(string statement, object?[] parameters);
public sealed class D1Pool : ISqlPool, ISqlConnection
{
  public static readonly IReadOnlyDictionary<string, SqlCapability> SqlCapabilities = new Dictionary<string, SqlCapability>
  {
    ["fk-referential-action"] = new(
      "native",
      "D1 runs SQLite, whose engine enforces the action; D1 schema is applied out of band with `wrangler d1 migrations apply`, so the bond itself sets no pragma."),
    ["partial-index"] = new(
      "native",
      "D1 runs SQLite and supports partial indexes; the statement applies as written."),
    ["unique-partial-index"] = new(
      "native",
      "D1 runs SQLite and supports UNIQUE partial indexes; only rows matching the predicate are constrained.")
  };

  readonly D1Binding bind;
  readonly Action<string>? failure;
  readonly AnalyticsApi? analytics;
  public D1Pool(D1Binding? binding, Action<string>? trackFailure = null, AnalyticsApi? analytics = null)
  {
    bind = binding ?? throw new ArgumentException("D1 provider: `database` must be a D1 binding (e.g. env.DB). Bindings arrive per-invocation on `env` — pass it in when wiring the bond.");
    failure = trackFailure;
    this.analytics = analytics;
  }
  public Task<ISqlConnection> Connect() => Task.FromResult<ISqlConnection>(this);
  public Task End() => Task.CompletedTask;
  public ValueTask DisposeAsync() => ValueTask.CompletedTask;
  public static object? CoerceParam(object? value) => value switch
  {
    null => null,
    bool b => b ? 1 : 0,
    DateTimeOffset v => WireFormat.Iso(v),
    DateTime v => WireFormat.Iso(v.Kind == DateTimeKind.Local ? v.ToUniversalTime() : new DateTimeOffset(DateTime.SpecifyKind(v, DateTimeKind.Utc))),
    JsonElement e => e.ValueKind switch
    {
      JsonValueKind.True => 1,
      JsonValueKind.False => 0,
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.String => e.GetString(),
      JsonValueKind.Number => e.TryGetInt64(out var n) ? n : e.GetDouble(),
      _ => JsonSerializer.Serialize(e, WireFormat.Compact)
    },
    JsonValue v => v.GetValueKind() switch
    {
      JsonValueKind.True => 1,
      JsonValueKind.False => 0,
      JsonValueKind.Null or JsonValueKind.Undefined => null,
      JsonValueKind.String => v.GetValue<string>(),
      JsonValueKind.Number => v.TryGetValue<long>(out var n) ? n : v.GetValue<double>(),
      _ => v.ToJsonString(WireFormat.Compact)
    },
    JsonNode n => n.ToJsonString(WireFormat.Compact),
    string or byte[] or int or double or decimal or float or long or uint or ulong or short or byte or sbyte or ushort or BigInteger => value,
    _ => JsonSerializer.Serialize(value, WireFormat.Compact)
  };
  static readonly Regex Token = new("""['"`]|\[(?!\])|--|/\*|(?<![a-zA-Z0-9_$\u0080-\uFFFF])\$(?:[a-zA-Z_\u0080-\uFFFF][a-zA-Z0-9_\u0080-\uFFFF]*)?\$""", RegexOptions.CultureInvariant);
  static readonly Regex Placeholder = new(@"(?<![a-zA-Z0-9_$\u0080-\uFFFF])\$([0-9]+)", RegexOptions.CultureInvariant);
  static readonly Regex SqliteCode = new(@"^SQLITE_[A-Z0-9_]+$", RegexOptions.CultureInvariant);
  public static (string Text, object?[] Values) ConvertPlaceholders(string sql, object?[] values)
  {
    List<int> named = []; bool question = false;
    StringBuilder output = new();
    void Code(string code)
    {
      question |= code.Contains('?');
      output.Append(Placeholder.Replace(code, m => { named.Add(int.Parse(m.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture)); return "?"; }));
    }
    int start = 0;
    while (Token.Match(sql, start) is { Success: true } token)
    {
      Code(sql[start..token.Index]);
      var delimiter = token.Value;
      int end = token.Index + token.Length;
      if (delimiter == "--")
      {
        int newline = sql.IndexOf('\n', end); end = newline < 0 ? sql.Length : newline;
      }
      else if (delimiter == "/*" || delimiter == "[" || delimiter.StartsWith('$'))
      {
        var close = delimiter switch { "/*" => "*/", "[" => "]", _ => delimiter };
        int i = sql.IndexOf(close, end, StringComparison.Ordinal); end = i < 0 ? sql.Length : i + close.Length;
      }
      else
      {
        bool escaped = delimiter == "'" && token.Index >= 1 && sql[token.Index - 1] is 'E' or 'e' && (token.Index == 1 || !Regex.IsMatch(sql[token.Index - 2].ToString(), @"[a-zA-Z0-9_$\u0080-\uFFFF]"));
        while (end < sql.Length)
        {
          if (escaped && sql[end] == '\\') { end = Math.Min(sql.Length, end + 2); continue; }
          if (sql[end++] != delimiter[0]) continue;
          if (end == sql.Length || sql[end] != delimiter[0]) break;
          end++;
        }
      }
      output.Append(sql[token.Index..end]); start = end;
    }
    Code(sql[start..]);
    if (named.Count != 0 && question) throw new ArgumentException("Use either $N or ? placeholders in one statement.");
    if (values.Length == 0) return (output.ToString(), []);
    if (named.Count == 0) return (sql, question ? values.Select(CoerceParam).ToArray() : []);
    var missing = named.Where(n => n < 1 || n > values.Length).Distinct().Order().ToArray();
    if (missing.Length > 0)
    {
      string because = missing[0] < 1 ? "placeholders are $1-based" : "every $N placeholder needs a matching value";
      throw new ArgumentException($"bind message supplies {values.Length} parameters, but the SQL names {string.Join(", ", missing.Select(n => "$" + n))} with no value — {because}. SQL: {sql}");
    }
    int max = named.Max();
    if (max < values.Length)
    {
      var list = string.Join(", ", Enumerable.Range(max + 1, values.Length - max).Select(x => "value " + x));
      throw new ArgumentException($"bind message supplies {values.Length} parameters, but the statement requires only {max} — {list} {(values.Length - max == 1 ? "has" : "have")} no $N placeholder. SQL: {sql}");
    }
    return (output.ToString(), named.Select(n => CoerceParam(values[n - 1])).ToArray());
  }
  public async Task<SqlResult> Query(string text, params object?[] values)
  {
    var converted = ConvertPlaceholders(text, values);
    try
    {
      var response = await bind(converted.Text, converted.Values);
      var rows = response.Results ?? new();
      return new(rows, rows.Count > 0 ? rows.Count : response.Changes);
    }
    catch (Exception e)
    {
      var code = e.Data["code"] is string raw && SqliteCode.IsMatch(raw) ? raw : "D1Error";
      failure?.Invoke(code);
      if (analytics != null) await analytics.TrackBondFailure("database-d1", "query", new { name = code });
      if (e.Data["sql"] is string { Length: > 0 }) throw;
      string statement = Regex.Replace(converted.Text, @"\s+", " ").Trim();
      var error = new InvalidOperationException(e.Message + " — in: " + statement[..Math.Min(200, statement.Length)], e);
      error.Data["sql"] = converted.Text;
      if (e.Data["code"] is { } originalCode) error.Data["code"] = originalCode;
      throw error;
    }
  }
}
