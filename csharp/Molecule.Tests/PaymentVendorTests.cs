using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace Molecule.Tests;

public sealed class PaymentVendorTests
{
  private const long FutureMs = 4070908800000L; // 2099-01-01T00:00:00.000Z
  private const long FutureSec = FutureMs / 1000L;
  private const string FutureIso = "2099-01-01T00:00:00.000Z";
  private const long PastMs = 1577836800000L; // 2020-01-01T00:00:00.000Z
  private const long PastSec = PastMs / 1000L;
  private const string PastIso = "2020-01-01T00:00:00.000Z";

  private static IConfiguration Config(Dictionary<string, string?>? values = null) =>
    new ConfigurationBuilder().AddInMemoryCollection(values ?? new Dictionary<string, string?>()).Build();

  private static JsonElement ToElement(JsonNode node) => JsonSerializer.SerializeToElement(node);

  private static async Task<(WebApplication App, string Url)> StartStubAsync(
    Func<HttpContext, string, (int Status, string Body)> handler)
  {
    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();
    app.Run(async ctx =>
    {
      using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      var (status, resp) = handler(ctx, body);
      ctx.Response.StatusCode = status;
      if (status != 204)
      {
        ctx.Response.ContentType = "application/json";
        await ctx.Response.WriteAsync(resp);
      }
    });
    await app.StartAsync();
    var url = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
    return (app, url);
  }

  private static void AssertVerifiedMatches(JsonNode? expected, VerifiedSubscription? actual)
  {
    if (expected == null)
    {
      Assert.Null(actual);
      return;
    }
    Assert.NotNull(actual);
    Assert.Equal(expected["productId"]?.GetValue<string>(), actual.ProductId);
    Assert.Equal(expected["priceId"]?.GetValue<string>(), actual.PriceId);
    Assert.Equal(expected["transactionId"]?.GetValue<string>(), actual.TransactionId);
    Assert.Equal(expected["expiresAt"]?.GetValue<string>(), actual.ExpiresAt);
    Assert.Equal(expected["autoRenews"]?.GetValue<bool>(), actual.AutoRenews);
    var actualData = actual.Data is JsonNode jn ? jn : JsonSerializer.SerializeToNode(actual.Data);
    Assert.True(JsonNode.DeepEquals(expected["data"], actualData), $"expected data {expected["data"]} got {actualData}");
  }

  private static void AssertWebhookMatches(JsonNode? expected, PaymentWebhook? actual)
  {
    if (expected == null)
    {
      Assert.Null(actual);
      return;
    }
    Assert.NotNull(actual);
    Assert.Equal(expected["type"]!.GetValue<string>(), actual.Type);
    var actualSub = actual.Subscription.HasValue ? JsonNode.Parse(actual.Subscription.Value.GetRawText()) : null;
    var expectedObj = expected.AsObject();
    JsonNode? expectedSub;
    if (expectedObj.ContainsKey("subscription") || expectedObj.Count == 1)
    {
      expectedSub = expectedObj["subscription"];
    }
    else
    {
      var flat = expectedObj.DeepClone().AsObject();
      flat.Remove("type");
      expectedSub = flat;
    }
    Assert.True(JsonNode.DeepEquals(expectedSub, actualSub), $"expected sub {expectedSub} got {actualSub}");
  }

  private static void AssertConfigErrorMatches(JsonNode expected, PaymentException ex)
  {
    Assert.True(Payments.IsConfigNotConfiguredError(ex));
    Assert.Equal(expected["statusCode"]!.GetValue<int>(), ex.StatusCode);
    Assert.Equal(expected["errorKey"]!.GetValue<string>(), ex.ErrorKey);
    Assert.Equal(expected["message"]!.GetValue<string>(), ex.Message);
  }

  private static string SignHmac(string payload, string secret, long tsSec) =>
    $"t={tsSec},v1={Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes($"{tsSec}.{payload}")))}";

