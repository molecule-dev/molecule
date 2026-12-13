using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;
using Xunit;

namespace Molecule.Tests;

public sealed class BillingRoutesTests
{
  private sealed class MemoryUserStore(Dictionary<string, JsonObject> rows) : IDataStore
  {
    public Task<JsonObject?> FindById(string table, object id) =>
      Task.FromResult(rows.TryGetValue(id.ToString()!, out var row) ? (JsonObject)row.DeepClone() : null);
    public Task<JsonObject?> FindOne(string table, JsonElement where) => Task.FromResult<JsonObject?>(null);
    public Task<JsonArray> FindMany(string table, JsonElement options = default) => Task.FromResult(new JsonArray());
    public Task<long> Count(string table, JsonElement where = default) => Task.FromResult(0L);
    public Task<MutationResult> Create(string table, JsonObject data) => Task.FromResult(new MutationResult(data, 1));
    public Task<MutationResult> UpdateById(string table, object id, JsonObject data) => Task.FromResult(new MutationResult(data, 1));
    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data) => Task.FromResult(new MutationResult(null, 0));
    public Task<MutationResult> DeleteById(string table, object id) => Task.FromResult(new MutationResult(null, 1));
    public Task<MutationResult> DeleteMany(string table, JsonElement where) => Task.FromResult(new MutationResult(null, 0));
  }

  private sealed class FakeBillingProvider(List<string> portalReturnUrls, bool supportsPortal) : IBillingRouteProvider
  {
    public bool SupportsCheckout => true;
    public bool SupportsCancel => true;
    public bool SupportsPortal => supportsPortal;

    public Task<SubscriptionUpdateResult>? UpdateSubscription(string userId, string newProductId)
    {
      if (userId == "u-cfg")
        throw new MoleculeTaggedException(503, "config.notConfigured", "Set STRIPE_SECRET_KEY");
      if (newProductId == "price_pro_yr")
        return Task.FromResult(new SubscriptionUpdateResult(true, Subscription: new SubscriptionState("2099-01-01T00:00:00Z", true)));
      return Task.FromResult(new SubscriptionUpdateResult(false, CheckoutUrl: $"https://checkout.stripe.test/{userId}/{newProductId}"));
    }

    public Task<bool>? CancelSubscription(string userId) => Task.FromResult(userId == "u-pro");

    public Task<BillingPortalSession?>? CreatePortalSession(string userId, string returnUrl)
    {
      portalReturnUrls.Add(returnUrl);
      return Task.FromResult<BillingPortalSession?>(new BillingPortalSession($"https://billing.stripe.test/session/{userId}"));
    }
  }

  [Fact]
  public async Task BillingRoutesMatchPublishedContract()
  {
    var expected = (await Published.RunJson("billing-routes.mjs")).AsObject();

    var emptyErr = Assert.Throws<InvalidOperationException>(() => BillingRoutes.DefineTiers([]));
    var dupErr = Assert.Throws<InvalidOperationException>(() => BillingRoutes.DefineTiers([
      new BillingTierDef("a", "A", []),
      new BillingTierDef("a", "A2", []),
    ]));

    var tiers = BillingRoutes.DefineTiers([
      new BillingTierDef("free", "Free", ["5 projects"], PriceMonthly: 0, Limits: new JsonObject { ["projects"] = 5 }),
      new BillingTierDef("pro_monthly", "Pro Monthly", ["Unlimited"], PriceMonthly: 1200, StripePriceId: "price_pro_mo", Limits: new JsonObject { ["projects"] = 100 }),
      new BillingTierDef("pro_yearly", "Pro Yearly", ["Unlimited"], PriceYearly: 9950, StripePriceId: "price_pro_yr", Limits: new JsonObject { ["projects"] = 100 }),
    ]);

    var unknownTierErr = Assert.Throws<InvalidOperationException>(() => tiers.RequireTier("missing"));
    var tc = expected["tierChecks"]!.AsObject();
    Assert.Equal(tc["emptyErr"]!.GetValue<string>(), emptyErr.Message);
    Assert.Equal(tc["dupErr"]!.GetValue<string>(), dupErr.Message);
    Assert.Equal(tc["unknownTierErr"]!.GetValue<string>(), unknownTierErr.Message);
    Assert.Equal(tc["atLeastProFree"]!.GetValue<bool>(), tiers.TierAtLeast("pro_monthly", "free"));
    Assert.Equal(tc["atLeastFreePro"]!.GetValue<bool>(), tiers.TierAtLeast("free", "pro_monthly"));
    Assert.Equal(tc["atLeastUnknown"]!.GetValue<bool>(), tiers.TierAtLeast("nope", "free"));

    var bonds = new Bonds([]);
    bonds.Bond("datastore", new MemoryUserStore(new()
    {
      ["u-free"] = new JsonObject { ["id"] = "u-free" },
      ["u-pro"] = new JsonObject { ["id"] = "u-pro", ["planKey"] = "pro_monthly", ["planExpiresAt"] = "2099-01-01T00:00:00Z" },
      ["u-expired"] = new JsonObject { ["id"] = "u-expired", ["planKey"] = "pro_monthly", ["planExpiresAt"] = "2020-01-01T00:00:00Z" },
    }));

    var env = new ConfigurationBuilder()
      .AddInMemoryCollection(new Dictionary<string, string?> { ["APP_ORIGIN"] = "https://app.example.com" })
      .Build();

    var portalReturnUrls = new List<string>();
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    builder.Logging.ClearProviders();
    await using var app = builder.Build();
    app.Use(async (ctx, next) =>
    {
      var uid = ctx.Request.Headers["x-test-user"].FirstOrDefault();
      if (!string.IsNullOrEmpty(uid)) ctx.Items["session.userId"] = uid;
      await next();
    });

    BillingRoutes.Map(app.MapGroup("/billing"), new BillingRoutesConfig(
      tiers, bonds, env, Provider: new FakeBillingProvider(portalReturnUrls, supportsPortal: true)));
    BillingRoutes.Map(app.MapGroup("/billing-no-provider"), new BillingRoutesConfig(tiers, bonds, env));
    BillingRoutes.Map(app.MapGroup("/billing-no-portal"), new BillingRoutesConfig(
      tiers, bonds, env, Provider: new FakeBillingProvider([], supportsPortal: false)));

    await app.StartAsync();
    var baseUrl = app.Urls.First();
    using var http = new HttpClient();

    async Task AssertCall(string key, HttpMethod method, string path, string? user = null, object? body = null)
    {
      using var req = new HttpRequestMessage(method, $"{baseUrl}{path}");
      if (user != null) req.Headers.TryAddWithoutValidation("x-test-user", user);
      if (body != null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
      using var res = await http.SendAsync(req);
      var json = JsonNode.Parse(await res.Content.ReadAsStringAsync())!;
      var exp = expected[key]!.AsObject();
      Assert.Equal(exp["status"]!.GetValue<int>(), (int)res.StatusCode);
      Assert.True(JsonNode.DeepEquals(exp["body"], json),
        $"{key} mismatch.\nExpected: {exp["body"]!.ToJsonString()}\nActual:   {json.ToJsonString()}");
    }

    await AssertCall("tiersWithProvider", HttpMethod.Get, "/billing/tiers");
    await AssertCall("tiersWithoutProvider", HttpMethod.Get, "/billing-no-provider/tiers");
    await AssertCall("statusUnauthed", HttpMethod.Get, "/billing/status");
    await AssertCall("statusFree", HttpMethod.Get, "/billing/status", "u-free");
    await AssertCall("statusPro", HttpMethod.Get, "/billing/status", "u-pro");
    await AssertCall("statusExpired", HttpMethod.Get, "/billing/status", "u-expired");
    await AssertCall("checkoutUnauthed", HttpMethod.Post, "/billing/checkout", null, new { priceId = "price_pro_mo" });
    await AssertCall("checkoutInvalid", HttpMethod.Post, "/billing/checkout", "u-free", new { });
    await AssertCall("checkoutUnknown", HttpMethod.Post, "/billing/checkout", "u-free", new { priceId = "price_bogus" });
    await AssertCall("checkoutUnavailable", HttpMethod.Post, "/billing-no-provider/checkout", "u-free", new { priceId = "price_pro_mo" });
    await AssertCall("checkoutRedirect", HttpMethod.Post, "/billing/checkout", "u-free", new { priceId = "price_pro_mo" });
    await AssertCall("checkoutUpdated", HttpMethod.Post, "/billing/checkout", "u-pro", new { priceId = "price_pro_yr" });
    await AssertCall("checkoutConfigErr", HttpMethod.Post, "/billing/checkout", "u-cfg", new { priceId = "price_pro_mo" });
    await AssertCall("cancelUnauthed", HttpMethod.Post, "/billing/cancel");
    await AssertCall("cancelOk", HttpMethod.Post, "/billing/cancel", "u-pro");
    await AssertCall("cancelNone", HttpMethod.Post, "/billing/cancel", "u-free");
    await AssertCall("portalUnauthed", HttpMethod.Post, "/billing/portal");
    await AssertCall("portalNotSupported", HttpMethod.Post, "/billing-no-portal/portal", "u-pro", new { returnPath = "/billing" });
    await AssertCall("portalRelativePath", HttpMethod.Post, "/billing/portal", "u-pro", new { returnPath = "/billing" });
    await AssertCall("portalSameOriginUrl", HttpMethod.Post, "/billing/portal", "u-pro", new { returnUrl = "https://app.example.com/settings" });
    await AssertCall("portalOpenRedirectBlocked", HttpMethod.Post, "/billing/portal", "u-pro", new { returnUrl = "https://evil.example.com/phish" });
    await AssertCall("portalProtocolRelativeBlocked", HttpMethod.Post, "/billing/portal", "u-pro", new { returnPath = "//evil.example.com/phish" });

    var expUrls = expected["portalReturnUrls"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
    Assert.Equal(expUrls, portalReturnUrls);

    var expSecrets = expected["secrets"]!.AsArray();
    Assert.Equal(expSecrets.Count, BillingRoutes.SecretDefinitions.Count);
    for (var i = 0; i < expSecrets.Count; i++)
    {
      var s = expSecrets[i]!.AsObject();
      var a = BillingRoutes.SecretDefinitions[i];
      Assert.Equal(s["key"]!.GetValue<string>(), a.Key);
      Assert.Equal(s["description"]!.GetValue<string>(), a.Description);
      Assert.Equal(s["required"]!.GetValue<bool>(), a.Required);
      Assert.Equal(s["helpUrl"]!.GetValue<string>(), a.HelpUrl);
      Assert.Equal(s["example"]!.GetValue<string>(), a.Example);
    }
  }
}
