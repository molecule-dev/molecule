using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

public sealed record BillingTierDef(
  string Id,
  string Name,
  IReadOnlyList<string> Features,
  int? PriceMonthly = null,
  int? PriceYearly = null,
  string? StripePriceId = null,
  JsonObject? Limits = null);

public sealed record BillingTierAccessors(
  Func<IReadOnlyList<BillingTierDef>> GetPricingTiers,
  Func<string, BillingTierDef?> GetTierById,
  Func<string, BillingTierDef> RequireTier,
  Func<string, string, bool> TierAtLeast);

public sealed record BillingPricingPriceEntry(
  string Period,
  string Price,
  string? StripePriceId);

public sealed record BillingPricingTierEntry(
  string Key,
  string Name,
  IReadOnlyList<BillingPricingPriceEntry> Prices,
  JsonObject Limits);

public sealed record BillingStatusSnapshot(
  string PlanKey,
  string Category,
  string Name,
  JsonObject Limits,
  bool IsFree);

public sealed record BillingPortalSession(string Url);

public interface IBillingRouteProvider
{
  Task<SubscriptionUpdateResult>? UpdateSubscription(string userId, string newProductId);
  Task<bool>? CancelSubscription(string userId);
  Task<BillingPortalSession?>? CreatePortalSession(string userId, string returnUrl);
  bool SupportsCheckout { get; }
  bool SupportsCancel { get; }
  bool SupportsPortal { get; }
}

public sealed record BillingRoutesConfig(
  BillingTierAccessors Tiers,
  Bonds Bonds,
  IConfiguration? Env = null,
  IBillingRouteProvider? Provider = null,
  string? ProviderName = null,
  Func<HttpContext, Task<string?>>? ResolveUserId = null,
  Func<IReadOnlyList<BillingPricingTierEntry>>? GetPricingTiers = null,
  Func<int, string, string>? FormatPrice = null,
  Func<string, HttpContext, Task<BillingStatusSnapshot?>>? ResolveStatus = null,
  TimeProvider? Clock = null);

public static class BillingRoutes
{
  private const string DefaultProviderName = "stripe";

  public static readonly IReadOnlyList<SecretDefinition> SecretDefinitions =
  [
    new SecretDefinition(
      Key: "STRIPE_SECRET_KEY",
      Description: "Stripe secret key \u2014 Stripe Dashboard \u2192 Developers \u2192 API keys; use the sk_test_ key in test mode, sk_live_ in production.",
      Required: true,
      HelpUrl: "https://dashboard.stripe.com/apikeys",
      Example: "sk_test_..."),
  ];

  public static BillingTierAccessors DefineTiers(IReadOnlyList<BillingTierDef> tiers)
  {
    if (tiers.Count == 0)
      throw new InvalidOperationException("defineTiers: at least one tier is required.");

    var byId = new Dictionary<string, BillingTierDef>(StringComparer.Ordinal);
    var ranks = new Dictionary<string, int>(StringComparer.Ordinal);
    for (var i = 0; i < tiers.Count; i++)
    {
      var tier = tiers[i];
      if (byId.ContainsKey(tier.Id))
        throw new InvalidOperationException($"defineTiers: duplicate tier id \"{tier.Id}\".");
      byId[tier.Id] = tier;
      ranks[tier.Id] = i;
    }

    var frozen = tiers.ToArray();
    return new BillingTierAccessors(
      GetPricingTiers: () => frozen,
      GetTierById: id => byId.TryGetValue(id, out var t) ? t : null,
      RequireTier: id => byId.TryGetValue(id, out var t)
        ? t
        : throw new InvalidOperationException($"defineTiers: unknown tier id \"{id}\"."),
      TierAtLeast: (tierId, minId) =>
        ranks.TryGetValue(tierId, out var r) && ranks.TryGetValue(minId, out var m) && r >= m);
  }

  public static string DefaultFormatPrice(int amountMinor, string period)
  {
    var major = amountMinor / 100.0;
    var amount = major == Math.Truncate(major)
      ? $"${((long)major).ToString(CultureInfo.InvariantCulture)}"
      : $"${major.ToString("F2", CultureInfo.InvariantCulture)}";
    if (amountMinor == 0) return amount;
    return period == "year" ? $"{amount}/yr" : $"{amount}/mo";
  }

