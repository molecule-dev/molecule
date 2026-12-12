using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class DatabaseFlags(IDataStore store, string table = "feature_flags", TimeProvider? clock = null) : IFeatureFlagsProvider
{
  static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value);
  static JsonObject Flag(JsonNode row)
  {
    var flag = new JsonObject
    {
      ["name"] = row["name"]!.ToString(),
      ["enabled"] = row["enabled"]!.GetValueKind() == JsonValueKind.True || row["enabled"]!.ToString() == "1",
      ["createdAt"] = row["created_at"]!.ToString(),
      ["updatedAt"] = row["updated_at"]!.ToString()
    };
    if (row["description"] is { } desc) flag["description"] = desc.ToString();
    if (row["rules"] is { } rules) flag["rules"] = JsonNode.Parse(rules.ToString());
    if (row["percentage"] is { } percentage) flag["percentage"] = percentage.DeepClone();
    return flag;
  }
  static bool Matches(JsonElement rule, JsonElement context)
  {
    var actual = context.TryGetProperty("attributes", out var attrs) && attrs.ValueKind == JsonValueKind.Object && attrs.TryGetProperty(rule.GetProperty("attribute").GetString()!, out var prop) ? prop : default;
    var value = rule.GetProperty("value");
    bool Equal(JsonElement v) => actual.ValueKind is not (JsonValueKind.Object or JsonValueKind.Array or JsonValueKind.Undefined) && JsonElement.DeepEquals(actual, v);
    bool numeric = actual.ValueKind == JsonValueKind.Number && value.ValueKind == JsonValueKind.Number;
    return rule.GetProperty("operator").GetString() switch
    {
      "eq" => Equal(value),
      "neq" => !Equal(value),
      "in" => value.ValueKind == JsonValueKind.Array && value.EnumerateArray().Any(Equal),
      "notIn" => value.ValueKind == JsonValueKind.Array && !value.EnumerateArray().Any(Equal),
      "gt" => numeric && actual.GetDouble() > value.GetDouble(),
      "lt" => numeric && actual.GetDouble() < value.GetDouble(),
      _ => false
    };
  }
  static bool Evaluate(JsonElement flag, JsonElement? context)
  {
    if (!flag.GetProperty("enabled").GetBoolean()) return false;
    if (context is not { ValueKind: JsonValueKind.Object } ctx) return true;
    if (flag.TryGetProperty("rules", out var rules) && !rules.EnumerateArray().All(r => Matches(r, ctx))) return false;
    if (!flag.TryGetProperty("percentage", out var percent) || !ctx.TryGetProperty("userId", out var id) || id.GetString() is not { Length: > 0 } user) return true;
    int hash = 0;
    foreach (var c in user + ":" + flag.GetProperty("name").GetString()) hash = unchecked(hash * 31 + c);
    return Math.Abs((long)hash) % 100 < percent.GetDouble();
  }
  async Task<JsonNode?> Lookup(string name) => (await store.FindMany(table, Json(new { where = new[] { new { field = "name", @operator = "=", value = name } }, limit = 1 }))).FirstOrDefault();
  public async Task<JsonElement?> GetFlag(string flag) => await Lookup(flag) is { } row ? Json(Flag(row)) : null;
  public async Task<bool> IsEnabled(string flag, JsonElement? context = null) => await GetFlag(flag) is { } f && Evaluate(f, context);
  public async Task<JsonElement> SetFlag(JsonElement flag)
  {
    var now = (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
    var input = flag.Deserialize<JsonObject>()!;
    var name = input["name"]!.ToString();
    var row = await Lookup(name);
    var data = new JsonObject
    {
      ["enabled"] = input["enabled"]!.GetValue<bool>(),
      ["description"] = input["description"]?.ToString(),
      ["rules"] = input["rules"]?.ToJsonString(),
      ["percentage"] = input["percentage"]?.DeepClone(),
      ["updated_at"] = now
    };
    if (row != null) await store.UpdateById(table, row["id"]!.ToString(), data);
    else
    {
      data["name"] = name; data["id"] = Guid.NewGuid().ToString(); data["created_at"] = now;
      await store.Create(table, data);
    }
    var result = new JsonObject { ["createdAt"] = row?["created_at"]?.ToString() ?? now, ["updatedAt"] = now };
    foreach (var key in new[] { "name", "enabled", "description", "rules", "percentage" }) if (input.ContainsKey(key)) result[key] = input[key]?.DeepClone();
    return Json(result);
  }
  public async Task<JsonElement[]> GetAllFlags() => (await store.FindMany(table, Json(new { orderBy = new[] { new { field = "name", direction = "asc" } } }))).Select(row => Json(Flag(row!))).ToArray();
  public async Task DeleteFlag(string flag)
  {
    var row = await Lookup(flag) ?? throw new InvalidOperationException("Feature flag not found: " + flag);
    await store.DeleteById(table, row["id"]!.ToString());
  }
  public async Task<JsonElement> EvaluateForUser(string userId, string[]? flags = null)
  {
    var opts = flags is { Length: > 0 } ? Json(new { where = new[] { new { field = "name", @operator = "in", value = flags } } }) : Json(new { });
    var result = new Dictionary<string, bool>();
    foreach (var row in await store.FindMany(table, opts)) result[row!["name"]!.ToString()] = Evaluate(Json(Flag(row)), Json(new { userId }));
    return Json(result);
  }
}
