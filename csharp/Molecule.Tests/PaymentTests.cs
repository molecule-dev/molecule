using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
namespace Molecule.Tests;

public class PaymentTests
{
  private sealed class Clock(long ms = 1706703300000) : TimeProvider
  {
    public long NowMs { get; set; } = ms;
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(NowMs);
  }
  private sealed class Unsupported : IPaymentProvider { public string ProviderName => "other"; }
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private static void Compare(JsonNode? reference, object? actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual, Options);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, observed {observed}");
  }
  private static async Task<JsonObject?> CaptureErrAsync(Func<Task> action)
  {
    try
    {
      await action();
      return null;
    }
    catch (Exception e)
    {
      var pe = e as PaymentException;
      return new JsonObject
      {
        ["isCaptureError"] = CapturePayments.IsPaymentsCaptureError(e),
        ["errorKey"] = pe?.ErrorKey,
        ["statusCode"] = pe?.StatusCode,
        ["message"] = e.Message,
      };
    }
  }
  private static Task<JsonObject?> CaptureErr(Action action) => CaptureErrAsync(() => { action(); return Task.CompletedTask; });

  [Fact]
  public async Task PublishedRedirects()
  {
    var expected = JsonNode.Parse(await Published.Run("payments.mjs"))!;
    Assert.Equal(36, expected["cases"]!.AsArray().Count);
    foreach (var row in expected["cases"]!.AsArray())
    {
      var config = new ConfigurationBuilder().AddInMemoryCollection(row!["config"]!.Deserialize<Dictionary<string, string?>>()!).Build();
      var api = new Payments(config);
      Compare(row["redirect"], api.ResolveCheckoutRedirectUrls(row["provider"]!.ToString(), row["sessionIdToken"]!.ToString()));
      Compare(row["urls"], row["paths"]!.Deserialize<string[]>()!.Select(api.ResolveBillingPortalReturnUrl));
    }
    Compare(expected["active"], expected["status"]!.Deserialize<string[]>()!.Select(Payments.IsActiveStatus));
    Compare(expected["configErrors"], expected["errors"]!.Deserialize<JsonElement[]>()!.Select(error => Payments.IsConfigNotConfiguredError(error)));
  }
  [Fact]
  public async Task PublishedCapture()
  {
    var expected = JsonNode.Parse(await Published.Run("payments.mjs"))!;
    var config = new ConfigurationBuilder().AddInMemoryCollection(expected["cases"]!.AsArray().Last()!["config"]!.Deserialize<Dictionary<string, string?>>()!).Build();
    Assert.Equal(2, expected["results"]!.AsArray().Count);
    foreach (var row in expected["results"]!.AsArray())
    {
      var auto = row!["autoCompleteCheckout"]!.GetValue<bool>();
      var store = new CapturePayments(new(config), new Clock(), new Dictionary<string, CapturePrice> { { "basic", new("X", UnitAmount: 1200) }, { "pro", new("Y", "year", 2400) } }, auto, true);
      Task<SubscriptionUpdateResult> Update(string plan, int quantity = 2) => store.UpdateSubscription("one", plan, quantity: quantity);
      List<object?> events = [await store.CreatePortalSession("one"), await Update("missing"), await Update("basic"), await Update("basic")];
      var first = store.Sessions().First().Id;
      if (!auto)
      {
        events.Add(await store.VerifySubscription(first));
        events.Add(store.CompleteCheckout(first, true));
        events.Add(await Update("basic"));
        store.CompleteCheckout(store.Sessions().Last().Id);
      }
      var session = store.Sessions().Last();
      var id = session.SubscriptionId!;
      events.AddRange([await store.VerifySubscription(session.Id), await store.VerifySubscription(id), await store.CreatePortalSession("one"), await Update("pro", 3), store.FailRenewal(id), await store.VerifySubscription(id), await Update("basic"), store.RenewSubscription(id), await store.CancelSubscription("one"), await store.VerifySubscription(id), store.Refund(id, reason: "other"), await store.VerifySubscription(id)]);
      var setup = await store.CreateSetupIntent(session.CustomerId);
      events.Add(setup);
      var method = store.ConfirmSetupIntent(setup.Id);
      events.AddRange([await store.GetPaymentMethod(method.Id), await store.DetachPaymentMethod(method.Id), await store.DetachPaymentMethod(method.Id), await store.GetPaymentMethod(method.Id)]);
      Assert.Equal(row["events"]!.AsArray().Count, events.Count);
      for (var i = 0; i < events.Count; i++) Compare(row["events"]![i], events[i]);
      Compare(row["sessions"], store.Sessions());
      Compare(row["subscriptions"], store.Subscriptions());
    }

    // Extended capture contracts
    {
      var ext = expected["extended"]!.AsObject();
      var clock = new Clock(DateTimeOffset.Parse("2024-06-01T00:00:00Z").ToUnixTimeMilliseconds());
      var ledger = new PaymentsCaptureLedger();
      var store = new CapturePayments(
        new Payments(config),
        clock,
        new Dictionary<string, CapturePrice>
        {
          ["daily"] = new("P_DAY", "day", 500, "eur"),
          ["weekly"] = new("P_WEEK", "week", 2000, "usd"),
        },
        ledger: ledger,
        environment: _ => null);

      Assert.Equal(ext["meta"]!["isCapture"]!.GetValue<bool>(), store.IsCapture);
      Assert.Equal(ext["meta"]!["webhookSecret"]!.ToString(), store.WebhookSecret);

      // Day & week intervals + renew
      await store.UpdateSubscription("u_day", "daily", quantity: 1);
      var daySub = ledger.Subscriptions[0];
      var dayRenewed = store.RenewSubscription(daySub.Id);

      await store.UpdateSubscription("u_week", "weekly", quantity: 2);
      var weekSub = ledger.Subscriptions[1];
      var weekRenewed = store.RenewSubscription(weekSub.Id);

      // Refund with cancel: false & explicit amount, plus unlisted price refund (amount: null)
      var partialRefund = store.Refund(weekSub.Id, amount: 750, reason: "partial", cancel: false);
      var weekAfterPartial = await store.VerifySubscription(weekSub.Id);

      await store.UpdateSubscription("u_unlisted", "unlisted_plan", quantity: 1);
      var unlistedSub = ledger.Subscriptions[2];
      var unlistedRefund = store.Refund(unlistedSub.Id, cancel: false);

      // Settle on period end after cancelSubscription
      await store.CancelSubscription("u_day");
      var dayBeforeExpiry = await store.VerifySubscription(daySub.Id);
      clock.NowMs = dayRenewed.CurrentPeriodEnd * 1000;
      var dayAtExpiry = await store.VerifySubscription(daySub.Id);
      var dayAfterSettle = store.GetCaptured().Subscriptions.Single(s => s.Id == daySub.Id);
      var newCheckoutAfterSettle = await store.UpdateSubscription("u_day", "daily", quantity: 1);

      var intervals = ext["intervalsAndSettle"]!.AsObject();
      Compare(intervals["daySub"], daySub);
      Compare(intervals["dayRenewed"], dayRenewed);
      Compare(intervals["weekSub"], weekSub);
      Compare(intervals["weekRenewed"], weekRenewed);
      Compare(intervals["partialRefund"], partialRefund);
      Compare(intervals["weekAfterPartial"], weekAfterPartial);
      Compare(intervals["unlistedRefund"], unlistedRefund);
      Compare(intervals["dayBeforeExpiry"], dayBeforeExpiry);
      Compare(intervals["dayAtExpiry"], dayAtExpiry);
      Compare(intervals["dayAfterSettle"], dayAfterSettle);
      Compare(intervals["newCheckoutAfterSettle"], newCheckoutAfterSettle);

      // CreateSetupIntent without customerId + custom card fields + portal returnUrl
      var autoSetup = await store.CreateSetupIntent(metadata: new Dictionary<string, string> { ["userId"] = "u_card", ["tier"] = "gold" });
      var customCard = store.ConfirmSetupIntent(autoSetup.Id, brand: "mastercard", last4: "1111", expMonth: 6, expYear: 2030);
      var anonSetup = await store.CreateSetupIntent();
      var portalCustom = await store.CreatePortalSession("u_week", "https://app.example/billing");

      var setupAndPortal = ext["setupAndPortal"]!.AsObject();
      Compare(setupAndPortal["autoSetup"], autoSetup);
      Compare(setupAndPortal["customCard"], customCard);
      Compare(setupAndPortal["anonSetup"], anonSetup);
      Compare(setupAndPortal["portalCustom"], portalCustom);

      // BuildWebhookRequest & HandleWebhookEvent
      var subWebhookReq = store.BuildWebhookRequest(new("customer.subscription.updated", SubscriptionId: weekSub.Id));
      var sessionWebhookReq = store.BuildWebhookRequest(new("checkout.session.completed", CheckoutSessionId: ledger.CheckoutSessions[0].Id));
      var objWebhookReq = store.BuildWebhookRequest(new("invoice.paid", Object: new JsonObject { ["id"] = "in_1", ["paid"] = true }));
      var forgedWebhookReq = store.BuildWebhookRequest(new("customer.subscription.updated", SubscriptionId: weekSub.Id, Secret: "whsec_wrong"));
      var staleWebhookReq = store.BuildWebhookRequest(new("customer.subscription.updated", SubscriptionId: weekSub.Id, SignedAt: clock.NowMs - 400_000));

      var handledSub = await store.HandleWebhookEvent(subWebhookReq);
      var handledUpperHeader = await store.HandleWebhookEvent(
        sessionWebhookReq.RawBody,
        new Dictionary<string, string> { ["Stripe-Signature"] = sessionWebhookReq.Headers[CaptureWebhook.Header] });
      var handledForged = await store.HandleWebhookEvent(forgedWebhookReq);
      var handledStale = await store.HandleWebhookEvent(staleWebhookReq);
      var handledMissingSig = await store.HandleWebhookEvent(subWebhookReq.RawBody, new Dictionary<string, string>());
      const string badJsonBody = "{not-json";
      var handledBadJson = await store.HandleWebhookEvent(
        badJsonBody,
        new Dictionary<string, string> { [CaptureWebhook.Header] = CaptureWebhook.Sign(badJsonBody, store.WebhookSecret, clock.NowMs / 1000) });
      const string noTypeBody = "{\"id\":\"evt_notype\",\"data\":{}}";
      var handledNoType = await store.HandleWebhookEvent(
        noTypeBody,
        new Dictionary<string, string> { [CaptureWebhook.Header] = CaptureWebhook.Sign(noTypeBody, store.WebhookSecret, clock.NowMs / 1000) });

      var webhooksExp = ext["webhooks"]!.AsObject();
      Compare(webhooksExp["subWebhookReq"], subWebhookReq);
      Compare(webhooksExp["sessionWebhookReq"], sessionWebhookReq);
      Compare(webhooksExp["objWebhookReq"], objWebhookReq);
      Compare(webhooksExp["handledSub"], handledSub);
      Compare(webhooksExp["handledUpperHeader"], handledUpperHeader);
      Compare(webhooksExp["handledForged"], handledForged);
      Compare(webhooksExp["handledStale"], handledStale);
      Compare(webhooksExp["handledMissingSig"], handledMissingSig);
      Compare(webhooksExp["handledBadJson"], handledBadJson);
      Compare(webhooksExp["handledNoType"], handledNoType);

      // 404 / 409 / 501 error parity
      var errsExp = ext["errorCases"]!.AsObject();
      Compare(errsExp["completeMissing"], await CaptureErr(() => store.CompleteCheckout("cs_missing")));
      Compare(errsExp["completeAlready"], await CaptureErr(() => store.CompleteCheckout(ledger.CheckoutSessions[0].Id)));
      Compare(errsExp["renewMissing"], await CaptureErr(() => store.RenewSubscription("sub_missing")));
      Compare(errsExp["renewCanceled"], await CaptureErr(() => store.RenewSubscription(daySub.Id)));
      Compare(errsExp["failMissing"], await CaptureErr(() => store.FailRenewal("sub_missing")));
      Compare(errsExp["failCanceled"], await CaptureErr(() => store.FailRenewal(daySub.Id)));
      Compare(errsExp["refundMissing"], await CaptureErr(() => store.Refund("sub_missing")));
      Compare(errsExp["setupCustomerMissing"], await CaptureErrAsync(() => store.CreateSetupIntent("cus_missing")));
      Compare(errsExp["confirmMissing"], await CaptureErr(() => store.ConfirmSetupIntent("seti_missing")));
      Compare(errsExp["confirmAlready"], await CaptureErr(() => store.ConfirmSetupIntent(autoSetup.Id)));
      Compare(errsExp["webhookSubMissing"], await CaptureErr(() => store.BuildWebhookRequest(new("customer.subscription.updated", SubscriptionId: "sub_missing"))));
      Compare(errsExp["webhookSessionMissing"], await CaptureErr(() => store.BuildWebhookRequest(new("checkout.session.completed", CheckoutSessionId: "cs_missing"))));
      Compare(errsExp["webhookEmpty"], await CaptureErr(() => store.BuildWebhookRequest(new("x"))));
      Compare(errsExp["verifyReceipt"], await CaptureErrAsync(() => store.VerifyReceipt("rcpt", "prod_1")));
      Compare(errsExp["verifyPurchase"], await CaptureErrAsync(() => store.VerifyPurchase("tok", "prod_2")));
      Compare(errsExp["parseNotification"], await CaptureErrAsync(() => store.ParseNotification(JsonSerializer.SerializeToElement(new { kind = "apple" }))));

      // Full ledger snapshot, Clear(), snapshot immutability, and counter reset
      var fullSnapshot = store.GetCaptured();
      Compare(ext["fullSnapshot"], fullSnapshot);
      store.Clear();
      Compare(ext["emptyAfterClear"], store.GetCaptured());
      Assert.Equal(fullSnapshot.Customers.Length, ext["fullSnapshot"]!["customers"]!.AsArray().Count);
      await store.UpdateSubscription("u_fresh", "daily", quantity: 1);
      Assert.Equal(ext["firstIdAfterClear"]!.ToString(), store.GetCaptured().CheckoutSessions[0].Id);

      // HttpRequest overload of HandleWebhookEvent
      var httpCtx = new DefaultHttpContext();
      httpCtx.Request.Headers[CaptureWebhook.Header] = subWebhookReq.Headers[CaptureWebhook.Header];
      await using var bodyStream = new MemoryStream(Encoding.UTF8.GetBytes(subWebhookReq.RawBody));
      httpCtx.Request.Body = bodyStream;
      Compare(webhooksExp["handledSub"], await store.HandleWebhookEvent(httpCtx.Request));
    }

    // Production dev-secret refusal guard
    {
      var prodExp = expected["productionGuard"]!.AsObject();
      Assert.Equal(CaptureWebhook.DefaultSecret, prodExp["defaultSecretConstant"]!.ToString());
      var prodClock = new Clock(DateTimeOffset.Parse("2024-06-01T00:00:00Z").ToUnixTimeMilliseconds());
      var defaultProd = new CapturePayments(
        new Payments(config),
        prodClock,
        ledger: new PaymentsCaptureLedger(),
        environment: k => k == "NODE_ENV" ? "production" : null);
      var req = defaultProd.BuildWebhookRequest(new("invoice.paid", Object: new JsonObject { ["id"] = "in_prod" }));
      Compare(prodExp["defaultSecretRefused"], await CaptureErrAsync(() => defaultProd.HandleWebhookEvent(req)));

      var customSecretProd = new CapturePayments(
        new Payments(config),
        prodClock,
        ledger: new PaymentsCaptureLedger(),
        webhookSecret: "whsec_real_prod_override",
        environment: k => k == "NODE_ENV" ? "production" : null);
      var reqCustom = customSecretProd.BuildWebhookRequest(new("invoice.paid", Object: new JsonObject { ["id"] = "in_prod_ok" }));
      Compare(prodExp["customSecretAccepted"], await customSecretProd.HandleWebhookEvent(reqCustom));

      var envSecretProd = new CapturePayments(
        new Payments(config),
        prodClock,
        ledger: new PaymentsCaptureLedger(),
        environment: k => k switch
        {
          "NODE_ENV" => "production",
          "PAYMENTS_CAPTURE_WEBHOOK_SECRET" => "whsec_env_prod_override",
          _ => null
        });
      var reqEnv = envSecretProd.BuildWebhookRequest(new("invoice.paid", Object: new JsonObject { ["id"] = "in_prod_env" }));
      Compare(prodExp["envSecretAccepted"], await envSecretProd.HandleWebhookEvent(reqEnv));
    }
  }
  [Fact]
  public async Task PublishedPortal()
  {
    var expected = JsonNode.Parse(await Published.Run("payments.mjs"))!;
    var file = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".db");
    try
    {
      await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development")
        .UseSetting("APP_ORIGIN", "https://app.example/").UseSetting("PAYMENTS_BILLING_RETURN_PATH", "home").UseSetting("injected:0", "@molecule/api-payments-capture").UseSetting("ConnectionStrings:Database", $"Data Source={file};Pooling=False"));
      using var client = application.CreateClient();
      var bonds = application.Services.GetRequiredService<Bonds>();
      bonds.Bond("payments", new Unsupported(), "other");
      var store = Assert.IsType<CapturePayments>(bonds.Require<IPaymentProvider>("payments", "stripe"));
      var response = await client.PostAsJsonAsync("/api/users", new { email = "test@example.org", password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      var id = (await response.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
      var rows = expected["portal"]!.AsArray();
      Assert.Equal(5, rows.Count);
      for (int i = 0; i < rows.Count; i++)
      {
        var row = rows[i]!;
        if (i == 2) await store.UpdateSubscription(id, "plan");
        var portal = await client.PostAsJsonAsync("/api/users/" + id + "/billing-portal/" + row["provider"], new { returnPath = row["returnPath"]!.ToString() });
        Assert.Equal(row["statusCode"]!.GetValue<int>(), (int)portal.StatusCode);
        Compare(row["body"], await portal.Content.ReadFromJsonAsync<JsonNode>());
      }
    }
    finally { File.Delete(file); }
  }
  [Fact]
  public async Task PublishedCaptureWebhooks()
  {
    var expected = JsonNode.Parse(await Published.Run("payment-hooks.mjs"))!;
    var constants = expected["constants"]!.AsObject();
    Assert.Equal(CaptureWebhook.Header, constants["header"]!.ToString());
    Assert.Equal(CaptureWebhook.DefaultSecret, constants["defaultSecret"]!.ToString());
    Assert.Equal(CaptureWebhook.DefaultToleranceSeconds, constants["defaultToleranceSeconds"]!.GetValue<int>());

    var secret = expected["secret"]!.ToString();
    var now = expected["now"]!.GetValue<long>();
    var rows = expected["rows"]!.AsArray();
    Assert.Equal(100, rows.Count);
    foreach (var row in rows)
    {
      var payload = row!["payload"]!.ToString();
      var signature = row["header"]!.ToString();
      Assert.Equal(signature, CaptureWebhook.Sign(payload, secret, now));
      Assert.Null(CaptureWebhook.Handle(payload + " ", signature, secret, now));
      Compare(row["result"], CaptureWebhook.Handle(payload, signature, secret, now));
    }
    Assert.Equal(30, expected["checks"]!.AsArray().Count);
    foreach (var row in expected["checks"]!.AsArray())
      Assert.Equal(row!["ok"]!.GetValue<bool>(), CaptureWebhook.Verify(rows[0]!["payload"]!.ToString(), row["signature"]!.ToString(), secret, now + row["delta"]!.GetValue<int>()));

    foreach (var row in expected["zeroTolerance"]!.AsArray())
      Assert.Equal(row!["ok"]!.GetValue<bool>(), CaptureWebhook.Verify(rows[0]!["payload"]!.ToString(), row["signature"]!.ToString(), secret, now + row["delta"]!.GetValue<int>(), tolerance: 0));

    foreach (var row in expected["eventTypeMap"]!.AsArray())
      Assert.Equal(row!["output"]!.ToString(), CaptureWebhook.MapCaptureEventType(row["input"]!.ToString()));

    foreach (var row in expected["statusMap"]!.AsArray())
      Assert.Equal(row!["output"]!.ToString(), CaptureWebhook.NormalizeCaptureStatus(row["input"]?.ToString()));
  }
}
