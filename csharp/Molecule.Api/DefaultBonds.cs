using System.Security.Claims;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

public sealed record DefaultBondsOptions(
  MiddlewareFlavor Flavor,
  Bonds Bonds,
  IConfiguration Env,
  ISqlPool? Pool = null,
  IDataStore? Store = null,
  IEmailTransport? Email = null,
  IRateLimit? RateLimit = null);

public sealed record AuthzResult(bool Ok, JsonObject? Row = null, int Status = 404);

public sealed record PricingTierPrice(string? StripePriceId = null, string? Period = null, string? Price = null);

public sealed record PricingTier(string Key, IReadOnlyList<PricingTierPrice> Prices, string? Name = null);

public sealed record DerivedBillingPlan(
  string PlanKey,
  string PlatformKey,
  string PlatformProductId,
  string[] PlatformPriceIds,
  string Alias,
  string Period,
  string Price,
  bool AutoRenews,
  string Title,
  string Description);

public sealed record BillingRouterOptions(
  Func<IReadOnlyList<PricingTier>> GetPricingTiers,
  IReadOnlyDictionary<string, string> PlanKeys,
  Bonds Bonds,
  Entitlements? Entitlements = null,
  Action<IReadOnlyDictionary<string, DerivedBillingPlan>>? RegisterPlans = null);

public static class DefaultBonds
{
  static readonly IReadOnlyDictionary<string, (string RequiredEnv, string DevFallback, string ProductionProvider)> ExpressFallbacks =
    new Dictionary<string, (string, string, string)>(StringComparer.Ordinal)
    {
      ["emails"] = ("MAILGUN_API_KEY,MAILGUN_DOMAIN", "@molecule/api-emails-capture", "@molecule/api-emails-mailgun"),
      ["uploads"] = ("AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY", "@molecule/api-uploads-filesystem", "@molecule/api-uploads-s3"),
      ["search"] = ("MEILISEARCH_URL", "@molecule/api-search-postgres", "@molecule/api-search-meilisearch"),
      ["push"] = ("VAPID_PUBLIC_KEY,VAPID_PRIVATE_KEY", "@molecule/api-push-notifications-capture", "@molecule/api-push-notifications-web-push"),
      ["geolocation"] = ("MAPBOX_ACCESS_TOKEN", "@molecule/api-geolocation-nominatim", "@molecule/api-geolocation-mapbox"),
      ["cache"] = ("REDIS_URL", "@molecule/api-cache-memory", "@molecule/api-cache-redis"),
    };

  public static bool IsDevFallbackAllowed(IConfiguration env) =>
    !string.Equals(env["NODE_ENV"], "production", StringComparison.Ordinal);

  public static string ResolveExpressProvider(string category, IConfiguration env)
  {
    if (!ExpressFallbacks.TryGetValue(category, out var rule))
      throw new ArgumentException($"Unknown default bond category \"{category}\".", nameof(category));
    if (!IsDevFallbackAllowed(env)) return rule.ProductionProvider;
    var required = rule.RequiredEnv.Split(',', StringSplitOptions.RemoveEmptyEntries);
    return required.All(key => !string.IsNullOrEmpty(env[key])) ? rule.ProductionProvider : rule.DevFallback;
  }

