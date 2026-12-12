using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
namespace Molecule.Tests;

public class PaymentTests
{
  private sealed class Clock : TimeProvider
  {
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(1706703300000);
  }
  private sealed class Unsupported : IPaymentProvider { public string ProviderName => "other"; }
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private static void Compare(JsonNode? reference, object? actual)
  {
    var observed = JsonSerializer.SerializeToNode(actual, Options);
    Assert.True(JsonNode.DeepEquals(reference, observed), $"expected {reference}, observed {observed}");
  }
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
      events.AddRange([await store.VerifySubscription(session.Id), await store.VerifySubscription(id), await store.CreatePortalSession("one"), await Update("pro", 3), store.RenewSubscription(id, true), await store.VerifySubscription(id), await Update("basic"), store.RenewSubscription(id), await store.CancelSubscription("one"), await store.VerifySubscription(id), store.Refund(id, reason: "other"), await store.VerifySubscription(id)]);
      var setup = await store.CreateSetupIntent(session.CustomerId);
      events.Add(setup);
      var method = store.ConfirmSetupIntent(setup.Id);
      events.AddRange([await store.GetPaymentMethod(method.Id), await store.DetachPaymentMethod(method.Id), await store.DetachPaymentMethod(method.Id), await store.GetPaymentMethod(method.Id)]);
      Assert.Equal(row["events"]!.AsArray().Count, events.Count);
      for (var i = 0; i < events.Count; i++) Compare(row["events"]![i], events[i]);
      Compare(row["sessions"], store.Sessions());
      Compare(row["subscriptions"], store.Subscriptions());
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
  }
}
