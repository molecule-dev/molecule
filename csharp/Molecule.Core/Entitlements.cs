using Microsoft.AspNetCore.Http;
using Molecule.Core.Delegates;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record Tier(string PlanKey, string Category, string Name, JsonElement Limits);
public interface ITierRegistry
{
  Tier FindTier(string? planKey);
  Tier GetDefaultTier();
  IReadOnlyList<Tier> GetAllTiers();
  int? GetCategoryRank(string category);
  string? GetNextCategory(string category);
}
public sealed class TierRegistry : ITierRegistry
{
  readonly Dictionary<string, Tier> tiers;
  readonly Tier fallback;
  readonly Dictionary<string, int> ranks = [];
  readonly string[] order;
  readonly IReadOnlyList<Tier> all;
  public TierRegistry(IReadOnlyDictionary<string, Tier> tiers, string defaultPlanKey, string[] categoryOrder)
  {
    this.tiers = new(tiers, StringComparer.Ordinal);
    fallback = this.tiers.GetValueOrDefault(defaultPlanKey) ?? throw new ArgumentException($"defineTiers: defaultPlanKey \"{defaultPlanKey}\" not found in tiers record.");
    order = categoryOrder.ToArray();
    for (int i = 0; i < order.Length; i++) ranks[order[i]] = i;
    foreach (var (key, tier) in tiers) if (!ranks.ContainsKey(tier.Category)) throw new ArgumentException($"defineTiers: tier \"{key}\" has category \"{tier.Category}\" which is not in categoryOrder.");
    all = Array.AsReadOnly(tiers.Values.ToArray());
  }
  public Tier FindTier(string? planKey) => planKey == null ? fallback : tiers.GetValueOrDefault(planKey, fallback);
  public Tier GetDefaultTier() => fallback;
  public IReadOnlyList<Tier> GetAllTiers() => all;
  public int? GetCategoryRank(string category) => ranks.TryGetValue(category, out var rank) ? rank : null;
  public string? GetNextCategory(string category) => GetCategoryRank(category) is int rank && rank + 1 < order.Length ? order[rank + 1] : null;
}
public sealed record PlanFields(string? PlanKey = null, string? PlanExpiresAt = null, bool IsAnonymous = false);
public sealed record PlanState(string? PlanKey, string? PlanExpiresAt);
public delegate string? EffectivePlanKeyResolver(string? planKey, string? expires, string userId);
public delegate Task<PlanFields?> PlanLookup(string userId);
public sealed class Entitlements(Bonds bonds, DatabaseApi database, TimeProvider? time = null, PlanLookup? lookup = null) : ProviderFacade<ITierRegistry>(bonds, "entitlements", "Entitlements provider not configured. Call setProvider(tierRegistry) at startup.")
{
  readonly OrderedDictionary<string, (PlanState State, long Expires)> cache = [];
  readonly Lock gate = new();
  long ttlMs = 300000;
  int maxEntries = 50000;
  EffectivePlanKeyResolver? resolver;
  long Now => (time ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
  public void ConfigurePlanCache(long? ttlMs = null, int? maxEntries = null)
  {
    lock (gate)
    {
      this.ttlMs = ttlMs ?? this.ttlMs;
      this.maxEntries = maxEntries ?? this.maxEntries;
    }
  }
  public void SetEffectivePlanKeyResolver(EffectivePlanKeyResolver? resolve) { lock (gate) resolver = resolve; }
  public void ClearPlanCache() { lock (gate) cache.Clear(); }
  public int PlanCacheSize() { lock (gate) return cache.Count; }
  public void InvalidateCachedPlanKey(string userId) { lock (gate) cache.Remove(userId); }
  public void SweepExpiredPlanCacheEntries()
  {
    var now = Now;
    lock (gate) foreach (var key in cache.Where(pair => pair.Value.Expires <= now).Select(pair => pair.Key).ToArray()) cache.Remove(key);
  }
  public async Task<string?> GetCachedPlanKey(string userId) => (await GetCachedPlanState(userId)).PlanKey;
  public async Task<PlanState> GetCachedPlanState(string userId)
  {
    var now = Now;
    lock (gate) if (cache.TryGetValue(userId, out var item) && item.Expires > now) return item.State;
    var user = lookup != null ? await lookup(userId) : (await database.FindById("users", userId))?.Deserialize<PlanFields>(JsonSerializerOptions.Web);
    var expiry = user?.PlanExpiresAt;
    long? limit = DateTimeOffset.TryParse(expiry, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal, out var stamp) ? stamp.ToUnixTimeMilliseconds() : null;
    var plan = user?.PlanKey;
    EffectivePlanKeyResolver? resolve;
    lock (gate) resolve = resolver;
    if (user?.IsAnonymous == true) plan = "anonymous";
    else
    {
      if (!string.IsNullOrEmpty(plan) && limit < now) plan = null;
      if (resolve != null) plan = resolve(plan, expiry, userId);
    }
    var state = new PlanState(plan, expiry);
    lock (gate)
    {
      if (cache.Count > 0 && cache.Count >= maxEntries) cache.RemoveAt(0);
      long expires = now + ttlMs;
      if (!string.IsNullOrEmpty(plan) && plan != "anonymous" && limit > now) expires = Math.Min(expires, limit.Value);
      cache[userId] = (state, expires);
    }
    return state;
  }
  public async Task<Tier> GetEffectiveTier(string? userId)
  {
    var registry = GetProvider();
    return string.IsNullOrEmpty(userId) ? registry.GetDefaultTier() : registry.FindTier(await GetCachedPlanKey(userId));
  }
  public JsonObject BuildLimitError(string limitType, string category, double currentLimit, Func<JsonElement, double?>? resolveUpgradedLimit = null, double? retryAfter = null, string? message = null)
  {
    var registry = GetProvider();
    var next = registry.GetNextCategory(category);
    var signup = category == "anonymous";
    double? upgrade = null;
    if (!string.IsNullOrEmpty(next) && resolveUpgradedLimit != null && registry.GetAllTiers().FirstOrDefault(t => t.Category == next) is { } tier) upgrade = resolveUpgradedLimit(tier.Limits);
    var hint = signup ? "Create a free account for more." : "Upgrade your plan for more.";
    var result = new JsonObject
    {
      ["error"] = message ?? FormattableString.Invariant($"Limit reached ({currentLimit}). {hint}"),
      ["limitType"] = limitType,
      ["currentLimit"] = currentLimit,
      ["upgradedLimit"] = upgrade,
      ["currentTier"] = category,
      ["upgradeTier"] = next,
      ["requiresSignup"] = signup
    };
    if (retryAfter != null) result["retryAfter"] = retryAfter;
    return result;
  }
  HttpMiddleware Require(Func<Tier, string, HttpContext, Task<JsonObject?>> check, int status = 403) => async (ctx, next) =>
  {
    var id = ctx.User.FindFirstValue(ClaimTypes.NameIdentifier);
    if (string.IsNullOrEmpty(id))
    {
      ctx.Response.StatusCode = 401;
      await ctx.Response.WriteAsJsonAsync(new { error = "Authentication required." }); return;
    }
    var payload = await check(await GetEffectiveTier(id), id, ctx);
    if (payload == null) { await next(ctx); return; }
    ctx.Response.StatusCode = status;
    await ctx.Response.WriteAsJsonAsync(payload);
  };
  public HttpMiddleware RequireCategory(params string[] allowed) => Require((tier, _, _) => Task.FromResult(allowed.Contains(tier.Category) ? null : BuildLimitError("category", tier.Category, 0)));
  public HttpMiddleware RequireCategoryAtLeast(string minimum) => Require((tier, _, _) =>
  {
    var registry = GetProvider();
    var rank = registry.GetCategoryRank(tier.Category);
    return Task.FromResult(rank >= registry.GetCategoryRank(minimum) ? null : BuildLimitError("categoryAtLeast", tier.Category, rank ?? 0));
  });
  public HttpMiddleware EnforceLimit(string limitType, Func<JsonElement, double> limit, Func<string, HttpContext, Task<double>> current, int status = 403) => Require(async (tier, id, ctx) =>
  {
    var max = limit(tier.Limits);
    return await current(id, ctx) >= max ? BuildLimitError(limitType, tier.Category, max, v => limit(v)) : null;
  }, status);
}