  public static void Setup(DefaultBondsOptions options)
  {
    if ((options.Pool == null) != (options.Store == null))
      throw new InvalidOperationException("Provide the database pool and store together.");

    var secret = options.Env["JWT_HMAC_SECRET"];
    if (string.IsNullOrEmpty(secret))
    {
      var label = options.Flavor switch
      {
        MiddlewareFlavor.Hono => "Hono",
        MiddlewareFlavor.Fastify => "Fastify",
        MiddlewareFlavor.NestJs => "NestJS",
        _ => "Express",
      };
      throw new InvalidOperationException($"JWT_HMAC_SECRET is required for the {label} API.");
    }

    var jwt = new WebCryptoJwt(secret);
    var cookies = new CookieParser(options.Flavor);
    var sessionSecret = options.Env["SESSION_SECRET"];
    var cookieMiddleware = string.IsNullOrEmpty(sessionSecret) ? cookies.Create() : cookies.Create([sessionSecret]);
    var corsFactory = new CorsMiddleware(options.Flavor, options.Env);
    var corsDefaults = new CorsDefaults(options.Env);
    var corsMiddleware = corsFactory.Create(new JsonObject
    {
      ["origin"] = System.Text.Json.JsonSerializer.SerializeToNode(corsDefaults.Origins),
      ["credentials"] = true,
      ["exposedHeaders"] = corsDefaults.ExposedHeaders,
    }, corsDefaults.Allows);
    var bodyParser = new BodyParser(options.Flavor);

    var envValues = options.Env.AsEnumerable()
      .ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal);
    options.Bonds.Bond("config", new EnvironmentConfig(envValues));
    if (options.Pool != null && options.Store != null)
    {
      options.Bonds.Bond("database", options.Pool);
      options.Bonds.Bond("datastore", options.Store);
    }
    options.Bonds.Bond("jwt:async", jwt);
    options.Bonds.Bond("password", new ScryptPasswords());
    options.Bonds.Bond("rate-limit", options.RateLimit ?? new MemoryRateLimit());
    options.Bonds.Bond("email", options.Email ?? new EmailCapture(new Activity(options.Bonds, Microsoft.Extensions.Logging.Abstractions.NullLogger<Activity>.Instance), options.Bonds));
    options.Bonds.Bond("middleware:body-parser", bodyParser.Default());
    options.Bonds.Bond("middleware:body-parser:json-factory", (ParserFactory)(args =>
      args.Length > 0 && args[0] is JsonObject obj ? bodyParser.Create(obj) : bodyParser.Create()));
    if (options.Flavor != MiddlewareFlavor.Hono)
      options.Bonds.Bond("middleware:body-parser:upload-factory", (ParserFactory)(args =>
        MultipartUploads.Create((UploadParserOptions)args[0]!)));
    options.Bonds.Bond("middleware:cookie-parser", cookieMiddleware);
    options.Bonds.Bond("middleware:cookie-parser:factory", (ParserFactory)(args =>
      args.Length == 0 || args[0] == null ? cookies.Create()
        : args[0] is string single ? cookies.Create([single])
        : cookies.Create(((IEnumerable<string>)args[0]!).ToArray())));
    options.Bonds.Bond("middleware:cors", corsMiddleware);
    options.Bonds.Bond("middleware:cors:factory", (ParserFactory)(args =>
      corsFactory.Create(args.Length > 0 && args[0] is JsonObject obj ? obj : new JsonObject())));
  }

  public static string? GetUserId(HttpContext context) =>
    context.Items.TryGetValue("session.userId", out var item) && item is string id && !string.IsNullOrEmpty(id)
      ? id
      : context.User.FindFirstValue(ClaimTypes.NameIdentifier);

  public static async Task<string?> RequireUserAsync(HttpContext context)
  {
    var id = GetUserId(context);
    if (!string.IsNullOrEmpty(id)) return id;
    context.Response.StatusCode = 401;
    await context.Response.WriteAsJsonAsync(new { error = "Unauthorized" });
    return null;
  }

  public static HttpMiddleware RequireAuth() => async (context, next) =>
  {
    if (string.IsNullOrEmpty(GetUserId(context)))
    {
      context.Response.StatusCode = 401;
      await context.Response.WriteAsJsonAsync(new { error = "Unauthorized" });
      return;
    }
    await next(context);
  };

  public static string? GetParamId(HttpContext context, string name = "id") =>
    context.Request.RouteValues.TryGetValue(name, out var value) ? value?.ToString() : null;

  public static async Task<AuthzResult> RequireOwnershipAsync(
    IDataStore store,
    string table,
    string id,
    string userId,
    string ownerColumn = "owner_id")
  {
    var row = await store.FindById(table, id);
    if (row == null) return new(false, null, 404);
    var actual = row[ownerColumn]?.ToString();
    if (!string.Equals(actual, userId, StringComparison.Ordinal)) return new(false, null, 404);
    return new(true, row, 200);
  }

  public static Task<AuthzResult> RequireUserOwnershipAsync(
    IDataStore store,
    string table,
    string id,
    string userId) => RequireOwnershipAsync(store, table, id, userId, "user_id");

  public static async Task WriteValidationErrorAsync(HttpContext context, object issues)
  {
    context.Response.StatusCode = 400;
    await context.Response.WriteAsJsonAsync(new { error = "Validation failed", issues });
  }

  public static async Task WriteInternalErrorAsync(HttpContext context)
  {
    context.Response.StatusCode = 500;
    await context.Response.WriteAsJsonAsync(new { error = "Internal server error" });
  }

  public static bool IsValidIdParam(string? id) => !string.IsNullOrEmpty(id);

  public static bool IsValidUuidParam(string? id) =>
    !string.IsNullOrEmpty(id) &&
    System.Text.RegularExpressions.Regex.IsMatch(
      id,
      @"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
      System.Text.RegularExpressions.RegexOptions.IgnoreCase);

  public static IReadOnlyDictionary<string, DerivedBillingPlan> DerivePlansFromTiers(
    IReadOnlyList<PricingTier> tiers,
    IReadOnlyDictionary<string, string> planKeys)
  {
    var derived = new Dictionary<string, DerivedBillingPlan>(StringComparer.Ordinal);
    foreach (var tier in tiers)
    {
      foreach (var price in tier.Prices)
      {
        if (string.IsNullOrEmpty(price.StripePriceId)) continue;
        var period = string.Equals(price.Period, "year", StringComparison.Ordinal) ? "year" : "month";
        var planKeysKey = $"{tier.Key}{(period == "year" ? "Yearly" : "Monthly")}";
        if (!planKeys.TryGetValue(planKeysKey, out var planKey) || string.IsNullOrEmpty(planKey))
          continue;
        derived[planKey] = new DerivedBillingPlan(
          PlanKey: planKey,
          PlatformKey: "stripe",
          PlatformProductId: "",
          PlatformPriceIds: [price.StripePriceId],
          Alias: period == "year" ? "yearly" : "monthly",
          Period: period,
          Price: price.Price ?? "",
          AutoRenews: true,
          Title: tier.Name ?? tier.Key,
          Description: tier.Name ?? tier.Key);
      }
    }
    return derived;
  }

  public static void MapBillingRoutes(IEndpointRouteBuilder routes, BillingRouterOptions options)
  {
    void SyncPlans()
    {
      var derived = DerivePlansFromTiers(options.GetPricingTiers(), options.PlanKeys);
      if (derived.Count > 0) options.RegisterPlans?.Invoke(derived);
    }

    SyncPlans();

    routes.MapPost("/checkout", async (HttpContext ctx) =>
    {
      SyncPlans();
      var userId = await RequireUserAsync(ctx);
      if (userId == null) return;

      var body = BodyParser.Body(ctx) as JsonObject;
      if (body == null)
      {
        try { body = await ctx.Request.ReadFromJsonAsync<JsonObject>(); }
        catch { body = null; }
      }
      var priceId = body?["priceId"]?.GetValueKind() == System.Text.Json.JsonValueKind.String
        ? body["priceId"]!.GetValue<string>()
        : null;
      if (string.IsNullOrEmpty(priceId))
      {
        await WriteValidationErrorAsync(ctx, new[] { new { path = new[] { "priceId" }, message = "Required" } });
        return;
      }

      var validIds = options.GetPricingTiers()
        .SelectMany(t => t.Prices)
        .Select(p => p.StripePriceId)
        .Where(id => !string.IsNullOrEmpty(id))
        .ToHashSet(StringComparer.Ordinal);
      if (!validIds.Contains(priceId))
      {
        ctx.Response.StatusCode = 400;
        await ctx.Response.WriteAsJsonAsync(new { error = $"Unknown priceId \"{priceId}\"." });
        return;
      }

      var provider = options.Bonds.Get<ISubscriptionPayments>("payments", "stripe");
      if (provider == null)
      {
        ctx.Response.StatusCode = 503;
        await ctx.Response.WriteAsJsonAsync(new { error = "Billing provider unavailable. Try again later." });
        return;
      }

      var result = await provider.UpdateSubscription(userId, priceId);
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
      ctx.Response.StatusCode = 502;
      await ctx.Response.WriteAsJsonAsync(new { error = "Could not start checkout. Try again later." });
    });

    routes.MapPost("/cancel", async (HttpContext ctx) =>
    {
      var userId = await RequireUserAsync(ctx);
      if (userId == null) return;
      var provider = options.Bonds.Get<ISubscriptionPayments>("payments", "stripe");
      if (provider == null)
      {
        ctx.Response.StatusCode = 503;
        await ctx.Response.WriteAsJsonAsync(new { error = "Billing provider unavailable. Try again later." });
        return;
      }
      var ok = await provider.CancelSubscription(userId);
      if (!ok)
      {
        ctx.Response.StatusCode = 400;
        await ctx.Response.WriteAsJsonAsync(new { error = "No active subscription to cancel." });
        return;
      }
      await ctx.Response.WriteAsJsonAsync(new { canceled = true });
    });

    routes.MapGet("/status", async (HttpContext ctx) =>
    {
      var userId = await RequireUserAsync(ctx);
      if (userId == null) return;
      if (options.Entitlements == null)
      {
        ctx.Response.StatusCode = 503;
        await ctx.Response.WriteAsJsonAsync(new { error = "Entitlements provider unavailable." });
        return;
      }
      var tier = await options.Entitlements.GetEffectiveTier(userId);
      options.PlanKeys.TryGetValue("free", out var freeKey);
      await ctx.Response.WriteAsJsonAsync(new
      {
        planKey = tier.PlanKey,
        category = tier.Category,
        name = tier.Name,
        limits = tier.Limits,
        isFree = string.Equals(tier.PlanKey, freeKey, StringComparison.Ordinal),
      });
    });

    routes.MapGet("/tiers", (HttpContext ctx) => Results.Json(new
    {
      data = options.GetPricingTiers(),
    }));
  }
}
