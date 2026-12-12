using System.Text.Json;

namespace Molecule.Core;

public static class QueryGuards
{
  const string Operators = "=, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null";
  const string Label = "findMany(table, options)";
  static string Shape(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.Null => "null",
    JsonValueKind.Array => "an array",
    JsonValueKind.Object => "a non-plain object",
    JsonValueKind.True or JsonValueKind.False => "a boolean",
    _ => "a " + value.ValueKind.ToString().ToLowerInvariant()
  };
  static bool Nonempty(JsonElement value) => value.ValueKind == JsonValueKind.String && value.GetString()!.Length > 0;
  static JsonElement Field(JsonElement value, string key) => value.TryGetProperty(key, out var item) ? item : default;
  public static void AssertWhereConditions(JsonElement where, string caller) => Conditions(where, caller + "(table, where)", false);
  public static void AssertOptionalWhereConditions(JsonElement where) => Conditions(where, "count(table, where)", true);
  static void Conditions(JsonElement where, string label, bool optional)
  {
    var prefix = label + " must be an ARRAY of { field, operator, value } conditions";
    switch (where.ValueKind)
    {
      case JsonValueKind.Undefined:
        if (optional) return;
        throw new ArgumentException(label + " is required and must be an ARRAY of { field, operator, value } conditions; got undefined. Pass [] only when you mean to match every row.");
      case JsonValueKind.Array:
        var index = 0;
        foreach (var condition in where.EnumerateArray())
        {
          var at = $"{label}[{index++}]";
          if (condition.ValueKind != JsonValueKind.Object) throw new ArgumentException(at + " must be an object like { field, operator, value }; got " + Shape(condition) + ".");
          var field = Field(condition, "field");
          if (!Nonempty(field)) throw new ArgumentException(at + ".field must be a non-empty column name string; got " + Shape(field) + ".");
          var op = Field(condition, "operator");
          if (!Nonempty(op)) throw new ArgumentException(at + ".operator must be one of: " + Operators + "; got " + Shape(op) + ".");
        }
        return;
      case JsonValueKind.Object:
        var hint = where.TryGetProperty("where", out _) ? " The object has a `where` key — that is the findMany options shape. findMany takes { where: [...] }; findOne, count, updateMany and deleteMany take the condition array itself." : " It looks like a single condition or a key map. Pass an ARRAY of conditions, e.g. [{ field: 'status', operator: '=', value: 'active' }].";
        throw new ArgumentException(prefix + ", not an object." + hint);
      default: throw new ArgumentException(prefix + "; got " + Shape(where) + ".");
    }
  }
  public static void AssertFindManyOptions(JsonElement options)
  {
    if (options.ValueKind == JsonValueKind.Undefined) return;
    if (options.ValueKind == JsonValueKind.Array) throw new ArgumentException(Label + ": the second argument must be an options OBJECT like { where: [{ field, operator, value }] }, not a bare condition array. findOne and count take the condition array itself; findMany wraps it in `where` — did you mean { where: [...] }?");
    if (options.ValueKind != JsonValueKind.Object) throw new ArgumentException(Label + ": the second argument must be an object like { where: [...] } (or omitted); got " + Shape(options) + ".");
    var unknown = options.EnumerateObject().Select(p => p.Name).Where(k => k is not ("where" or "orderBy" or "limit" or "offset" or "select")).Distinct().ToList();
    if (unknown.Count > 0)
    {
      var hint = unknown.Any(k => k is "field" or "operator" or "value") ? " The object looks like a single condition: conditions go in an ARRAY under `where`, e.g. { where: [{ field, operator, value }] }." : unknown.Any(k => k is "conditions" or "filter" or "filters") ? " Filters belong under `where`: { where: [{ field, operator, value }] }." : " A filter is silently ignored unless it is under `where`; the options are where, orderBy, limit, offset and select.";
      throw new ArgumentException(Label + ": unknown option(s) " + string.Join(", ", unknown.Select(k => "\"" + k + "\"")) + "." + hint);
    }
    Conditions(Field(options, "where"), Label + ".where", true);
    if (options.TryGetProperty("orderBy", out var orders))
    {
      if (orders.ValueKind != JsonValueKind.Array) throw new ArgumentException(Label + ".orderBy must be an ARRAY of { field, direction } objects; got " + Shape(orders) + ".");
      int i = 0;
      foreach (var item in orders.EnumerateArray())
      {
        if (item.ValueKind != JsonValueKind.Object || !Nonempty(Field(item, "field"))) throw new ArgumentException(Label + $".orderBy[{i}] must be an object like " + "{ field: 'createdAt', direction: 'desc' }.");
        i++;
      }
    }
    if (options.TryGetProperty("select", out var select))
    {
      if (select.ValueKind != JsonValueKind.Array) throw new ArgumentException(Label + ".select must be an ARRAY of column names; got " + Shape(select) + ".");
      int i = 0;
      foreach (var item in select.EnumerateArray())
      {
        if (!Nonempty(item)) throw new ArgumentException(Label + $".select[{i}] must be a non-empty column name string; got " + Shape(item) + ".");
        i++;
      }
    }
  }
}
