using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Npgsql;

namespace Molecule.Api;

public sealed partial class SqlStore(ISqlPool pool, SqlDialect dialect) : IDataStore
{
  [GeneratedRegex(@"\A[a-zA-Z_][a-zA-Z0-9_-]*\z", RegexOptions.CultureInvariant)]
  private static partial Regex Identifier();
  bool Mysql => dialect == SqlDialect.MySql;
  string Quote(string name)
  {
    if (!Identifier().IsMatch(name)) throw new ArgumentException($"Invalid SQL identifier: {name}");
    return Mysql ? $"`{name}`" : $"\"{name}\"";
  }
  static object? Value(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.Null or JsonValueKind.Undefined => null,
    JsonValueKind.True or JsonValueKind.False => value.GetBoolean(),
    JsonValueKind.String => value.GetString(),
    JsonValueKind.Number when value.TryGetInt64(out var n) => n,
    JsonValueKind.Number => value.GetDouble(),
    _ => value.GetRawText()
  };
  sealed class Statement(SqlDialect dialect, ISqlPool pool)
  {
    readonly List<object?> parameters = [];
    public string Add(object? value)
    {
      parameters.Add(value);
      return (dialect == SqlDialect.PostgreSql || pool is D1Pool ? "$" : "@p") + parameters.Count;
    }
    public Task<SqlResult> Run(string sql) => pool.Query(sql, parameters.ToArray());
  }
  static JsonElement Get(JsonElement parent, string key) => parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var v) ? v : default;
  string Where(Statement stmt, JsonElement conditions)
  {
    if (conditions.ValueKind == JsonValueKind.Undefined || conditions.GetArrayLength() == 0) return "";
    List<string> parts = [];
    foreach (var item in conditions.EnumerateArray())
    {
      var name = item.GetProperty("field").GetString()!;
      var field = Quote(name);
      var op = item.GetProperty("operator").GetString();
      var value = Get(item, "value");
      switch (op)
      {
        case "=" or "!=" or ">" or "<" or ">=" or "<=":
          if (value.ValueKind == JsonValueKind.Array) throw new ArgumentException($"'{op}' operator takes one value, not a list (field \"{name}\"); use 'in' for a list");
          parts.Add($"{field} {op} {stmt.Add(Value(value))}");
          break;
        case "in" or "not_in":
          if (value.ValueKind != JsonValueKind.Array) throw new ArgumentException($"'{op}' operator requires an array value (field \"{name}\")");
          var list = string.Join(", ", value.EnumerateArray().Select(v => stmt.Add(Value(v))));
          parts.Add(list.Length == 0 ? (op == "in" ? "1 = 0" : "1 = 1") : $"{field} {(op == "in" ? "IN" : "NOT IN")} ({list})");
          break;
        case "like" or "ilike":
          var pattern = value.ToString();
          if (op == "ilike") pattern = "%" + pattern.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_") + "%";
          var escape = Mysql ? "'\\\\'" : "'\\'";
          parts.Add($"LOWER({field}) LIKE LOWER({stmt.Add(pattern)}) ESCAPE {escape}");
          break;
        case "is_null" or "is_not_null": parts.Add(field + (op == "is_null" ? " IS NULL" : " IS NOT NULL")); break;
        default: throw new ArgumentException($"Invalid SQL operator: {op}. The operators are lowercase: =, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null.");
      }
    }
    return " WHERE " + string.Join(" AND ", parts);
  }
  static JsonObject? First(SqlResult result) => result.Rows.FirstOrDefault()?.AsObject();
  static bool BadUuid(PostgresException error, object id) => error.SqlState == "22P02" && error.MessageText.Contains($"invalid input syntax for type uuid: \"{id}\"", StringComparison.Ordinal);
  public async Task<JsonObject?> FindById(string table, object id)
  {
    var stmt = new Statement(dialect, pool);
    try { return First(await stmt.Run($"SELECT * FROM {Quote(table)} WHERE {Quote("id")} = {stmt.Add(id)} LIMIT 1")); }
    catch (PostgresException e) when (BadUuid(e, id)) { return null; }
  }
  public async Task<JsonObject?> FindOne(string table, JsonElement where)
  {
    var name = Quote(table);
    QueryGuards.AssertWhereConditions(where, "findOne");
    var stmt = new Statement(dialect, pool);
    return First(await stmt.Run($"SELECT * FROM {name}{Where(stmt, where)} LIMIT 1"));
  }
  static int Page(JsonElement value, int fallback, int cap)
  {
    if (!double.TryParse(value.ToString(), System.Globalization.CultureInfo.InvariantCulture, out var number) || !double.IsFinite(number)) return fallback;
    return (int)Math.Clamp(Math.Floor(number), 0, cap);
  }
  public async Task<JsonArray> FindMany(string table, JsonElement options = default)
  {
    var name = Quote(table);
    QueryGuards.AssertFindManyOptions(options);
    var stmt = new Statement(dialect, pool);
    var filter = Where(stmt, Get(options, "where"));
    var fields = Get(options, "select");
    var select = fields.ValueKind == JsonValueKind.Array ? string.Join(", ", fields.EnumerateArray().Select(f => Quote(f.GetString()!))) : "*";
    var orders = Get(options, "orderBy");
    var order = "";
    if (orders.ValueKind == JsonValueKind.Array && orders.GetArrayLength() > 0)
      order = " ORDER BY " + string.Join(", ", orders.EnumerateArray().Select(o => Quote(o.GetProperty("field").GetString()!) + (Get(o, "direction").ToString().Equals("desc", StringComparison.OrdinalIgnoreCase) ? " DESC" : " ASC")));
    var limit = Page(Get(options, "limit"), 10000, 10000);
    var offset = Page(Get(options, "offset"), 0, int.MaxValue);
    return (await stmt.Run($"SELECT {select} FROM {name}{filter}{order} LIMIT {limit} OFFSET {offset}")).Rows;
  }
  public async Task<long> Count(string table, JsonElement where = default)
  {
    var name = Quote(table);
    QueryGuards.AssertOptionalWhereConditions(where);
    var stmt = new Statement(dialect, pool);
    return long.Parse(First(await stmt.Run($"SELECT count(*) AS total FROM {name}{Where(stmt, where)}"))!["total"]!.ToString(), System.Globalization.CultureInfo.InvariantCulture);
  }
  async Task<bool> HasId(string table)
  {
    var stmt = new Statement(dialect, pool);
    var sql = dialect switch
    {
      SqlDialect.Sqlite => $"SELECT 1 FROM pragma_table_info({stmt.Add(table)}) WHERE name='id'",
      SqlDialect.PostgreSql => $"SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name={stmt.Add(table)} AND column_name='id'",
      _ => $"SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name={stmt.Add(table)} AND column_name='id'"
    };
    return First(await stmt.Run(sql)) != null;
  }
  static string Bind(Statement stmt, JsonNode? item) => stmt.Add(Value(JsonSerializer.SerializeToElement(item)));
  public async Task<MutationResult> Create(string table, JsonObject data)
  {
    var name = Quote(table);
    if (!data.ContainsKey("id") && await HasId(table))
    {
      data = data.DeepClone().AsObject();
      data.Insert(0, "id", Guid.NewGuid().ToString());
    }
    var stmt = new Statement(dialect, pool);
    var columns = string.Join(", ", data.Select(k => Quote(k.Key)));
    var parameters = string.Join(", ", data.Select(k => Bind(stmt, k.Value)));
    var result = await stmt.Run($"INSERT INTO {name} ({columns}) VALUES ({parameters})" + (Mysql ? "" : " RETURNING *"));
    var row = Mysql ? (data["id"] is { } id ? await FindById(table, id.ToString()) : null) : First(result);
    return new(row, result.RowCount ?? 0);
  }
  string Set(Statement stmt, JsonObject data) => string.Join(", ", data.Select(p => Quote(p.Key) + " = " + Bind(stmt, p.Value)));
  public async Task<MutationResult> UpdateById(string table, object id, JsonObject data)
  {
    if (data.Count == 0)
    {
      var existing = await FindById(table, id);
      return new(existing, existing == null ? 0 : 1);
    }
    var stmt = new Statement(dialect, pool);
    try
    {
      var result = await stmt.Run($"UPDATE {Quote(table)} SET {Set(stmt, data)} WHERE {Quote("id")} = {stmt.Add(id)}" + (Mysql ? "" : " RETURNING *"));
      return new(Mysql ? await FindById(table, id) : First(result), result.RowCount ?? 0);
    }
    catch (PostgresException e) when (BadUuid(e, id)) { return new(null, 0); }
  }
  public async Task<MutationResult> DeleteById(string table, object id)
  {
    var stmt = new Statement(dialect, pool);
    try { return new(null, (await stmt.Run($"DELETE FROM {Quote(table)} WHERE {Quote("id")} = {stmt.Add(id)}")).RowCount ?? 0); }
    catch (PostgresException e) when (BadUuid(e, id)) { return new(null, 0); }
  }
  public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data) => Many(table, where, data);
  public Task<MutationResult> DeleteMany(string table, JsonElement where) => Many(table, where, null);
  async Task<MutationResult> Many(string table, JsonElement where, JsonObject? data)
  {
    var op = data == null ? "delete" : "update";
    QueryGuards.AssertWhereConditions(where, op + "Many");
    if (where.GetArrayLength() == 0) throw new ArgumentException($"{op}Many requires at least one WHERE condition to prevent accidental full-table {op}s");
    var stmt = new Statement(dialect, pool);
    var sql = data == null ? $"DELETE FROM {Quote(table)}" : $"UPDATE {Quote(table)} SET {Set(stmt, data)}";
    return new(null, (await stmt.Run(sql + Where(stmt, where))).RowCount ?? 0);
  }
}
