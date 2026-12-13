using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed class CustomPermissions(bool wildcards = true) : IPermissionsProvider
{
  sealed record Assignment(string Role, string? Scope);
  sealed record Role(string Id, string Name, string? Description, List<JsonElement> Permissions)
  {
    public JsonElement Snapshot(string? scope = null)
    {
      var value = new JsonObject { ["id"] = Id, ["name"] = Name, ["permissions"] = JsonSerializer.SerializeToNode(Permissions) };
      if (Description != null) value["description"] = Description;
      if (scope != null) value["scope"] = scope;
      return JsonSerializer.SerializeToElement(value);
    }
  }
  readonly Lock gate = new();
  readonly List<Role> roles = [];
  readonly Dictionary<string, List<Assignment>> assignments = new();
  int sequence;
  Role? Find(string name) => roles.FirstOrDefault(r => r.Name == name);
  static JsonElement Copy(JsonElement permission)
  {
    if (permission.TryGetProperty("id", out var id) && !string.IsNullOrEmpty(id.GetString())) return permission.Clone();
    var value = JsonSerializer.SerializeToNode(permission)!.AsObject();
    value["id"] = $"perm-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{System.Security.Cryptography.RandomNumberGenerator.GetString("abcdefghijklmnopqrstuvwxyz0123456789", 6)}";
    return JsonSerializer.SerializeToElement(value);
  }
  bool Matches(string? pattern, string input) => pattern == input || wildcards && pattern == "*";
  static bool Conditions(JsonElement permission, JsonElement? context)
  {
    if (!permission.TryGetProperty("conditions", out var conditions) || conditions.ValueKind == JsonValueKind.Null) return true;
    foreach (var field in conditions.EnumerateObject())
    {
      if (context is not { ValueKind: JsonValueKind.Object } ctx || !ctx.TryGetProperty(field.Name, out var actual)) return false;
      // JavaScript compares composite values by identity. Distinct JSON inputs cannot share object references.
      if (actual.ValueKind is JsonValueKind.Array or JsonValueKind.Object || !JsonElement.DeepEquals(field.Value, actual)) return false;
    }
    return true;
  }
  public Task<bool> Can(string subject, string action, string resource, JsonElement? context = null)
  {
    lock (gate)
    {
      foreach (var a in assignments.GetValueOrDefault(subject) ?? [])
      {
        if (a.Scope != null && (context is not { ValueKind: JsonValueKind.Object } ctx || !ctx.TryGetProperty("scope", out var scope) || scope.ValueKind != JsonValueKind.String || scope.GetString() != a.Scope)) continue;
        if (Find(a.Role) is not { } role) continue;
        foreach (var p in role.Permissions)
        {
          if (Matches(p.GetProperty("action").GetString(), action) && Matches(p.GetProperty("resource").GetString(), resource) && Conditions(p, context)) return Task.FromResult(true);
        }
      }
      return Task.FromResult(false);
    }
  }
  public Task Assign(string subject, string role, string? scope = null)
  {
    lock (gate)
    {
      if (!assignments.TryGetValue(subject, out var list)) assignments[subject] = list = [];
      var entry = new Assignment(role, scope);
      if (!list.Contains(entry)) list.Add(entry);
      return Task.CompletedTask;
    }
  }
  public Task Revoke(string subject, string role, string? scope = null)
  {
    lock (gate)
    {
      if (assignments.TryGetValue(subject, out var list))
      {
        list.Remove(new(role, scope));
        if (list.Count == 0) assignments.Remove(subject);
      }
      return Task.CompletedTask;
    }
  }
  public Task<JsonElement[]> GetRoles(string subject)
  {
    lock (gate) return Task.FromResult((assignments.GetValueOrDefault(subject) ?? []).Select(a => (Find(a.Role) ?? new Role(a.Role, a.Role, null, [])).Snapshot(a.Scope)).ToArray());
  }
  public Task<JsonElement> CreateRole(JsonElement role)
  {
    lock (gate)
    {
      var record = new Role($"role-{++sequence}", role.GetProperty("name").GetString()!, role.TryGetProperty("description", out var d) ? d.GetString() : null, role.GetProperty("permissions").EnumerateArray().Select(Copy).ToList());
      roles.Add(record);
      return Task.FromResult(record.Snapshot());
    }
  }
  public Task DeleteRole(string roleId)
  {
    lock (gate)
    {
      if (roles.FirstOrDefault(r => r.Id == roleId) is { } role)
      {
        roles.Remove(role);
        foreach (var (subject, list) in assignments.ToArray())
        {
          list.RemoveAll(a => a.Role == role.Name);
          if (list.Count == 0) assignments.Remove(subject);
        }
      }
      return Task.CompletedTask;
    }
  }
  public Task<JsonElement[]> GetPermissions(string role) { lock (gate) return Task.FromResult(Find(role)?.Permissions.ToArray() ?? []); }
  public Task AddPermission(string role, JsonElement permission) { lock (gate) Find(role)?.Permissions.Add(Copy(permission)); return Task.CompletedTask; }
  public Task RemovePermission(string role, string permissionId) { lock (gate) Find(role)?.Permissions.RemoveAll(p => p.GetProperty("id").GetString() == permissionId); return Task.CompletedTask; }
}
