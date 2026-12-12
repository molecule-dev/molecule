using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class EntitlementTests
{
  sealed class Clock(long initial) : TimeProvider
  {
    public long Elapsed { get; set; }
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(initial + Elapsed);
  }
  static JsonNode? Node(object? value) => JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);
  static void Match(JsonNode? expected, JsonNode? actual) => Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  [Fact]
  public async Task PublishedRegistryExpiryAndHttpLimits()
  {
    var data = JsonNode.Parse(await Published.Run("entitlements.mjs"))!;
    var clock = new Clock(data["base"]!.GetValue<long>());
    var bonds = new Bonds([]);
    var reads = new JsonArray();
    var resolves = new JsonArray();
    var api = new Entitlements(bonds, new DatabaseApi(bonds), clock, id =>
    {
      reads.Add(new JsonArray("users", id));
      return Task.FromResult(data["users"]![id]?.Deserialize<PlanFields>(JsonSerializerOptions.Web));
    });
    var tiers = data["options"]!["tiers"]!.Deserialize<Dictionary<string, Tier>>(JsonSerializerOptions.Web)!;
    var order = data["options"]!["categoryOrder"]!.Deserialize<string[]>()!;
    Match(data["errors"], new JsonArray(api.HasProvider(), Assert.Throws<InvalidOperationException>(api.GetProvider).Message, Assert.Throws<ArgumentException>(() => new TierRegistry(tiers, "missing", order)).Message, Assert.Throws<ArgumentException>(() => new TierRegistry(tiers, "free", order[1..])).Message));
    var reg = new TierRegistry(tiers, "free", order);
    api.SetProvider(reg);
    var registry = new JsonArray(api.HasProvider(), api.GetProvider() == reg, Node(reg.GetDefaultTier()), Node(reg.GetAllTiers()));
    foreach (var key in order.Append("missing"))
    {
      registry.Add(Node(reg.FindTier(key))); registry.Add(Node(reg.GetCategoryRank(key))); registry.Add(Node(reg.GetNextCategory(key)));
    }
    Match(data["registry"], registry);
    static double Jobs(JsonElement e) => e.GetProperty("jobs").GetDouble();
    Assert.Equal(120, data["limits"]!.AsArray().Count);
    foreach (var entry in data["limits"]!.AsArray())
    {
      var input = entry!["input"]!;
      Match(entry["expected"], api.BuildLimitError(input["limitType"]!.ToString(), input["category"]!.ToString(), input["currentLimit"]!.GetValue<double>(), l => Jobs(l), input["retryAfter"]?.GetValue<double>(), input["message"]?.ToString()));
    }
    api.ConfigurePlanCache(100, 3);
    api.SetEffectivePlanKeyResolver((key, expires, id) => { resolves.Add(new JsonArray(key, expires, id)); return id == "trial" ? "business" : key; });
    Assert.Equal(13, data["cache"]!.AsArray().Count);
    foreach (var entry in data["cache"]!.AsArray())
    {
      clock.Elapsed = entry!["ms"]!.GetValue<long>(); var id = entry["id"]!.ToString();
      if (clock.Elapsed == 19) api.InvalidateCachedPlanKey(id);
      if (clock.Elapsed == 120) api.SweepExpiredPlanCacheEntries();
      Match(entry["state"], Node(await api.GetCachedPlanState(id)));
      Assert.Equal(entry["key"]?.ToString(), await api.GetCachedPlanKey(id));
      Assert.Equal(entry["size"]!.GetValue<int>(), api.PlanCacheSize());
    }
    api.ClearPlanCache(); api.ConfigurePlanCache(maxEntries: 20); api.SetEffectivePlanKeyResolver(null);
    Assert.Equal(750, data["http"]!.AsArray().Count);
    foreach (var entry in data["http"]!.AsArray())
    {
      var ctx = new DefaultHttpContext();
      var id = entry!["id"]?.ToString();
      if (id != null) ctx.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id)], "test"));
      await using var stream = new MemoryStream();
      ctx.Response.Body = stream;
      var trace = new JsonArray();
      var category = entry["category"]!.ToString();
      var handler = entry["mode"]!.ToString() switch
      {
        "require" => api.RequireCategory(category, "business"),
        "minimum" => api.RequireCategoryAtLeast(category),
        "usage" => api.EnforceLimit("jobs", Jobs, (user, _) => { trace.Add(user); return Task.FromResult(entry["usage"]!.GetValue<double>()); }, 429),
        _ => throw new InvalidOperationException()
      };
      Match(entry["tier"], Node(await api.GetEffectiveTier(id)));
      await handler(ctx, _ => { trace.Add("next"); return Task.CompletedTask; });
      if (stream.Length > 0) { trace.Add(ctx.Response.StatusCode); trace.Add(JsonNode.Parse(stream.ToArray())); }
      Match(entry["trace"], trace);
    }
    Match(data["resolves"], resolves); Match(data["reads"], reads);
  }
}