  private static bool IsFreeTier(BillingTierDef? tier) =>
    !((tier?.PriceMonthly ?? 0) > 0 || (tier?.PriceYearly ?? 0) > 0);

  private static BillingPricingTierEntry ToPricingEntry(
    BillingTierDef tier,
    Func<int, string, string> formatPrice,
    bool purchasable)
  {
    var period = tier.PriceYearly != null && tier.PriceMonthly == null ? "year" : "month";
    var amountMinor = (period == "year" ? tier.PriceYearly : tier.PriceMonthly) ?? 0;
    return new BillingPricingTierEntry(
      Key: tier.Id,
      Name: tier.Name,
      Prices:
      [
        new BillingPricingPriceEntry(
          Period: period,
          Price: formatPrice(amountMinor, period),
          StripePriceId: purchasable ? tier.StripePriceId : null),
      ],
      Limits: tier.Limits != null ? (JsonObject)tier.Limits.DeepClone() : new JsonObject());
  }

  private static (string Name, IBillingRouteProvider Provider)? ResolveProvider(BillingRoutesConfig options)
  {
    if (options.Provider != null)
      return (options.ProviderName ?? DefaultProviderName, options.Provider);
    if (!string.IsNullOrEmpty(options.ProviderName))
    {
      var named = options.Bonds.Get<IBillingRouteProvider>("payments", options.ProviderName);
      return named != null ? (options.ProviderName, named) : null;
    }

    var bonded = options.Bonds.GetAll<IBillingRouteProvider>("payments").ToList();
    var checkout = bonded.Where(e => e.Value.SupportsCheckout).ToList();

    static KeyValuePair<string, IBillingRouteProvider>? Preferred(List<KeyValuePair<string, IBillingRouteProvider>> entries)
    {
      if (entries.Count == 1) return entries[0];
      foreach (var e in entries)
        if (string.Equals(e.Key, DefaultProviderName, StringComparison.Ordinal))
          return e;
      return null;
    }

    var picked = Preferred(checkout) ?? Preferred(bonded);
    return picked.HasValue ? (picked.Value.Key, picked.Value.Value) : null;
  }

  private static Task SendError(HttpContext ctx, int status, string code, string message)
  {
    ctx.Response.StatusCode = status;
    return ctx.Response.WriteAsJsonAsync(new { code, message });
  }

  private static bool TrySendConfigError(HttpContext ctx, Exception ex, out Task writeTask)
  {
    if (ex is MoleculeTaggedException tagged && string.Equals(tagged.ErrorKey, "config.notConfigured", StringComparison.Ordinal))
    {
      writeTask = SendError(ctx, tagged.StatusCode, tagged.ErrorKey, tagged.Message);
      return true;
    }
    if (ex is ConfigNotConfiguredException cfg)
    {
      writeTask = SendError(ctx, cfg.StatusCode, cfg.ErrorKey, cfg.Message);
      return true;
    }
    writeTask = Task.CompletedTask;
    return false;
  }

  private static async Task<JsonObject> ReadJsonBody(HttpContext ctx)
  {
    if (BodyParser.Body(ctx) is JsonObject parsed) return parsed;
    try
    {
      return await ctx.Request.ReadFromJsonAsync<JsonObject>() ?? new JsonObject();
    }
    catch
    {
      return new JsonObject();
    }
  }

