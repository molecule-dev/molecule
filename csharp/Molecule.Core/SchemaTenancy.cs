using Microsoft.AspNetCore.Http;
using Molecule.Core.Delegates;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record TenantOptions(string TenantHeader = "x-tenant-id", string? DefaultTenantId = null, Func<HttpContext, Task<string[]?>>? ResolveAuthorizedTenantIds = null, bool AllowUnauthorizedTenantHeader = false);

/// <summary>Tracks the tenant for the current request. Applications must still scope database queries by tenant.</summary>
public sealed class SchemaTenancy(TenantOptions? options = null, TimeProvider? clock = null) : IMultiTenancyProvider
{
  private sealed class Scope(string? id) { public string? Id = id; }
  static readonly AsyncLocal<Scope?> Current = new();
  readonly TenantOptions config = options ?? new();
  readonly OrderedDictionary<string, JsonElement> tenants = new();
  readonly Lock gate = new();
  const string Alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  static string GenerateId(long ms)
  {
    string stamp = "";
    do { stamp = Alphabet[(int)(ms % 36)] + stamp; ms /= 36; } while (ms > 0);
    return stamp + "-" + RandomNumberGenerator.GetString(Alphabet, 8);
  }
  public static T RunWithTenant<T>(string tenantId, Func<T> callback)
  {
    var old = Current.Value;
    try { Current.Value = new(tenantId); return callback(); }
    finally { Current.Value = old; }
  }
  public void SetTenant(string tenantId)
  {
    var scope = Current.Value ?? throw new InvalidOperationException("setTenant() called outside of a tenant request scope. Tenant context is request-scoped (AsyncLocalStorage) to prevent cross-request tenant bleed — call it inside getTenantMiddleware() or runWithTenant().");
    scope.Id = tenantId;
  }
  public string? GetTenant() => Current.Value?.Id;
  public Task<JsonElement> CreateTenant(JsonElement tenant)
  {
    var now = (clock ?? TimeProvider.System).GetUtcNow();
    var iso = now.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
    lock (gate)
    {
      string id;
      do { id = GenerateId(now.ToUnixTimeMilliseconds()); } while (tenants.ContainsKey(id));
      var record = new JsonObject { ["id"] = id, ["name"] = tenant.GetProperty("name").GetString(), ["status"] = "active", ["createdAt"] = iso, ["updatedAt"] = iso };
      if (tenant.TryGetProperty("metadata", out var metadata)) record["metadata"] = JsonNode.Parse(metadata.GetRawText());
      var result = JsonSerializer.SerializeToElement(record);
      tenants.Add(id, result);
      return Task.FromResult(result);
    }
  }
  public Task DeleteTenant(string tenantId)
  {
    lock (gate) if (!tenants.Remove(tenantId)) throw new InvalidOperationException("Tenant not found: " + tenantId);
    if (Current.Value is { } scope && scope.Id == tenantId) scope.Id = null;
    return Task.CompletedTask;
  }
  public Task<JsonElement[]> ListTenants()
  {
    lock (gate) return Task.FromResult(tenants.Values.ToArray());
  }
  public HttpMiddleware GetTenantMiddleware() => async (ctx, next) =>
  {
    var header = config.TenantHeader;
    var id = ctx.Request.Headers[header].FirstOrDefault();
    Task Error(int status, string error)
    {
      ctx.Response.StatusCode = status;
      return ctx.Response.WriteAsJsonAsync(new { error });
    }
    if (string.IsNullOrEmpty(id))
    {
      if (!string.IsNullOrEmpty(config.DefaultTenantId)) await RunWithTenant(config.DefaultTenantId, () => next(ctx));
      else await Error(400, "Missing required header: " + header);
      return;
    }
    if (config.ResolveAuthorizedTenantIds == null && !config.AllowUnauthorizedTenantHeader)
    {
      await Error(403, $"Tenant header '{header}' cannot be honored: no tenant authorization is configured.");
      return;
    }
    if (config.ResolveAuthorizedTenantIds is { } resolve && !(await resolve(ctx) ?? []).Contains(id))
    {
      await Error(403, "Not authorized for tenant: " + id); return;
    }
    JsonElement tenant;
    lock (gate) tenants.TryGetValue(id, out tenant);
    if (tenant.ValueKind == JsonValueKind.Undefined) { await Error(404, "Tenant not found: " + id); return; }
    if (tenant.GetProperty("status").GetString() != "active") { await Error(403, "Tenant is not active: " + id); return; }
    await RunWithTenant(id, () => next(ctx));
  };
}