  private static Dictionary<string, string> ParseFormBody(string body)
  {
    var parsed = QueryHelpers.ParseQuery(body);
    var dict = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var pair in parsed)
      dict[pair.Key] = pair.Value.ToString();
    return dict;
  }

  [Fact]
  public async Task ApplePaymentsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("payment-vendors.mjs", "{\"mode\":\"apple\"}");

    using var http = new HttpClient();
    var unconfigured = new ApplePayments(http, Config());
    Assert.Equal(expected["meta"]!["providerName"]!.GetValue<string>(), unconfigured.ProviderName);
    Assert.Equal(expected["meta"]!["verifyFlow"]!.GetValue<string>(), unconfigured.VerifyFlow);
    Assert.Equal(expected["meta"]!["notificationFlow"]!.GetValue<string>(), unconfigured.NotificationFlow);
    Assert.Equal(
      expected["meta"]!["rootCaSha256"]!.GetValue<string>(),
      Convert.ToHexStringLower(SHA256.HashData(ApplePayments.AppleRootCaG3Der)));

    var missingEx = await Assert.ThrowsAsync<PaymentException>(() => unconfigured.VerifyReceipt("rcpt", "com.app.pro"));
    AssertConfigErrorMatches(expected["missingSecretErr"]!, missingEx);

    foreach (var pair in expected["statusDescriptions"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), ApplePayments.DescribeAppleStatus(int.Parse(pair.Key, CultureInfo.InvariantCulture)));

    var activeSub = new JsonObject
    {
      ["quantity"] = "1",
      ["product_id"] = "com.app.pro",
      ["transaction_id"] = "tx_2",
      ["original_transaction_id"] = "orig_1",
      ["purchase_date_ms"] = PastMs.ToString(CultureInfo.InvariantCulture),
      ["expires_date_ms"] = FutureMs.ToString(CultureInfo.InvariantCulture),
      ["is_trial_period"] = "false",
    };
    var trialSub = activeSub.DeepClone().AsObject();
    trialSub["product_id"] = "com.app.trial";
    trialSub["original_transaction_id"] = "orig_trial";
    trialSub["is_trial_period"] = "true";

    var canceledSub = activeSub.DeepClone().AsObject();
    canceledSub["original_transaction_id"] = "orig_cancel";
    canceledSub["cancellation_date"] = "2026-01-01 00:00:00 Etc/GMT";
    canceledSub["cancellation_date_ms"] = (PastMs + 1000L).ToString(CultureInfo.InvariantCulture);

    var expiredSub = activeSub.DeepClone().AsObject();
    expiredSub["original_transaction_id"] = "orig_exp";
    expiredSub["expires_date_ms"] = PastMs.ToString(CultureInfo.InvariantCulture);

    var receiptResp = new JsonObject
    {
      ["status"] = 0,
      ["environment"] = "Production",
      ["receipt"] = new JsonObject
      {
        ["bundle_id"] = "com.app.real",
        ["in_app"] = new JsonArray(expiredSub.DeepClone(), activeSub.DeepClone()),
      },
      ["latest_receipt_info"] = new JsonArray(expiredSub.DeepClone(), activeSub.DeepClone()),
      ["pending_renewal_info"] = new JsonArray(new JsonObject
      {
        ["original_transaction_id"] = "orig_1",
        ["auto_renew_status"] = "0",
      }),
    };

    var helpers = expected["helpers"]!;
    Assert.Equal(helpers["latestTxId"]!.GetValue<string>(), ApplePayments.GetLatestSubscription(receiptResp)?["transaction_id"]?.GetValue<string>());
    Assert.Equal(helpers["autoRenewFalse"]!.GetValue<bool>(), ApplePayments.GetAutoRenewStatus(receiptResp, "orig_1"));
    Assert.Equal(helpers["isActiveTrue"]!.GetValue<bool>(), ApplePayments.IsSubscriptionActive(activeSub));
    Assert.Equal(helpers["isActiveCanceled"]!.GetValue<bool>(), ApplePayments.IsSubscriptionActive(canceledSub));
    Assert.Equal(helpers["isActiveExpired"]!.GetValue<bool>(), ApplePayments.IsSubscriptionActive(expiredSub));
    Assert.True(JsonNode.DeepEquals(helpers["normActiveWithRenewal"], ApplePayments.NormalizeSubscription(activeSub, receiptResp)));
    Assert.True(JsonNode.DeepEquals(helpers["normActiveInferred"], ApplePayments.NormalizeSubscription(activeSub)));
    Assert.True(JsonNode.DeepEquals(helpers["normTrial"], ApplePayments.NormalizeSubscription(trialSub)));
    Assert.True(JsonNode.DeepEquals(helpers["normCanceled"], ApplePayments.NormalizeSubscription(canceledSub)));
    Assert.True(JsonNode.DeepEquals(helpers["normExpired"], ApplePayments.NormalizeSubscription(expiredSub)));

    var requestCount = 0;
    var (app, url) = await StartStubAsync((ctx, body) =>
    {
      requestCount++;
      var payload = JsonNode.Parse(body)!.AsObject();
      var r = payload["receipt-data"]!.GetValue<string>();
      var isSandboxPath = ctx.Request.Path.Value == "/sandbox";
      if (r == "rcpt_active") return (200, receiptResp.ToJsonString());
      if (r == "rcpt_sandbox")
      {
        if (isSandboxPath)
        {
          var sb = receiptResp.DeepClone().AsObject();
          sb["environment"] = "Sandbox";
          return (200, sb.ToJsonString());
        }
        return (200, "{\"status\":21007}");
      }
      if (r == "rcpt_wrong_bundle")
      {
        var wb = receiptResp.DeepClone().AsObject();
        wb["receipt"] = new JsonObject { ["bundle_id"] = "com.evil.other" };
        return (200, wb.ToJsonString());
      }
      if (r == "rcpt_21004") return (200, "{\"status\":21004}");
      if (r == "rcpt_canceled")
      {
        var c = new JsonObject
        {
          ["status"] = 0,
          ["environment"] = "Production",
          ["receipt"] = new JsonObject { ["bundle_id"] = "com.app.real" },
          ["latest_receipt_info"] = new JsonArray(canceledSub.DeepClone()),
        };
        return (200, c.ToJsonString());
      }
      if (r == "rcpt_expired")
      {
        var e = new JsonObject
        {
          ["status"] = 0,
          ["environment"] = "Production",
          ["receipt"] = new JsonObject { ["bundle_id"] = "com.app.real" },
          ["latest_receipt_info"] = new JsonArray(expiredSub.DeepClone()),
        };
        return (200, e.ToJsonString());
      }
      return (200, "{\"status\":21002}");
    });
    await using var _ = app;

    var apple = new ApplePayments(
      http,
      sharedSecret: "apple_secret_test",
      bundleId: "com.app.real",
      allowSandbox: false,
      productionUrl: $"{url}/prod",
      sandboxUrl: $"{url}/sandbox");
    var appleSandbox = new ApplePayments(
      http,
      sharedSecret: "apple_secret_test",
      bundleId: "com.app.real",
      allowSandbox: true,
      productionUrl: $"{url}/prod",
      sandboxUrl: $"{url}/sandbox");

    var verify = expected["verify"]!;
    AssertVerifiedMatches(verify["verifiedActive"], await apple.VerifyReceipt("rcpt_active", "com.app.pro"));
    AssertVerifiedMatches(verify["verifiedWrongProduct"], await apple.VerifyReceipt("rcpt_active", "com.app.other"));
    var sbRawEx = await Assert.ThrowsAsync<InvalidOperationException>(() => apple.VerifyReceiptRawAsync("rcpt_sandbox"));
    Assert.Equal(verify["sandboxRawErr"]!["message"]!.GetValue<string>(), sbRawEx.Message);
    AssertVerifiedMatches(verify["verifiedSandboxBlocked"], await apple.VerifyReceipt("rcpt_sandbox", "com.app.pro"));
    AssertVerifiedMatches(verify["verifiedSandboxAllowed"], await appleSandbox.VerifyReceipt("rcpt_sandbox", "com.app.pro"));
    var wbRawEx = await Assert.ThrowsAsync<InvalidOperationException>(() => apple.VerifyReceiptRawAsync("rcpt_wrong_bundle"));
    Assert.Equal(verify["wrongBundleRawErr"]!["message"]!.GetValue<string>(), wbRawEx.Message);
    AssertVerifiedMatches(verify["verifiedWrongBundle"], await apple.VerifyReceipt("rcpt_wrong_bundle", "com.app.pro"));
    AssertVerifiedMatches(verify["verified21004"], await apple.VerifyReceipt("rcpt_21004", "com.app.pro"));
    AssertVerifiedMatches(verify["verifiedCanceled"], await apple.VerifyReceipt("rcpt_canceled", "com.app.pro"));

    var v1 = expected["v1"]!;
    AssertWebhookMatches(v1["v1Renew"], await apple.ParseNotification(ToElement(new JsonObject
    {
      ["notification_type"] = "DID_RENEW",
      ["unified_receipt"] = new JsonObject { ["latest_receipt"] = "rcpt_active" },
    })));
    AssertWebhookMatches(v1["v1Cancel"], await apple.ParseNotification(ToElement(new JsonObject
    {
      ["notification_type"] = "CANCEL",
      ["latest_receipt"] = "rcpt_canceled",
    })));
    AssertWebhookMatches(v1["v1Test"], await apple.ParseNotification(ToElement(new JsonObject
    {
      ["notification_type"] = "TEST",
      ["latest_receipt"] = "rcpt_active",
    })));
    AssertWebhookMatches(v1["v1RenewExpired"], await apple.ParseNotification(ToElement(new JsonObject
    {
      ["notification_type"] = "DID_RENEW",
      ["latest_receipt"] = "rcpt_expired",
    })));
    Assert.Equal(verify["requestCount"]!.GetValue<int>(), requestCount);

    var v2 = expected["v2"]!;
    var rootDer = Convert.FromBase64String(v2["rootDerB64"]!.GetValue<string>());
    var untrustedDer = Convert.FromBase64String(v2["untrustedRootDerB64"]!.GetValue<string>());

    var decoded = ApplePayments.DecodeAndVerifyJws(v2["sampleJws"]!.GetValue<string>(), rootDer);
    Assert.True(JsonNode.DeepEquals(v2["decodedSample"], decoded));

    var tamperedEx = Assert.Throws<InvalidOperationException>(() =>
      ApplePayments.DecodeAndVerifyJws(v2["tamperedJws"]!.GetValue<string>(), rootDer));
    Assert.Equal(v2["tamperedErr"]!["message"]!.GetValue<string>(), tamperedEx.Message);

    var wrongAlgEx = Assert.Throws<InvalidOperationException>(() =>
      ApplePayments.DecodeAndVerifyJws(v2["wrongAlgJws"]!.GetValue<string>(), rootDer));
    Assert.Equal(v2["wrongAlgErr"]!["message"]!.GetValue<string>(), wrongAlgEx.Message);

    var expiredEx = Assert.Throws<InvalidOperationException>(() =>
      ApplePayments.DecodeAndVerifyJws(v2["expiredLeafJws"]!.GetValue<string>(), rootDer));
    Assert.True(v2["expiredLeafErr"]!["threw"]!.GetValue<bool>());
    Assert.StartsWith("JWS x5c[0] (", expiredEx.Message, StringComparison.Ordinal);
    Assert.EndsWith("is expired or not yet valid.", expiredEx.Message, StringComparison.Ordinal);

    var untrustedEx = Assert.Throws<InvalidOperationException>(() =>
      ApplePayments.DecodeAndVerifyJws(v2["sampleJws"]!.GetValue<string>(), untrustedDer));
    Assert.Equal(v2["untrustedRootErr"]!["message"]!.GetValue<string>(), untrustedEx.Message);

    AssertWebhookMatches(v2["v2Renew"], apple.ParseV2Notification(v2["v2RenewJws"]!.GetValue<string>(), rootDer));
    AssertWebhookMatches(v2["v2Test"], apple.ParseV2Notification(v2["v2TestJws"]!.GetValue<string>(), rootDer));
    AssertWebhookMatches(v2["v2SandboxBlocked"], apple.ParseV2Notification(v2["v2SandboxJws"]!.GetValue<string>(), rootDer));
    AssertWebhookMatches(v2["v2SandboxAllowed"], appleSandbox.ParseV2Notification(v2["v2SandboxJws"]!.GetValue<string>(), rootDer));
  }

  [Fact]
  public async Task GooglePaymentsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("payment-vendors.mjs", "{\"mode\":\"google\"}");

    using var http = new HttpClient();
    using var rsa = RSA.Create(2048);
    var keyPem = rsa.ExportPkcs8PrivateKeyPem();

    var unconfigured = new GooglePayments(http, Config());
    Assert.Equal(expected["meta"]!["providerName"]!.GetValue<string>(), unconfigured.ProviderName);
    Assert.Equal(expected["meta"]!["verifyFlow"]!.GetValue<string>(), unconfigured.VerifyFlow);
    Assert.Equal(expected["meta"]!["notificationFlow"]!.GetValue<string>(), unconfigured.NotificationFlow);

    var cfgErrs = expected["configErrors"]!;
    var missingKeyEx = await Assert.ThrowsAsync<PaymentException>(() => unconfigured.VerifyPurchase("tok", "pro_monthly"));
    AssertConfigErrorMatches(cfgErrs["missingKeyErr"]!, missingKeyEx);

    var badJsonProvider = new GooglePayments(http, serviceKeyJson: "{not-json");
    var badJsonEx = await Assert.ThrowsAsync<InvalidOperationException>(() => badJsonProvider.VerifySubscriptionAsync("pro_monthly", "tok"));
    Assert.Equal(cfgErrs["badKeyJsonErr"]!["message"]!.GetValue<string>(), badJsonEx.Message);

    var activeGoogleSub = new JsonObject
    {
      ["subscriptionState"] = "SUBSCRIPTION_STATE_ACTIVE",
      ["startTime"] = PastIso,
      ["acknowledgementState"] = "ACKNOWLEDGEMENT_STATE_PENDING",
      ["lineItems"] = new JsonArray(new JsonObject
      {
        ["productId"] = "pro_monthly",
        ["expiryTime"] = FutureIso,
        ["latestSuccessfulOrderId"] = "GPA.1111-2222-3333-44444",
        ["autoRenewingPlan"] = new JsonObject { ["autoRenewEnabled"] = true },
      }),
    };
    var canceledPaidSub = new JsonObject
    {
      ["subscriptionState"] = "SUBSCRIPTION_STATE_CANCELED",
      ["startTime"] = PastIso,
      ["acknowledgementState"] = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
      ["canceledStateContext"] = new JsonObject
      {
        ["userInitiatedCancellation"] = new JsonObject { ["cancelTime"] = "2026-01-15T00:00:00.000Z" },
      },
      ["lineItems"] = new JsonArray(new JsonObject
      {
        ["productId"] = "pro_monthly",
        ["expiryTime"] = FutureIso,
        ["latestSuccessfulOrderId"] = "GPA.2222-3333-4444-55555",
        ["autoRenewingPlan"] = new JsonObject { ["autoRenewEnabled"] = false },
      }),
    };
    var expiredGoogleSub = new JsonObject
    {
      ["subscriptionState"] = "SUBSCRIPTION_STATE_EXPIRED",
      ["startTime"] = PastIso,
      ["acknowledgementState"] = "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
      ["lineItems"] = new JsonArray(new JsonObject
      {
        ["productId"] = "pro_monthly",
        ["expiryTime"] = PastIso,
        ["latestSuccessfulOrderId"] = "GPA.9999-0000-1111-22222",
        ["autoRenewingPlan"] = new JsonObject { ["autoRenewEnabled"] = false },
      }),
    };
    var graceGoogleSub = new JsonObject
    {
      ["subscriptionState"] = "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
      ["lineItems"] = new JsonArray(new JsonObject
      {
        ["productId"] = "pro_monthly",
        ["expiryTime"] = FutureIso,
        ["latestSuccessfulOrderId"] = "GPA.GRACE",
      }),
    };

    var helpers = expected["helpers"]!;
    Assert.Equal(helpers["isActiveTrue"]!.GetValue<bool>(), GooglePayments.IsSubscriptionActive(activeGoogleSub));
    Assert.Equal(helpers["isActiveGrace"]!.GetValue<bool>(), GooglePayments.IsSubscriptionActive(graceGoogleSub));
    Assert.Equal(helpers["isActiveCanceled"]!.GetValue<bool>(), GooglePayments.IsSubscriptionActive(canceledPaidSub));
    Assert.True(JsonNode.DeepEquals(helpers["normActive"], GooglePayments.NormalizeSubscription(activeGoogleSub, "pro_monthly")));
    Assert.True(JsonNode.DeepEquals(helpers["normCanceled"], GooglePayments.NormalizeSubscription(canceledPaidSub, "pro_monthly")));
    Assert.True(JsonNode.DeepEquals(helpers["normExpired"], GooglePayments.NormalizeSubscription(expiredGoogleSub, "pro_monthly")));
    Assert.True(JsonNode.DeepEquals(helpers["normGrace"], GooglePayments.NormalizeSubscription(graceGoogleSub, "pro_monthly")));

    var subAcknowledged = false;
    var prodAcknowledged = false;
    var (app, url) = await StartStubAsync((ctx, _) =>
    {
      var path = ctx.Request.Path.Value ?? "";
      if (path == "/oauth/token")
        return (200, "{\"access_token\":\"g_access_tok\",\"token_type\":\"Bearer\",\"expires_in\":3600}");
      if (path == "/androidpublisher/v3/applications/com.example.app/purchases/subscriptionsv2/tokens/tok_active")
        return (200, activeGoogleSub.ToJsonString());
      if (path == "/androidpublisher/v3/applications/com.example.app/purchases/subscriptions/pro_monthly/tokens/tok_active:acknowledge")
      {
        subAcknowledged = true;
        return (204, "");
      }
      if (path == "/androidpublisher/v3/applications/com.example.app/purchases/subscriptionsv2/tokens/tok_canceled")
        return (200, canceledPaidSub.ToJsonString());
      if (path == "/androidpublisher/v3/applications/com.example.app/purchases/subscriptionsv2/tokens/tok_expired")
        return (200, expiredGoogleSub.ToJsonString());
      if (path == "/androidpublisher/v3/applications/com.example.app/purchases/products/coins_100/tokens/tok_otp")
        return (200, "{\"orderId\":\"GPA.OTP-1\",\"purchaseState\":0,\"acknowledgementState\":0}");
      if (path == "/androidpublisher/v3/applications/com.example.app/purchases/products/coins_100/tokens/tok_otp:acknowledge")
      {
        prodAcknowledged = true;
        return (204, "");
      }
      return (404, "{}");
    });
    await using var _ = app;

    var serviceKeyJson = new JsonObject
    {
      ["type"] = "service_account",
      ["client_email"] = "play-test@example.iam.gserviceaccount.com",
      ["private_key"] = keyPem,
      ["token_uri"] = $"{url}/oauth/token",
    }.ToJsonString();

    var missingPkgProvider = new GooglePayments(http, serviceKeyJson: serviceKeyJson, apiBaseUrl: url, tokenUrl: $"{url}/oauth/token");
    var missingPkgEx = await Assert.ThrowsAsync<PaymentException>(() => missingPkgProvider.VerifyPurchase("tok", "pro_monthly"));
    AssertConfigErrorMatches(cfgErrs["missingPkgErr"]!, missingPkgEx);

    var google = new GooglePayments(
      http,
      serviceKeyJson: serviceKeyJson,
      packageName: "com.example.app",
      apiBaseUrl: url,
      tokenUrl: $"{url}/oauth/token");

    var verify = expected["verify"]!;
    AssertVerifiedMatches(verify["verifiedActive"], await google.VerifyPurchase("tok_active", "pro_monthly"));
    Assert.Equal(verify["subAcknowledged"]!.GetValue<bool>(), subAcknowledged);
    AssertVerifiedMatches(verify["verifiedCanceled"], await google.VerifyPurchase("tok_canceled", "pro_monthly"));
    AssertVerifiedMatches(verify["verifiedExpired"], await google.VerifyPurchase("tok_expired", "pro_monthly"));
    AssertVerifiedMatches(verify["verifiedWrongProduct"], await google.VerifyPurchase("tok_active", "other_sku"));

    static JsonElement Rtdn(JsonObject payload) => ToElement(new JsonObject
    {
      ["message"] = new JsonObject
      {
        ["data"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(payload.ToJsonString())),
      },
    });

    var notifs = expected["notifications"]!;
    AssertWebhookMatches(notifs["notifTest"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["testNotification"] = new JsonObject { ["version"] = "1.0" },
    })));
    AssertWebhookMatches(notifs["notifWrongPkg"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.other.app",
      ["voidedPurchaseNotification"] = new JsonObject
      {
        ["purchaseToken"] = "t",
        ["orderId"] = "GPA.X",
        ["productType"] = 1,
        ["refundType"] = 1,
      },
    })));
    AssertWebhookMatches(notifs["notifBadFieldType"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["subscriptionNotification"] = new JsonObject
      {
        ["notificationType"] = 2,
        ["purchaseToken"] = 12345,
        ["subscriptionId"] = "pro_monthly",
      },
    })));
    AssertWebhookMatches(notifs["notifVoided"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["voidedPurchaseNotification"] = new JsonObject
      {
        ["purchaseToken"] = "tok_v",
        ["orderId"] = "GPA.VOID-1",
        ["productType"] = 1,
        ["refundType"] = 1,
      },
    })));
    AssertWebhookMatches(notifs["notifOtp"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["oneTimeProductNotification"] = new JsonObject
      {
        ["version"] = "1.0",
        ["notificationType"] = 1,
        ["purchaseToken"] = "tok_otp",
        ["sku"] = "coins_100",
      },
    })));
    Assert.Equal(notifs["prodAcknowledged"]!.GetValue<bool>(), prodAcknowledged);
    AssertWebhookMatches(notifs["notifSubRenew"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["subscriptionNotification"] = new JsonObject
      {
        ["notificationType"] = 2,
        ["purchaseToken"] = "tok_active",
        ["subscriptionId"] = "pro_monthly",
      },
    })));
    AssertWebhookMatches(notifs["notifSubCancel"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["subscriptionNotification"] = new JsonObject
      {
        ["notificationType"] = 3,
        ["purchaseToken"] = "tok_canceled",
        ["subscriptionId"] = "pro_monthly",
      },
    })));
    AssertWebhookMatches(notifs["notifSubExpired"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["subscriptionNotification"] = new JsonObject
      {
        ["notificationType"] = 13,
        ["purchaseToken"] = "tok_expired",
        ["subscriptionId"] = "pro_monthly",
      },
    })));
    AssertWebhookMatches(notifs["notifSubExpiredForged"], await google.ParseNotification(Rtdn(new JsonObject
    {
      ["packageName"] = "com.example.app",
      ["subscriptionNotification"] = new JsonObject
      {
        ["notificationType"] = 13,
        ["purchaseToken"] = "tok_active",
        ["subscriptionId"] = "pro_monthly",
      },
    })));
  }

  [Fact]
  public async Task PayPalPaymentsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("payment-vendors.mjs", "{\"mode\":\"paypal\"}");

    using var http = new HttpClient();
    var unconfigured = new PayPalPayments(http, Config());
    Assert.Equal(PayPalPayments.DefaultBaseUrl, expected["meta"]!["defaultBaseUrl"]!.GetValue<string>());
    Assert.Equal(expected["meta"]!["providerName"]!.GetValue<string>(), unconfigured.ProviderName);
    Assert.Equal(expected["meta"]!["verifyFlow"]!.GetValue<string>(), unconfigured.VerifyFlow);
    Assert.Equal(expected["meta"]!["notificationFlow"]!.GetValue<string>(), unconfigured.NotificationFlow);

    var cfgErrs = expected["configErrors"]!;
    var missingClientEx = await Assert.ThrowsAsync<PaymentException>(() => unconfigured.VerifySubscription("I-MISS"));
    AssertConfigErrorMatches(cfgErrs["missingClientIdErr"]!, missingClientEx);
    var missingWhEx = await Assert.ThrowsAsync<PaymentException>(() => unconfigured.VerifyWebhookSignatureAsync(
      "SHA256withRSA",
      "https://api.sandbox.paypal.com/cert",
      "tid",
      "tsig",
      "2026-01-01T00:00:00Z",
      new JsonObject { ["event_type"] = "BILLING.SUBSCRIPTION.ACTIVATED" }));
    AssertConfigErrorMatches(cfgErrs["missingWebhookIdErr"]!, missingWhEx);

    var helpers = expected["helpers"]!;
    foreach (var pair in helpers["normalizedStatuses"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), PayPalPayments.NormalizeSubscriptionStatus(pair.Key));

    var sampleSub = new JsonObject
    {
      ["id"] = "I-ACTIVE-1",
      ["plan_id"] = "P-PRO-1",
      ["status"] = "ACTIVE",
      ["status_update_time"] = PastIso,
      ["custom_id"] = "user-pp-1",
      ["subscriber"] = new JsonObject { ["payer_id"] = "PAYER123" },
      ["billing_info"] = new JsonObject { ["next_billing_time"] = FutureIso },
    };
    var samplePlan = new JsonObject { ["id"] = "P-PRO-1", ["product_id"] = "PROD-PRO-1", ["name"] = "Pro Plan", ["status"] = "ACTIVE" };
    var sampleCancelled = new JsonObject
    {
      ["id"] = "I-CANC-1",
      ["plan_id"] = "P-PRO-1",
      ["status"] = "CANCELLED",
      ["status_update_time"] = "2026-02-01T00:00:00.000Z",
    };
    Assert.True(JsonNode.DeepEquals(helpers["normActive"], PayPalPayments.NormalizeSubscription(sampleSub, samplePlan)));
    Assert.True(JsonNode.DeepEquals(helpers["normCancelled"], PayPalPayments.NormalizeSubscription(sampleCancelled)));

    JsonNode? capturedCheckoutBody = null;
    string? capturedRequestId = null;
    JsonNode? capturedReviseReq = null;
    string? canceledId = null;
    var capturedOrder = false;
    var reviseWithApproveLink = true;

    var (app, url) = await StartStubAsync((ctx, body) =>
    {
      var path = ctx.Request.Path.Value ?? "";
      var method = ctx.Request.Method;
      JsonObject? p = null;
      if (!string.IsNullOrEmpty(body))
      {
        try { p = JsonNode.Parse(body) as JsonObject; }
        catch (JsonException) { }
      }
      if (path == "/v1/oauth2/token")
        return (200, "{\"access_token\":\"pp_tok_1\",\"token_type\":\"Bearer\",\"expires_in\":3600}");
      if (path == "/v1/catalogs/products" && method == "POST")
        return (200, "{\"id\":\"PROD-NEW-1\"}");
      if (path == "/v1/billing/plans" && method == "POST")
        return (200, "{\"id\":\"P-NEW-1\"}");
      if (path == "/v1/billing/plans/P-PRO-1" && method == "GET")
        return (200, samplePlan.ToJsonString());
      if (path == "/v1/billing/subscriptions" && method == "POST")
      {
        capturedCheckoutBody = p?.DeepClone();
        capturedRequestId = ctx.Request.Headers["PayPal-Request-Id"].FirstOrDefault();
        return (200, "{\"id\":\"I-NEW-1\",\"links\":[{\"rel\":\"approve\",\"href\":\"https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1\"}]}");
      }
      if (path == "/v1/billing/subscriptions/I-ACTIVE-1" && method == "GET")
        return (200, sampleSub.ToJsonString());
      if (path == "/v1/billing/subscriptions/I-PENDING-1" && method == "GET")
      {
        var pend = sampleSub.DeepClone().AsObject();
        pend["id"] = "I-PENDING-1";
        pend["status"] = "APPROVAL_PENDING";
        return (200, pend.ToJsonString());
      }
      if (path == "/v1/billing/subscriptions/I-ACTIVE-1/revise" && method == "POST")
      {
        capturedReviseReq = p?.DeepClone();
        return reviseWithApproveLink
          ? (200, "{\"id\":\"I-ACTIVE-1\",\"status\":\"ACTIVE\",\"links\":[{\"rel\":\"approve\",\"href\":\"https://www.sandbox.paypal.com/revise-approve\"}]}")
          : (200, $"{{\"id\":\"I-ACTIVE-1\",\"status\":\"ACTIVE\",\"billing_info\":{{\"next_billing_time\":\"{FutureIso}\"}},\"links\":[]}}");
      }
      if (path == "/v1/billing/subscriptions/I-ACTIVE-1/cancel" && method == "POST")
      {
        canceledId = "I-ACTIVE-1";
        return (204, "");
      }
      if (path == "/v2/checkout/orders/ORD-APPROVED-1" && method == "GET")
        return (200, "{\"id\":\"ORD-APPROVED-1\",\"status\":\"APPROVED\",\"payer\":{\"payer_id\":\"PAYER_ORD\"},\"purchase_units\":[{\"reference_id\":\"prod_once\",\"custom_id\":\"user-ord-1\"}]}");
      if (path == "/v2/checkout/orders/ORD-APPROVED-1/capture" && method == "POST")
      {
        capturedOrder = true;
        return (200, "{\"id\":\"ORD-APPROVED-1\",\"status\":\"COMPLETED\",\"payer\":{\"payer_id\":\"PAYER_ORD\"},\"purchase_units\":[{\"reference_id\":\"prod_once\",\"custom_id\":\"user-ord-1\",\"payments\":{\"captures\":[{\"id\":\"CAP-1\",\"status\":\"COMPLETED\"}]}}]}");
      }
      if (path == "/v2/checkout/orders/ORD-CREATED-1" && method == "GET")
        return (200, "{\"id\":\"ORD-CREATED-1\",\"status\":\"CREATED\"}");
      if (path == "/v1/notifications/verify-webhook-signature" && method == "POST")
      {
        var ok = p != null && p["transmission_sig"]?.GetValue<string>() == "good_sig" && p["webhook_id"]?.GetValue<string>() == "WH_PP_1";
        return (200, $"{{\"verification_status\":\"{(ok ? "SUCCESS" : "FAILURE")}\"}}");
      }
      return (404, "{\"name\":\"RESOURCE_NOT_FOUND\",\"message\":\"Not found\"}");
    });
    await using var _ = app;

    var cfg = Config(new Dictionary<string, string?> { ["APP_ORIGIN"] = "https://app.example.com" });
    var paypal = new PayPalPayments(
      http,
      config: cfg,
      clientId: "pp_cid",
      clientSecret: "pp_csec",
      baseUrl: url,
      webhookId: "WH_PP_1",
      recordLookup: (uid, platform) => Task.FromResult<JsonObject?>(
        uid == "user-existing-1" && platform == "paypal"
          ? new JsonObject { ["subscriptionId"] = "I-ACTIVE-1", ["customerId"] = "PAYER123" }
          : null));

    var api = expected["api"]!;
    var createdProd = await paypal.CreateProductAsync("Pro Software", "Suite");
    Assert.Equal(api["createdProd"]!.GetValue<string>(), createdProd);
    var createdPlan = await paypal.CreatePlanAsync(createdProd, "Pro Monthly", "MONTH", "19.99");
    Assert.Equal(api["createdPlan"]!.GetValue<string>(), createdPlan);

    AssertVerifiedMatches(api["verifiedSub"], await paypal.VerifySubscription("I-ACTIVE-1"));
    AssertVerifiedMatches(api["verifiedPending"], await paypal.VerifySubscription("I-PENDING-1"));
    AssertVerifiedMatches(api["verifiedOrder"], await paypal.VerifySubscription("ORD-APPROVED-1"));
    Assert.Equal(api["capturedOrder"]!.GetValue<bool>(), capturedOrder);
    AssertVerifiedMatches(api["verifiedCreatedOrder"], await paypal.VerifySubscription("ORD-CREATED-1"));

    var updateNew = await paypal.UpdateSubscription("user-new-1", "P-PRO-1", quantity: 2);
    Assert.Equal(api["updateNew"]!["updated"]!.GetValue<bool>(), updateNew.Updated);
    Assert.Equal(api["updateNew"]!["checkoutUrl"]!.GetValue<string>(), updateNew.CheckoutUrl);
    Assert.True(JsonNode.DeepEquals(api["checkoutBody"], capturedCheckoutBody));
    Assert.Equal(api["checkoutHasRequestId"]!.GetValue<bool>(), !string.IsNullOrEmpty(capturedRequestId));

    reviseWithApproveLink = true;
    var updateReviseApprove = await paypal.UpdateSubscription("user-existing-1", "P-TEAM-1");
    Assert.Equal(api["updateReviseApprove"]!["updated"]!.GetValue<bool>(), updateReviseApprove.Updated);
    Assert.Equal(api["updateReviseApprove"]!["checkoutUrl"]!.GetValue<string>(), updateReviseApprove.CheckoutUrl);

    reviseWithApproveLink = false;
    var updateReviseDirect = await paypal.UpdateSubscription("user-existing-1", "P-TEAM-1");
    Assert.Equal(api["updateReviseDirect"]!["updated"]!.GetValue<bool>(), updateReviseDirect.Updated);
    Assert.Equal(api["updateReviseDirect"]!["subscription"]!["expiresAt"]!.GetValue<string>(), updateReviseDirect.Subscription?.ExpiresAt);
    Assert.Equal(api["updateReviseDirect"]!["subscription"]!["autoRenews"]!.GetValue<bool>(), updateReviseDirect.Subscription?.AutoRenews);
    Assert.True(JsonNode.DeepEquals(api["capturedReviseReq"], capturedReviseReq));

    Assert.Equal(api["cancelResult"]!.GetValue<bool>(), await paypal.CancelSubscription("user-existing-1"));
    Assert.Equal(api["canceledId"]!.GetValue<string>(), canceledId);

    static Dictionary<string, string> PpHeaders(string sig) => new(StringComparer.OrdinalIgnoreCase)
    {
      ["paypal-transmission-id"] = "tid-1",
      ["paypal-transmission-time"] = "2026-01-01T00:00:00Z",
      ["paypal-transmission-sig"] = sig,
      ["paypal-cert-url"] = "https://api.sandbox.paypal.com/cert.pem",
      ["paypal-auth-algo"] = "SHA256withRSA",
    };

    var wh = expected["webhooks"]!;
    var whActBody = new JsonObject { ["id"] = "WH-1", ["event_type"] = "BILLING.SUBSCRIPTION.ACTIVATED", ["resource"] = sampleSub.DeepClone() }.ToJsonString();
    AssertWebhookMatches(wh["whActivated"], await paypal.HandleWebhookEvent(whActBody, PpHeaders("good_sig")));

    var whSaleBody = new JsonObject
    {
      ["id"] = "WH-2",
      ["event_type"] = "PAYMENT.SALE.COMPLETED",
      ["resource"] = new JsonObject { ["id"] = "SALE-1", ["billing_agreement_id"] = "I-ACTIVE-1" },
    }.ToJsonString();
    AssertWebhookMatches(wh["whSale"], await paypal.HandleWebhookEvent(whSaleBody, PpHeaders("good_sig")));
    AssertWebhookMatches(wh["whBadSig"], await paypal.HandleWebhookEvent(whActBody, PpHeaders("bad_sig")));
  }

  [Fact]
  public async Task RevenueCatPaymentsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("payment-vendors.mjs", "{\"mode\":\"revenuecat\"}");

    using var http = new HttpClient();
    var unconfigured = new RevenueCatPayments(http, Config());
    var meta = expected["meta"]!;
    Assert.Equal(RevenueCatPayments.DefaultBaseUrl, meta["baseUrl"]!.GetValue<string>());
    Assert.Equal(RevenueCatPayments.SignatureHeader, meta["sigHeader"]!.GetValue<string>());
    Assert.Equal(RevenueCatPayments.DefaultSignatureToleranceSeconds, meta["defaultTolerance"]!.GetValue<int>());
    Assert.Equal(meta["providerName"]!.GetValue<string>(), unconfigured.ProviderName);
    Assert.Equal(meta["verifyFlow"]!.GetValue<string>(), unconfigured.VerifyFlow);
    Assert.Equal(meta["notificationFlow"]!.GetValue<string>(), unconfigured.NotificationFlow);

    var cfgErrs = expected["configErrors"]!;
    var missingKeyEx = await Assert.ThrowsAsync<PaymentException>(() => unconfigured.VerifyReceipt("user_1", "pro"));
    AssertConfigErrorMatches(cfgErrs["missingApiKeyErr"]!, missingKeyEx);
    var missingAuthEx = Assert.Throws<PaymentException>(() => unconfigured.AuthenticateWebhook("{}", new Dictionary<string, string>()));
    AssertConfigErrorMatches(cfgErrs["missingWebhookAuthErr"]!, missingAuthEx);

    var subActive = new JsonObject
    {
      ["expires_date"] = FutureIso,
      ["grace_period_expires_date"] = "2099-02-01T00:00:00.000Z",
      ["purchase_date"] = PastIso,
      ["store"] = "app_store",
      ["is_sandbox"] = false,
      ["period_type"] = "normal",
      ["store_transaction_id"] = 2000000123456L,
    };
    var subTrial = new JsonObject
    {
      ["expires_date"] = FutureIso,
      ["purchase_date"] = PastIso,
      ["period_type"] = "trial",
      ["store_transaction_id"] = "GPA.TRIAL-1",
      ["is_sandbox"] = false,
    };
    var subPaused = new JsonObject
    {
      ["expires_date"] = FutureIso,
      ["auto_resume_date"] = FutureIso,
      ["store_transaction_id"] = "GPA.PAUSE-1",
      ["is_sandbox"] = false,
    };
    var subPastDue = new JsonObject
    {
      ["expires_date"] = FutureIso,
      ["billing_issues_detected_at"] = PastIso,
      ["store_transaction_id"] = "GPA.PAST-1",
      ["is_sandbox"] = false,
    };
    var subRefunded = new JsonObject
    {
      ["expires_date"] = FutureIso,
      ["refunded_at"] = PastIso,
      ["store_transaction_id"] = "GPA.REF-1",
      ["is_sandbox"] = false,
    };
    var subExpired = new JsonObject
    {
      ["expires_date"] = PastIso,
      ["unsubscribe_detected_at"] = PastIso,
      ["store_transaction_id"] = "GPA.EXP-1",
      ["is_sandbox"] = false,
    };
    var subSandbox = new JsonObject
    {
      ["expires_date"] = FutureIso,
      ["purchase_date"] = PastIso,
      ["is_sandbox"] = true,
      ["store_transaction_id"] = "SB-1",
    };

    var subscriber = new JsonObject
    {
      ["original_app_user_id"] = "orig_user_1",
      ["entitlements"] = new JsonObject
      {
        ["pro"] = new JsonObject { ["product_identifier"] = "com.app.pro.monthly" },
        ["lifetime"] = new JsonObject { ["product_identifier"] = "com.app.lifetime" },
      },
      ["subscriptions"] = new JsonObject
      {
        ["com.app.pro.monthly"] = subActive.DeepClone(),
        ["com.app.old.monthly"] = subExpired.DeepClone(),
      },
      ["non_subscriptions"] = new JsonObject
      {
        ["com.app.lifetime"] = new JsonArray(new JsonObject { ["id"] = "once_1" }),
      },
    };

    var helpers = expected["helpers"]!;
    Assert.Equal(helpers["effectiveExpiry"]!.GetValue<long>(), RevenueCatPayments.GetEffectiveExpiry(subActive));
    Assert.Equal(helpers["txIdNumber"]!.GetValue<string>(), RevenueCatPayments.GetStoreTransactionId(subActive));
    Assert.Equal(helpers["txIdString"]!.GetValue<string>(), RevenueCatPayments.GetStoreTransactionId(subTrial));
    Assert.Equal(helpers["findByEntitlement"]!.GetValue<string>(), RevenueCatPayments.FindSubscription(subscriber, "pro")?.ProductId);
    Assert.Equal(helpers["findByProduct"]!.GetValue<string>(), RevenueCatPayments.FindSubscription(subscriber, "com.app.pro.monthly")?.EntitlementId);
    Assert.Null(RevenueCatPayments.FindSubscription(subscriber, "lifetime"));
    Assert.Equal(helpers["latestProductId"]!.GetValue<string>(), RevenueCatPayments.GetLatestSubscription(subscriber)?.ProductId);
    Assert.Equal(helpers["isActiveTrue"]!.GetValue<bool>(), RevenueCatPayments.IsSubscriptionActive(subActive));
    Assert.Equal(helpers["isActiveRefunded"]!.GetValue<bool>(), RevenueCatPayments.IsSubscriptionActive(subRefunded));
    Assert.Equal(helpers["isActiveExpired"]!.GetValue<bool>(), RevenueCatPayments.IsSubscriptionActive(subExpired));
    Assert.Equal(helpers["willRenewActive"]!.GetValue<bool>(), RevenueCatPayments.WillSubscriptionRenew(subActive));
    Assert.Equal(helpers["willRenewExpired"]!.GetValue<bool>(), RevenueCatPayments.WillSubscriptionRenew(subExpired));
    Assert.Equal(helpers["statuses"]!["active"]!.GetValue<string>(), RevenueCatPayments.NormalizeSubscriptionStatus(subActive));
    Assert.Equal(helpers["statuses"]!["trial"]!.GetValue<string>(), RevenueCatPayments.NormalizeSubscriptionStatus(subTrial));
    Assert.Equal(helpers["statuses"]!["paused"]!.GetValue<string>(), RevenueCatPayments.NormalizeSubscriptionStatus(subPaused));
    Assert.Equal(helpers["statuses"]!["pastDue"]!.GetValue<string>(), RevenueCatPayments.NormalizeSubscriptionStatus(subPastDue));
    Assert.Equal(helpers["statuses"]!["refunded"]!.GetValue<string>(), RevenueCatPayments.NormalizeSubscriptionStatus(subRefunded));
    Assert.Equal(helpers["statuses"]!["expired"]!.GetValue<string>(), RevenueCatPayments.NormalizeSubscriptionStatus(subExpired));
    Assert.True(JsonNode.DeepEquals(helpers["normActive"], RevenueCatPayments.NormalizeSubscription("com.app.pro.monthly", subActive)));

    const string secret = "rc_hmac_secret";
    var rawPayload = new JsonObject
    {
      ["event"] = new JsonObject
      {
        ["type"] = "RENEWAL",
        ["environment"] = "PRODUCTION",
        ["original_app_user_id"] = "orig_user_1",
        ["app_user_id"] = "alias_user_1",
        ["product_id"] = "com.app.pro.monthly",
        ["entitlement_ids"] = new JsonArray("pro"),
        ["expiration_at_ms"] = FutureMs,
        ["period_type"] = "NORMAL",
      },
    }.ToJsonString();
    var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var goodHeader = SignHmac(rawPayload, secret, nowSec);
    var staleHeader = SignHmac(rawPayload, secret, nowSec - 1000);

    var sigs = expected["signatures"]!;
    var parsedSig = RevenueCatPayments.ParseSignatureHeader(goodHeader);
    Assert.NotNull(parsedSig);
    Assert.Equal(sigs["verifyValid"]!.GetValue<bool>(), RevenueCatPayments.VerifyWebhookSignature(rawPayload, goodHeader, secret));
    Assert.Equal(sigs["verifyTampered"]!.GetValue<bool>(), RevenueCatPayments.VerifyWebhookSignature(rawPayload + " ", goodHeader, secret));
    Assert.Equal(sigs["verifyStale"]!.GetValue<bool>(), RevenueCatPayments.VerifyWebhookSignature(rawPayload, staleHeader, secret));

    var (app, url) = await StartStubAsync((ctx, _) => ctx.Request.Path.Value switch
    {
      "/subscribers/user_active" => (200, new JsonObject { ["subscriber"] = subscriber.DeepClone() }.ToJsonString()),
      "/subscribers/user_sandbox" => (200, new JsonObject
      {
        ["subscriber"] = new JsonObject
        {
          ["original_app_user_id"] = "orig_sb",
          ["entitlements"] = new JsonObject { ["pro"] = new JsonObject { ["product_identifier"] = "com.app.pro.monthly" } },
          ["subscriptions"] = new JsonObject { ["com.app.pro.monthly"] = subSandbox.DeepClone() },
        },
      }.ToJsonString()),
      "/subscribers/user_refunded" => (200, new JsonObject
      {
        ["subscriber"] = new JsonObject
        {
          ["original_app_user_id"] = "orig_ref",
          ["entitlements"] = new JsonObject { ["pro"] = new JsonObject { ["product_identifier"] = "com.app.pro.monthly" } },
          ["subscriptions"] = new JsonObject { ["com.app.pro.monthly"] = subRefunded.DeepClone() },
        },
      }.ToJsonString()),
      _ => (404, "{\"code\":7259,\"message\":\"Subscriber not found\"}"),
    });
    await using var _ = app;

    var rc = new RevenueCatPayments(
      http,
      secretApiKey: "sk_rc_test",
      baseUrl: url,
      allowSandbox: false,
      webhookAuthorization: "Bearer rc_shared_auth",
      webhookSigningSecret: secret);

    Assert.Equal(sigs["authBothOk"]!.GetValue<bool>(), rc.AuthenticateWebhook(rawPayload, new Dictionary<string, string>
    {
      ["authorization"] = "Bearer rc_shared_auth",
      [RevenueCatPayments.SignatureHeader] = goodHeader,
    }));
    Assert.Equal(sigs["authWrongAuth"]!.GetValue<bool>(), rc.AuthenticateWebhook(rawPayload, new Dictionary<string, string>
    {
      ["authorization"] = "Bearer wrong",
      [RevenueCatPayments.SignatureHeader] = goodHeader,
    }));
    Assert.Equal(sigs["authWrongSig"]!.GetValue<bool>(), rc.AuthenticateWebhook(rawPayload, new Dictionary<string, string>
    {
      ["authorization"] = "Bearer rc_shared_auth",
      [RevenueCatPayments.SignatureHeader] = $"t={nowSec},v1=deadbeef",
    }));

    var evs = expected["events"]!;
    Assert.Equal(evs["mapCancelNormal"]!.GetValue<string>(), RevenueCatPayments.MapEventType(new JsonObject { ["type"] = "CANCELLATION", ["cancel_reason"] = "UNSUBSCRIBE" }));
    Assert.Equal(evs["mapCancelRefund"]!.GetValue<string>(), RevenueCatPayments.MapEventType(new JsonObject { ["type"] = "CANCELLATION", ["cancel_reason"] = "CUSTOMER_SUPPORT" }));
    Assert.Equal(evs["mapRenewal"]!.GetValue<string>(), RevenueCatPayments.MapEventType(new JsonObject { ["type"] = "RENEWAL" }));
    Assert.Equal(evs["statusCancelRefund"]!.GetValue<string>(), RevenueCatPayments.MapEventStatus(new JsonObject { ["type"] = "CANCELLATION", ["cancel_reason"] = "CUSTOMER_SUPPORT" }));
    Assert.Equal(evs["statusTrial"]!.GetValue<string>(), RevenueCatPayments.MapEventStatus(new JsonObject { ["type"] = "INITIAL_PURCHASE", ["period_type"] = "TRIAL", ["expiration_at_ms"] = FutureMs }));
    AssertWebhookMatches(evs["parseTest"], rc.ParseWebhookEvent(new JsonObject { ["event"] = new JsonObject { ["type"] = "TEST" } }));
    AssertWebhookMatches(evs["parseSandboxBlocked"], rc.ParseWebhookEvent(new JsonObject { ["event"] = new JsonObject { ["type"] = "RENEWAL", ["environment"] = "SANDBOX" } }));
    AssertWebhookMatches(evs["parseTransfer"], rc.ParseWebhookEvent(new JsonObject { ["event"] = new JsonObject { ["type"] = "TRANSFER", ["environment"] = "PRODUCTION" } }));
    AssertWebhookMatches(evs["parseCancelNormal"], rc.ParseWebhookEvent(new JsonObject
    {
      ["event"] = new JsonObject
      {
        ["type"] = "CANCELLATION",
        ["cancel_reason"] = "UNSUBSCRIBE",
        ["environment"] = "PRODUCTION",
        ["original_app_user_id"] = "orig_user_1",
        ["product_id"] = "com.app.pro.monthly",
        ["entitlement_ids"] = new JsonArray("pro"),
        ["expiration_at_ms"] = FutureMs,
      },
    }));
    AssertWebhookMatches(evs["parseCancelRefund"], rc.ParseWebhookEvent(new JsonObject
    {
      ["event"] = new JsonObject
      {
        ["type"] = "CANCELLATION",
        ["cancel_reason"] = "CUSTOMER_SUPPORT",
        ["environment"] = "PRODUCTION",
        ["original_app_user_id"] = "orig_user_1",
        ["product_id"] = "com.app.pro.monthly",
        ["entitlement_ids"] = new JsonArray("pro"),
        ["expiration_at_ms"] = FutureMs,
      },
    }));

    var api = expected["api"]!;
    AssertVerifiedMatches(api["verifiedActive"], await rc.VerifyReceipt("user_active", "pro"));
    AssertVerifiedMatches(api["verifiedSandbox"], await rc.VerifyReceipt("user_sandbox", "pro"));
    AssertVerifiedMatches(api["verifiedRefunded"], await rc.VerifyReceipt("user_refunded", "pro"));
    AssertWebhookMatches(api["whValid"], rc.HandleWebhookEvent(rawPayload, new Dictionary<string, string>
    {
      ["authorization"] = "Bearer rc_shared_auth",
      [RevenueCatPayments.SignatureHeader] = goodHeader,
    }));
    AssertWebhookMatches(api["whBad"], rc.HandleWebhookEvent(rawPayload, new Dictionary<string, string>
    {
      ["authorization"] = "Bearer rc_shared_auth",
      [RevenueCatPayments.SignatureHeader] = $"t={nowSec},v1=00",
    }));
  }

  [Fact]
  public async Task StripePaymentsMatchesPublishedContract()
  {
    var expected = await Published.RunJson("payment-vendors.mjs", "{\"mode\":\"stripe\"}");

    using var http = new HttpClient();
    var unconfigured = new StripePayments(http, Config());
    var meta = expected["meta"]!;
    Assert.Equal(meta["providerName"]!.GetValue<string>(), unconfigured.ProviderName);
    Assert.Equal(meta["verifyFlow"]!.GetValue<string>(), unconfigured.VerifyFlow);
    Assert.Equal(meta["notificationFlow"]!.GetValue<string>(), unconfigured.NotificationFlow);

    var cfgErrs = expected["configErrors"]!;
    var missingKeyEx = await Assert.ThrowsAsync<PaymentException>(() => unconfigured.VerifySubscription("sub_miss"));
    AssertConfigErrorMatches(cfgErrs["missingSecretErr"]!, missingKeyEx);
    var missingWhEx = Assert.Throws<PaymentException>(() => unconfigured.VerifyWebhookSignature("{}", "t=1,v1=00"));
    AssertConfigErrorMatches(cfgErrs["missingWhSecretErr"]!, missingWhEx);

    var helpers = expected["helpers"]!;
    foreach (var pair in helpers["normalizedStatuses"]!.AsObject())
      Assert.Equal(pair.Value!.GetValue<string>(), StripePayments.NormalizeSubscriptionStatus(pair.Key));

    var subResSample = new JsonObject
    {
      ["id"] = "sub_active_1",
      ["status"] = "active",
      ["customer"] = "cus_1",
      ["items"] = new JsonObject
      {
        ["data"] = new JsonArray(new JsonObject
        {
          ["id"] = "si_1",
          ["quantity"] = 1,
          ["price"] = new JsonObject { ["id"] = "price_pro", ["product"] = "prod_pro" },
        }),
      },
      ["current_period_start"] = PastSec,
      ["current_period_end"] = FutureSec,
      ["cancel_at_period_end"] = false,
      ["canceled_at"] = null,
    };
    Assert.True(JsonNode.DeepEquals(helpers["normSub"], StripePayments.NormalizeSubscription(subResSample)));

    var rawActiveSub = new JsonObject
    {
      ["id"] = "sub_active_1",
      ["object"] = "subscription",
      ["status"] = "active",
      ["customer"] = "cus_1",
      ["cancel_at_period_end"] = false,
      ["canceled_at"] = null,
      ["items"] = new JsonObject
      {
        ["data"] = new JsonArray(new JsonObject
        {
          ["id"] = "si_1",
          ["quantity"] = 1,
          ["current_period_start"] = PastSec,
          ["current_period_end"] = FutureSec,
          ["price"] = new JsonObject { ["id"] = "price_pro", ["product"] = "prod_pro" },
        }),
      },
    };
    var rawPastDueSub = rawActiveSub.DeepClone().AsObject();
    rawPastDueSub["id"] = "sub_past_due";
    rawPastDueSub["status"] = "past_due";

    Dictionary<string, string>? checkoutForm = null;
    Dictionary<string, string>? upgradeForm = null;
    string? payoutAccountHeader = null;
    var piCallCount = 0;

    var (app, url) = await StartStubAsync((ctx, body) =>
    {
      var path = ctx.Request.Path.Value ?? "";
      var method = ctx.Request.Method;
      if (path == "/v1/subscriptions/sub_active_1" && method == "GET")
        return (200, rawActiveSub.ToJsonString());
      if (path == "/v1/checkout/sessions/cs_test_1" && method == "GET")
        return (200, "{\"id\":\"cs_test_1\",\"url\":\"https://checkout.stripe.com/c/cs_test_1\",\"subscription\":\"sub_active_1\"}");
      if (path == "/v1/subscriptions/sub_past_due" && method == "GET")
        return (200, rawPastDueSub.ToJsonString());
      if (path == "/v1/checkout/sessions" && method == "POST")
      {
        checkoutForm = ParseFormBody(body);
        return (200, "{\"id\":\"cs_new_1\",\"url\":\"https://checkout.stripe.com/c/cs_new_1\"}");
      }
      if (path == "/v1/subscriptions/sub_active_1" && method == "POST")
      {
        var form = ParseFormBody(body);
        if (form.ContainsKey("proration_behavior")) upgradeForm = form;
        var updated = rawActiveSub.DeepClone().AsObject();
        updated["cancel_at_period_end"] = form.TryGetValue("cancel_at_period_end", out var cap) && cap == "true";
        return (200, updated.ToJsonString());
      }
      if (path == "/v1/billing_portal/sessions" && method == "POST")
        return (200, "{\"id\":\"bps_1\",\"url\":\"https://billing.stripe.com/p/bps_1\"}");
      if (path == "/v1/customers" && method == "POST")
        return (200, "{\"id\":\"cus_auto_1\"}");
      if (path == "/v1/setup_intents" && method == "POST")
        return (200, "{\"id\":\"seti_1\",\"client_secret\":\"seti_1_secret_abc\"}");
      if (path == "/v1/payment_methods/pm_card_1" && method == "GET")
        return (200, "{\"id\":\"pm_card_1\",\"customer\":\"cus_1\",\"card\":{\"brand\":\"visa\",\"last4\":\"4242\",\"exp_month\":12,\"exp_year\":2030}}");
      if (path == "/v1/payment_methods/pm_card_1/detach" && method == "POST")
        return (200, "{\"id\":\"pm_card_1\"}");
      if (path == "/v1/invoiceitems" && method == "POST")
        return (200, "{\"id\":\"ii_1\",\"amount\":450}");
      if (path == "/v1/customers/cus_ok" && method == "GET")
        return (200, "{\"id\":\"cus_ok\",\"invoice_settings\":{\"default_payment_method\":\"pm_saved_1\"}}");
      if (path == "/v1/payment_intents" && method == "POST")
      {
        piCallCount++;
        if (piCallCount == 1)
          return (200, "{\"id\":\"pi_ok_1\",\"status\":\"succeeded\",\"amount_received\":1250}");
        return (402, "{\"error\":{\"type\":\"card_error\",\"code\":\"card_declined\",\"decline_code\":\"insufficient_funds\",\"message\":\"Your card has insufficient funds.\",\"payment_intent\":{\"id\":\"pi_declined_1\",\"status\":\"requires_payment_method\"}}}");
      }
      if (path == "/v1/customers/cus_empty" && method == "GET")
        return (200, "{\"id\":\"cus_empty\",\"invoice_settings\":{}}");
      if (path == "/v1/payment_methods" && method == "GET")
        return (200, "{\"data\":[]}");
      if (path == "/v1/accounts" && method == "POST")
        return (200, "{\"id\":\"acct_1\"}");
      if (path == "/v1/account_links" && method == "POST")
        return (200, $"{{\"url\":\"https://connect.stripe.com/setup/acct_1\",\"expires_at\":{FutureSec}}}");
      if (path == "/v1/transfers" && method == "POST")
        return (200, "{\"id\":\"tr_1\",\"amount\":5000,\"currency\":\"usd\",\"destination\":\"acct_1\",\"transfer_group\":\"ORDER_1\"}");
      if (path == "/v1/payouts" && method == "POST")
      {
        payoutAccountHeader = ctx.Request.Headers["Stripe-Account"].FirstOrDefault();
        return (200, $"{{\"id\":\"po_1\",\"amount\":4000,\"currency\":\"usd\",\"status\":\"pending\",\"arrival_date\":{FutureSec}}}");
      }
      if (path == "/v1/accounts/acct_1" && method == "GET")
        return (200, "{\"id\":\"acct_1\",\"type\":\"express\",\"charges_enabled\":true,\"payouts_enabled\":false,\"requirements\":{\"currently_due\":[\"external_account\"]}}");
      return (404, "{\"error\":{\"message\":\"Not found\"}}");
    });
    await using var _ = app;

    var cfg = Config(new Dictionary<string, string?> { ["APP_ORIGIN"] = "https://app.example.com" });
    var stripe = new StripePayments(
      http,
      config: cfg,
      secretKey: "sk_test_fixture",
      webhookSecret: "whsec_test_fixture",
      connectWebhookSecret: "whsec_connect_fixture",
      apiBaseUrl: url,
      recordLookup: (uid, platform) => Task.FromResult<JsonObject?>(
        platform != "stripe"
          ? null
          : uid == "user_active"
            ? new JsonObject { ["subscriptionId"] = "sub_active_1", ["customerId"] = "cus_1" }
            : uid == "user_past_due"
              ? new JsonObject { ["subscriptionId"] = "sub_past_due", ["customerId"] = "cus_2" }
              : null));

    var api = expected["api"]!;
    AssertVerifiedMatches(api["verifiedDirect"], await stripe.VerifySubscription("sub_active_1"));
    AssertVerifiedMatches(api["verifiedSession"], await stripe.VerifySubscription("cs_test_1"));
    AssertVerifiedMatches(api["verifiedPastDue"], await stripe.VerifySubscription("sub_past_due"));

    var updateNew = await stripe.UpdateSubscription("user_new", "price_pro", quantity: 3);
    Assert.Equal(api["updateNewCheckout"]!["updated"]!.GetValue<bool>(), updateNew.Updated);
    Assert.Equal(api["updateNewCheckout"]!["checkoutUrl"]!.GetValue<string>(), updateNew.CheckoutUrl);
    Assert.NotNull(checkoutForm);
    var csExp = api["checkoutSummary"]!;
    Assert.Equal(csExp["mode"]!.GetValue<string>(), checkoutForm["mode"]);
    Assert.Equal(csExp["clientReferenceId"]!.GetValue<string>(), checkoutForm["client_reference_id"]);
    Assert.Equal(csExp["metadataUserId"]!.GetValue<string>(), checkoutForm["metadata[userId]"]);
    Assert.Equal(csExp["subMetadataUserId"]!.GetValue<string>(), checkoutForm["subscription_data[metadata][userId]"]);
    Assert.Equal(csExp["successUrl"]!.GetValue<string>(), checkoutForm["success_url"]);
    Assert.Equal(csExp["cancelUrl"]!.GetValue<string>(), checkoutForm["cancel_url"]);
    Assert.Equal(csExp["priceId"]!.GetValue<string>(), checkoutForm["line_items[0][price]"]);
    Assert.Equal(csExp["quantity"]!.GetValue<string>(), checkoutForm["line_items[0][quantity]"]);

    var updateUpgrade = await stripe.UpdateSubscription("user_active", "price_team", quantity: 2);
    Assert.Equal(api["updateUpgrade"]!["updated"]!.GetValue<bool>(), updateUpgrade.Updated);
    Assert.Equal(api["updateUpgrade"]!["subscription"]!["expiresAt"]!.GetValue<string>(), updateUpgrade.Subscription?.ExpiresAt);
    Assert.Equal(api["updateUpgrade"]!["subscription"]!["autoRenews"]!.GetValue<bool>(), updateUpgrade.Subscription?.AutoRenews);
    Assert.NotNull(upgradeForm);
    var ugExp = api["upgradeSummary"]!;
    Assert.Equal(ugExp["prorationBehavior"]!.GetValue<string>(), upgradeForm["proration_behavior"]);
    Assert.Equal(ugExp["paymentBehavior"]!.GetValue<string>(), upgradeForm["payment_behavior"]);
    Assert.Equal(ugExp["itemId"]!.GetValue<string>(), upgradeForm["items[0][id]"]);
    Assert.Equal(ugExp["priceId"]!.GetValue<string>(), upgradeForm["items[0][price]"]);
    Assert.Equal(ugExp["quantity"]!.GetValue<string>(), upgradeForm["items[0][quantity]"]);

    var updateRefused = await stripe.UpdateSubscription("user_past_due", "price_team");
    Assert.Equal(api["updateRefusedPastDue"]!["updated"]!.GetValue<bool>(), updateRefused.Updated);
    Assert.Null(updateRefused.CheckoutUrl);

    Assert.Equal(api["canceledOk"]!.GetValue<bool>(), await stripe.CancelSubscription("user_active"));

    var portal = await stripe.CreatePortalSession("user_active", "https://app.example.com/billing");
    Assert.NotNull(portal);
    Assert.Equal(api["portalSession"]!["id"]!.GetValue<string>(), portal.Id);
    Assert.Equal(api["portalSession"]!["url"]!.GetValue<string>(), portal.Url);

    var setupIntent = await stripe.CreateSetupIntent(metadata: new Dictionary<string, string> { ["userId"] = "user_new" }, idempotencyKey: "setup-key-1");
    Assert.Equal(api["setupIntent"]!["id"]!.GetValue<string>(), setupIntent.Id);
    Assert.Equal(api["setupIntent"]!["clientSecret"]!.GetValue<string>(), setupIntent.ClientSecret);
    Assert.Equal(api["setupIntent"]!["customerId"]!.GetValue<string>(), setupIntent.CustomerId);

    var pm = await stripe.GetPaymentMethod("pm_card_1");
    Assert.NotNull(pm);
    Assert.Equal(api["paymentMethod"]!["id"]!.GetValue<string>(), pm.Id);
    Assert.Equal(api["paymentMethod"]!["brand"]!.GetValue<string>(), pm.Brand);
    Assert.Equal(api["paymentMethod"]!["last4"]!.GetValue<string>(), pm.Last4);
    Assert.Equal(api["paymentMethod"]!["expMonth"]!.GetValue<int>(), pm.ExpMonth);
    Assert.Equal(api["paymentMethod"]!["expYear"]!.GetValue<int>(), pm.ExpYear);
    Assert.Equal(api["paymentMethod"]!["customerId"]!.GetValue<string>(), pm.CustomerId);

    Assert.Equal(api["detached"]!.GetValue<bool>(), await stripe.DetachPaymentMethod("pm_card_1"));

    var (overageId, overageAmount) = await stripe.ReportUsageOverageAsync("cus_1", 449.6, "price_overage", "ov-1", description: "Extra tokens");
    Assert.Equal(api["overage"]!["id"]!.GetValue<string>(), overageId);
    Assert.Equal(api["overage"]!["amountCents"]!.GetValue<long>(), overageAmount);

    Assert.True(JsonNode.DeepEquals(api["chargeOk"], await stripe.ChargeOffSessionAsync("cus_ok", 1250, "chg-ok-1")));
    Assert.True(JsonNode.DeepEquals(api["chargeDeclined"], await stripe.ChargeOffSessionAsync("cus_ok", 1250, "chg-dec-1", paymentMethodId: "pm_bad")));
    Assert.True(JsonNode.DeepEquals(api["chargeNoCard"], await stripe.ChargeOffSessionAsync("cus_empty", 500, "chg-empty-1")));

    var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var whBody = new JsonObject
    {
      ["id"] = "evt_1",
      ["type"] = "customer.subscription.updated",
      ["data"] = new JsonObject { ["object"] = rawActiveSub.DeepClone() },
    }.ToJsonString();
    var wh = expected["webhooks"]!;
    AssertWebhookMatches(wh["whValid"], stripe.HandleWebhookEvent(whBody, new Dictionary<string, string>
    {
      ["stripe-signature"] = SignHmac(whBody, "whsec_test_fixture", nowSec),
    }));
    AssertWebhookMatches(wh["whInvalid"], stripe.HandleWebhookEvent(whBody, new Dictionary<string, string>
    {
      ["stripe-signature"] = $"t={nowSec},v1=0000",
    }));

    var conn = expected["connect"]!;
    Assert.True(JsonNode.DeepEquals(conn["connAcct"], await stripe.CreateConnectedAccountAsync(
      "express",
      "US",
      "seller@example.com",
      new JsonObject { ["name"] = "Seller Co", ["productDescription"] = "Crafts" })));
    Assert.True(JsonNode.DeepEquals(conn["connLink"], await stripe.CreateAccountLinkAsync(
      "acct_1",
      "https://app.example.com/connect/return",
      "https://app.example.com/connect/refresh",
      "account_onboarding")));
    Assert.True(JsonNode.DeepEquals(conn["connTransfer"], await stripe.CreateTransferAsync(
      5000,
      "usd",
      "acct_1",
      transferGroup: "ORDER_1")));
    Assert.True(JsonNode.DeepEquals(conn["connPayout"], await stripe.CreatePayoutAsync("acct_1", 4000, "usd", method: "standard")));
    Assert.Equal(conn["payoutAccountHeader"]!.GetValue<string>(), payoutAccountHeader);
    Assert.True(JsonNode.DeepEquals(conn["connStatus"], await stripe.GetAccountStatusAsync("acct_1")));

    var connWhBody = new JsonObject
    {
      ["id"] = "evt_conn_1",
      ["type"] = "account.updated",
      ["data"] = new JsonObject { ["object"] = new JsonObject { ["id"] = "acct_1", ["charges_enabled"] = true } },
    }.ToJsonString();
    Assert.True(JsonNode.DeepEquals(conn["connWebhook"], stripe.ProcessConnectWebhook(
      new Dictionary<string, string>
      {
        ["stripe-signature"] = SignHmac(connWhBody, "whsec_connect_fixture", nowSec),
        ["stripe-account"] = "acct_1",
      },
      connWhBody)));
  }
}
