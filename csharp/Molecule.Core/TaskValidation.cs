using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class TaskValidation
{
  readonly List<ValidationIssue> issues = [];
  void Fail(string key, string code, string message) => issues.Add(new(key, message, code));
  void Type(string key, string expected, string actual) => Fail(key, "invalid_type", $"Invalid input: expected {expected}, received {actual}");
  static string Kind(JsonNode? n) => n?.GetValueKind() switch
  {
    JsonValueKind.True or JsonValueKind.False => "boolean",
    null => "null",
    var kind => kind.Value.ToString().ToLowerInvariant()
  };
  JsonObject Result(JsonObject data) => issues.Count == 0 ? data : throw new SchemaException([.. issues]);
  bool Field(JsonObject data, string key, string type, bool optional = true, bool nullable = false, string prefix = "")
  {
    if (!data.TryGetPropertyValue(key, out var node))
    {
      if (!optional) Type(prefix + key, type, "undefined");
      return false;
    }
    if (node == null && nullable) return false;
    if (Kind(node) == type) return true;
    Type(prefix + key, type, Kind(node)); return false;
  }
  void Id(JsonObject data, string key, string prefix = "", bool required = false)
  {
    if (!Field(data, key, "string", !required, !required, prefix)) return;
    try { ValidationMiddleware.IdParamSchema(new JsonObject { ["id"] = data[key]!.DeepClone() }); }
    catch (SchemaException) { Fail(prefix + key, "invalid_format", "Invalid UUID"); }
  }
  void Date(JsonObject data, bool nullable)
  {
    if (!Field(data, "due_date", "string", true, nullable)) return;
    string date = data["due_date"]!.ToString();
    var valid = Regex.IsMatch(date, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}$") ?
      DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var day) && day.Year > 99 :
      DateTimeOffset.TryParse(date, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out _);
    if (!valid) Fail("due_date", "custom", "Invalid date");
  }
  void Number(JsonObject data, string key, int min, int? max, bool coerce = false)
  {
    if (!data.TryGetPropertyValue(key, out var node)) return;
    if (!coerce && !Field(data, key, "number")) return;
    var number = coerce ? ValidationMiddleware.Number(node) : node!.GetValue<double>();
    if (!double.IsFinite(number)) { Type(key, "number", number.ToString(CultureInfo.InvariantCulture)); return; }
    if (number != Math.Truncate(number)) { Type(key, "int", "number"); return; }
    if (number < min) Fail(key, "too_small", $"Too small: expected number to be >={min}");
    else if (number > (max ?? int.MaxValue)) Fail(key, "too_big", $"Too big: expected number to be <={max ?? int.MaxValue}");
    else data[key] = (int)number;
  }
  public JsonObject Query(JsonObject data)
  {
    Id(data, "parent_id");
    if (data.TryGetPropertyValue("completed", out var value))
    {
      if (value?.GetValueKind() is JsonValueKind.True or JsonValueKind.False) { }
      else if (value?.GetValueKind() == JsonValueKind.String)
      {
        switch (value.ToString().ToLowerInvariant())
        {
          case "true" or "1" or "yes" or "on" or "y" or "enabled": data["completed"] = true; break;
          case "false" or "0" or "no" or "off" or "n" or "disabled": data["completed"] = false; break;
          default: Fail("completed", "invalid_union", "Invalid input"); break;
        }
      }
      else Fail("completed", "invalid_union", "Invalid input");
    }
    Date(data, false);
    if (data.TryGetPropertyValue("filter", out var filterNode))
    {
      if (filterNode?.GetValueKind() != JsonValueKind.String || filterNode.ToString() is not ("today" or "upcoming"))
        Fail("filter", "invalid_value", "Invalid option: expected one of \"today\"|\"upcoming\"");
    }
    Number(data, "limit", 1, 500, true);
    Number(data, "offset", 0, null, true);
    return Result(data);
  }
  public JsonObject Body(JsonNode? input, bool update, bool reorder)
  {
    if (input is not JsonObject data) { Type("", "object", Kind(input)); return Result(new()); }
    if (reorder)
    {
      if (Field(data, "tasks", "array", false))
      {
        var items = data["tasks"]!.AsArray();
        if (items.Count == 0) Fail("tasks", "too_small", "Too small: expected array to have >=1 items");
        for (int i = 0; i < items.Count; i++)
        {
          if (items[i] is not JsonObject row) { Type($"tasks.{i}", "object", Kind(items[i])); continue; }
          Id(row, "id", $"tasks.{i}.", true);
          Field(row, "position", "number", false, false, $"tasks.{i}.");
        }
      }
      return Result(data);
    }
    if (Field(data, "title", "string", update))
    {
      int length = data["title"]!.ToString().Length;
      if (length < 1) Fail("title", "too_small", "Too small: expected string to have >=1 characters");
      if (length > 1000) Fail("title", "too_big", "Too big: expected string to have <=1000 characters");
    }
    if (Field(data, "description", "string") && data["description"]!.ToString().Length > 10000) Fail("description", "too_big", "Too big: expected string to have <=10000 characters");
    Id(data, "parent_id");
    Number(data, "priority", 1, 4);
    Date(data, true);
    Field(data, "due_time", "string", true, true);
    Field(data, "recurrence_rule", "string", true, true);
    Field(data, "position", "number");
    if (update) Field(data, "is_completed", "boolean");
    else data.Remove("is_completed");
    return Result(data);
  }
}
