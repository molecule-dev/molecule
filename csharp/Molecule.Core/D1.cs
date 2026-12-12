using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record D1Response(JsonArray? Results = null, long Changes = 0);
public delegate Task<D1Response> D1Binding(string statement, object?[] parameters);
public sealed class D1Pool : ISqlPool, ISqlConnection
{
  readonly D1Binding bind;
  readonly Action<string>? failure;
  public D1Pool(D1Binding? binding, Action<string>? trackFailure = null)
  {
    bind = binding ?? throw new ArgumentException("D1 provider: `database` must be a D1 binding (e.g. env.DB). Bindings arrive per-invocation on `env` — pass it in when wiring the bond.");
    failure = trackFailure;
  }
  public Task<ISqlConnection> Connect() => Task.FromResult<ISqlConnection>(this);
  public Task End() => Task.CompletedTask;
  public ValueTask DisposeAsync() => ValueTask.CompletedTask;
  static object? Coerce(object? value) => value switch
  {
    null => null,
    bool b => b ? 1 : 0,
    DateTimeOffset v => AxiomIngester.Iso(v),
    DateTime v => AxiomIngester.Iso(v.ToUniversalTime()),
    JsonElement e => e.ValueKind switch { JsonValueKind.True => 1, JsonValueKind.False => 0, JsonValueKind.Null => null, JsonValueKind.String => e.GetString(), JsonValueKind.Number => e, _ => JsonSerializer.Serialize(e, AxiomIngester.Compact) },
    string or byte[] or int or double or decimal or float or long or uint or ulong or short or byte or sbyte or ushort => value,
    _ => JsonSerializer.Serialize(value, AxiomIngester.Compact)
  };
  static readonly Regex Token = new("""['"`]|\[(?!\])|--|/\*|(?<![a-zA-Z0-9_$\u0080-\uFFFF])\$(?:[a-zA-Z_\u0080-\uFFFF][a-zA-Z0-9_\u0080-\uFFFF]*)?\$""", RegexOptions.CultureInvariant);
  static readonly Regex Placeholder = new(@"(?<![a-zA-Z0-9_$\u0080-\uFFFF])\$([0-9]+)");
  static (string Text, object?[] Values) Convert(string sql, object?[] values)
  {
    List<int> named = []; bool question = false;
    StringBuilder output = new();
    void Code(string code)
    {
      question |= code.Contains('?');
      output.Append(Placeholder.Replace(code, m => { named.Add(int.Parse(m.Groups[1].Value)); return "?"; }));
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
    if (named.Count == 0) return (sql, question ? values.Select(Coerce).ToArray() : []);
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
    return (output.ToString(), named.Select(n => Coerce(values[n - 1])).ToArray());
  }
  public async Task<SqlResult> Query(string text, params object?[] values)
  {
    var converted = Convert(text, values);
    try
    {
      var response = await bind(converted.Text, converted.Values);
      var rows = response.Results ?? new();
      return new(rows, rows.Count > 0 ? rows.Count : response.Changes);
    }
    catch (Exception e)
    {
      failure?.Invoke(e.Data["code"] is string code && Regex.IsMatch(code, @"^SQLITE_[A-Z0-9_]+$") ? code : "D1Error");
      if (e.Data.Contains("sql")) throw;
      string statement = Regex.Replace(converted.Text, @"\s+", " ").Trim();
      var error = new InvalidOperationException(e.Message + " — in: " + statement[..Math.Min(200, statement.Length)], e);
      error.Data["sql"] = converted.Text; throw error;
    }
  }
}