  public static void Map(IEndpointRouteBuilder routes, BillingRoutesConfig options)
  {
    var resolveUserId = options.ResolveUserId ?? (ctx => Task.FromResult(DefaultBonds.GetUserId(ctx)));
    var tiers = options.Tiers;
    var clock = options.Clock ?? TimeProvider.System;

    HashSet<string> ValidPriceIds()
    {
      var set = new HashSet<string>(StringComparer.Ordinal);
      foreach (var tier in tiers.GetPricingTiers())
        if (!string.IsNullOrEmpty(tier.StripePriceId))
          set.Add(tier.StripePriceId);
      return set;
    }

    BillingStatusSnapshot TierSnapshot(BillingTierDef? tier)
    {
      var shown = tier ?? tiers.GetPricingTiers().FirstOrDefault();
      var free = IsFreeTier(shown);
      return new BillingStatusSnapshot(
        PlanKey: shown?.Id ?? "free",
        Category: free ? "free" : (shown?.Id ?? "paid"),
        Name: shown?.Name ?? "Free",
        Limits: shown?.Limits != null ? (JsonObject)shown.Limits.DeepClone() : new JsonObject(),
        IsFree: free);
    }

    async Task<BillingStatusSnapshot> UserStatus(string userId)
    {
      var store = options.Bonds.Get<IDataStore>("datastore");
      if (store == null) return TierSnapshot(null);
      var user = await store.FindById("users", userId);
      var planKey = user?["planKey"]?.GetValueKind() == JsonValueKind.String
        ? user["planKey"]!.GetValue<string>()
        : "";
      var expiresNode = user?["planExpiresAt"];
      var expired = expiresNode != null &&
        DateTimeOffset.TryParse(expiresNode.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var exp) &&
        exp < clock.GetUtcNow();
      if (string.IsNullOrEmpty(planKey) || expired) return TierSnapshot(null);

      var tier = tiers.GetTierById(planKey);
      if (tier != null) return TierSnapshot(tier);
      return TierSnapshot(null);
    }

    routes.MapGet("/tiers", async (HttpContext ctx) =>
    {
      var resolved = ResolveProvider(options);
      var purchasable = resolved?.Provider.SupportsCheckout == true;
      IReadOnlyList<BillingPricingTierEntry> data;
      if (options.GetPricingTiers != null)
      {
        var raw = options.GetPricingTiers();
        data = purchasable
          ? raw
          : raw.Select(e => e with
          {
            Prices = e.Prices.Select(p => p with { StripePriceId = null }).ToArray(),
          }).ToArray();
      }
      else
      {
        var fmt = options.FormatPrice ?? DefaultFormatPrice;
        data = tiers.GetPricingTiers().Select(t => ToPricingEntry(t, fmt, purchasable)).ToArray();
      }
      await ctx.Response.WriteAsJsonAsync(new { data });
    });

    routes.MapGet("/status", async (HttpContext ctx) =>
    {
      var userId = await resolveUserId(ctx);
      if (string.IsNullOrEmpty(userId))
      {
        await SendError(ctx, 401, "auth.unauthorized", "Authentication required.");
        return;
      }

      if (options.ResolveStatus != null)
      {
        try
        {
          var custom = await options.ResolveStatus(userId, ctx);
          if (custom != null)
          {
            await ctx.Response.WriteAsJsonAsync(custom);
            return;
          }
        }
        catch
        {
          await SendError(ctx, 502, "billing.statusFailed", "Could not load billing status. Try again later.");
          return;
        }
      }

      try
      {
        await ctx.Response.WriteAsJsonAsync(await UserStatus(userId));
      }
      catch
      {
        await SendError(ctx, 502, "billing.statusFailed", "Could not load billing status. Try again later.");
      }
    });

    routes.MapPost("/checkout", async (HttpContext ctx) =>
    {
      var userId = await resolveUserId(ctx);
      if (string.IsNullOrEmpty(userId))
      {
        await SendError(ctx, 401, "auth.unauthorized", "Authentication required.");
        return;
      }

      var body = await ReadJsonBody(ctx);
      var priceId = body["priceId"]?.GetValueKind() == JsonValueKind.String
        ? body["priceId"]!.GetValue<string>()
        : "";
      if (string.IsNullOrEmpty(priceId))
      {
        await SendError(ctx, 400, "billing.invalidPriceId", "Body must include a non-empty priceId.");
        return;
      }

      if (!ValidPriceIds().Contains(priceId))
      {
        await SendError(ctx, 400, "billing.unknownPriceId", $"Unknown priceId \"{priceId}\".");
        return;
      }

      var provider = ResolveProvider(options)?.Provider;
      if (provider == null || !provider.SupportsCheckout)
      {
        await SendError(ctx, 503, "billing.providerUnavailable", "Billing provider unavailable. Try again later.");
        return;
      }

      try
      {
        var result = await provider.UpdateSubscription(userId, priceId)!;
        if (!string.IsNullOrEmpty(result.CheckoutUrl))
        {
          await ctx.Response.WriteAsJsonAsync(new { checkoutUrl = result.CheckoutUrl });
          return;
        }
        if (result.Updated)
        {
          await ctx.Response.WriteAsJsonAsync(new { updated = true, subscription = result.Subscription });
          return;
        }
        await SendError(ctx, 502, "billing.checkoutFailed", "Could not start checkout. Try again later.");
      }
      catch (Exception ex)
      {
        if (TrySendConfigError(ctx, ex, out var writeTask)) { await writeTask; return; }
        await SendError(ctx, 502, "billing.checkoutFailed", "Could not start checkout. Try again later.");
      }
    });

    routes.MapPost("/cancel", async (HttpContext ctx) =>
    {
      var userId = await resolveUserId(ctx);
      if (string.IsNullOrEmpty(userId))
      {
        await SendError(ctx, 401, "auth.unauthorized", "Authentication required.");
        return;
      }

      var provider = ResolveProvider(options)?.Provider;
      if (provider == null || !provider.SupportsCancel)
      {
        await SendError(ctx, 503, "billing.providerUnavailable", "Billing provider unavailable. Try again later.");
        return;
      }

      try
      {
        var ok = await provider.CancelSubscription(userId)!;
        if (!ok)
        {
          await SendError(ctx, 400, "billing.cancelFailed", "No active subscription to cancel.");
          return;
        }
        await ctx.Response.WriteAsJsonAsync(new { canceled = true });
      }
      catch (Exception ex)
      {
        if (TrySendConfigError(ctx, ex, out var writeTask)) { await writeTask; return; }
        await SendError(ctx, 502, "billing.cancelFailed", "No active subscription to cancel.");
      }
    });

    routes.MapPost("/portal", async (HttpContext ctx) =>
    {
      var userId = await resolveUserId(ctx);
      if (string.IsNullOrEmpty(userId))
      {
        await SendError(ctx, 401, "auth.unauthorized", "Authentication required.");
        return;
      }

      var provider = ResolveProvider(options)?.Provider;
      if (provider == null)
      {
        await SendError(ctx, 503, "billing.providerUnavailable", "Billing provider unavailable. Try again later.");
        return;
      }
      if (!provider.SupportsPortal)
      {
        await SendError(ctx, 501, "billing.portalNotSupported", "The configured billing provider does not support customer-portal sessions.");
        return;
      }

      var body = await ReadJsonBody(ctx);
      var env = options.Env;
      var apiPort = int.TryParse(env?["PORT"], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedPort) && parsedPort != 0
        ? parsedPort
        : 4000;
      var configuredOrigin = !string.IsNullOrEmpty(env?["APP_ORIGIN"])
        ? env!["APP_ORIGIN"]!
        : (env?["ORIGIN"] ?? "");
      var appOrigin = (string.IsNullOrEmpty(configuredOrigin)
        ? $"http://localhost:{apiPort - 1000}"
        : configuredOrigin).TrimEnd('/');

      var rawPath = body["returnPath"]?.GetValueKind() == JsonValueKind.String
        ? body["returnPath"]!.GetValue<string>()
        : body["returnUrl"]?.GetValueKind() == JsonValueKind.String &&
          body["returnUrl"]!.GetValue<string>().StartsWith($"{appOrigin}/", StringComparison.Ordinal)
          ? body["returnUrl"]!.GetValue<string>()[appOrigin.Length..]
          : "";
      var safePath = rawPath.StartsWith('/') && !rawPath.StartsWith("//", StringComparison.Ordinal) && !rawPath.Contains('\\')
        ? rawPath
        : "";
      var returnUrl = $"{appOrigin}{safePath}";

      try
      {
        var session = await provider.CreatePortalSession(userId, returnUrl)!;
        if (string.IsNullOrEmpty(session?.Url))
        {
          await SendError(ctx, 502, "billing.portalFailed", "Could not create customer-portal session. Try again later.");
          return;
        }
        await ctx.Response.WriteAsJsonAsync(new { url = session.Url });
      }
      catch (Exception ex)
      {
        if (TrySendConfigError(ctx, ex, out var writeTask)) { await writeTask; return; }
        await SendError(ctx, 502, "billing.portalFailed", "Could not create customer-portal session. Try again later.");
      }
    });
  }
}
