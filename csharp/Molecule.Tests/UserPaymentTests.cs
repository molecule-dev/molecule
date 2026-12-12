using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Routing;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class UserPaymentTests
{
  sealed class ReceiptOnly : IPaymentProvider { public string ProviderName => "apple"; public string VerifyFlow => "receipt"; }
  [Fact]
  public async Task PublishedUserPaymentRoutes() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    var data = JsonNode.Parse(await Published.Run("user-payments.mjs"))!;
    var signing = Guid.NewGuid().ToString();
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-payments-capture")
      .UseSetting("injected:1", "@molecule/api-two-factor-otplib").UseSetting("injected:2", "@molecule/api-oauth-google")
      .UseSetting("APP_ORIGIN", "http://localhost:3000").UseSetting("PAYMENT_NOTIFICATION_SECRET", "temporary")
      .UseSetting("PAYMENTS_CAPTURE_WEBHOOK_SECRET", signing));
    using var client = application.CreateClient();
    using var second = application.CreateClient();
    static string Canonical(string path) => Regex.Replace(path, @"\{[^}]+\}|:[a-zA-Z0-9_]+", "{}");
    var expectedRoutes = File.ReadLines(Path.Combine(AppContext.BaseDirectory, "../../../../../go/app/testdata/typescript-routes.txt"))
      .Select(line => line.Split('\t')).Where(row => row[0] == "@molecule/api-resource-user")
      .Select(row => row[1] + " " + Canonical("/api" + row[2])).Order(StringComparer.Ordinal).ToArray();
    var routes = application.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
      .Where(e => e.RoutePattern.RawText?.StartsWith("/api/users", StringComparison.Ordinal) == true)
      .SelectMany(e => e.Metadata.GetRequiredMetadata<IHttpMethodMetadata>().HttpMethods.Select(m => m + " " + Canonical(e.RoutePattern.RawText!))).Order(StringComparer.Ordinal).ToArray();
    Assert.Equal(18, expectedRoutes.Length);
    Assert.Equal(expectedRoutes, routes);
    var bonds = application.Services.GetRequiredService<Bonds>();
    var store = Assert.IsType<CapturePayments>(bonds.Require<IPaymentProvider>("payments", "stripe"));
    async Task<string> Signup(HttpClient http)
    {
      var response = await http.PostAsJsonAsync("/api/users", new { email = Guid.NewGuid() + "@example.org", password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      return (await response.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    }
    var id = await Signup(client);
    var prefix = "/api/users/" + id;
    const string notify = "/api/users/payment-notification/";
    var rows = data["cases"]!.AsArray();
    Assert.Equal(29, rows.Count);
    var records = new DatabasePaymentRecords(application.Services.GetRequiredService<IServiceScopeFactory>());
    foreach (var row in rows)
    {
      if (row!["catalog"]!.GetValue<bool>() && !bonds.IsBonded("plans"))
      {
        bonds.Bond("plans", new PlanCatalog([new(""), new("pro", "stripe", "pro"), new("manual"), new("mobile", "apple", "app")]));
        bonds.Bond("payments", new ReceiptOnly(), "apple");
      }
      if (row["ledger"]!.GetValue<bool>()) bonds.Bond("paymentRecords", records);
      var name = row["provider"]!.ToString();
      var body = row["body"]!.AsObject();
      var query = row["query"]!.AsObject();
      var verify = prefix + "/verify-payment/" + name;
      using var response = row["op"]!.ToString() switch
      {
        "updatePlan" => await client.PatchAsJsonAsync(prefix + "/plan", body),
        "handlePaymentNotification" => await client.PostAsJsonAsync(notify + name, body),
        "verifyPayment" when query.Count > 0 => await client.GetAsync(verify + "?" + query.First().Key + "=" + query.First().Value),
        "verifyPayment" => await client.PostAsJsonAsync(verify, body),
        _ => throw new InvalidOperationException()
      };
      var result = await response.Content.ReadAsStringAsync();
      Assert.True(row["statusCode"]!.GetValue<int>() == (int)response.StatusCode, $"{row} got {response.StatusCode} {result[..Math.Min(result.Length, 256)]}");
      var actual = JsonNode.Parse(result)!;
      var expected = row["result"]!;
      if (expected["props"] is { } props)
      {
        foreach (var field in new[] { "updatedAt", "planExpiresAt" })
        {
          if (props[field] == null) continue;
          var stamp = actual["props"]![field]!.ToString();
          Assert.Matches(@"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", stamp);
          Assert.InRange((DateTimeOffset.Parse(stamp) - DateTimeOffset.Parse(props[field]!.ToString())).Duration(), TimeSpan.Zero, TimeSpan.FromSeconds(60));
          props[field] = stamp;
        }
      }
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected} got {actual}");
      if (response.StatusCode == HttpStatusCode.Created) Assert.Equal(1000, Assert.Single(store.Sessions()).Quantity);
    }
    Assert.Equal(18, data["auth"]!.AsArray().Count);
    foreach (var row in data["auth"]!.AsArray())
    {
      var supplied = row!["supplied"]!.ToString();
      var header = row["header"]!.GetValue<bool>();
      using var request = new HttpRequestMessage(HttpMethod.Post, notify + row["name"] + (header ? "" : "?secret=" + supplied)) { Content = JsonContent.Create(new { }) };
      if (header) request.Headers.Add("x-payment-notification-secret", supplied);
      var response = await second.SendAsync(request);
      if (row["reason"] is { } reason)
      {
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(reason.ToString(), (await response.Content.ReadFromJsonAsync<JsonNode>())!["error"]!.ToString());
      }
      else if (row["name"]!.ToString() == "stripe") Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
      else Assert.Equal("OK", await response.Content.ReadAsStringAsync());
    }
    Assert.Equal(HttpStatusCode.Unauthorized, (await second.GetAsync(prefix + "/verify-payment/stripe")).StatusCode);
    var other = await Signup(second);
    Assert.Equal(HttpStatusCode.Forbidden, (await second.PatchAsJsonAsync(prefix + "/plan", new { planKey = "" })).StatusCode);
    var checkout = Assert.Single(store.Sessions());
    var rejected = await second.PostAsJsonAsync("/api/users/" + other + "/verify-payment/stripe", new { subscriptionId = checkout.Id });
    Assert.Equal(HttpStatusCode.Forbidden, rejected.StatusCode);
    Assert.Equal("user.payment.transactionAlreadyClaimed", (await rejected.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    async Task Notify(string type, string status, string expected)
    {
      var payload = JsonSerializer.Serialize(new { type = "customer.subscription." + type, data = new { @object = new { customer = checkout.CustomerId, status, items = new { data = new[] { new { price = new { product = "pro" } } } } } } });
      using var req = new HttpRequestMessage(HttpMethod.Post, notify + "stripe") { Content = new StringContent(payload, Encoding.UTF8, "application/json") };
      req.Headers.Add(CaptureWebhook.Header, CaptureWebhook.Sign(payload, signing, DateTimeOffset.UtcNow.ToUnixTimeSeconds()));
      var res = await client.SendAsync(req);
      Assert.Equal("OK", await res.Content.ReadAsStringAsync());
      var profile = await client.GetFromJsonAsync<JsonNode>("/api/users/me");
      Assert.Equal(expected, profile!["props"]!["planKey"]!.ToString());
    }
    await Notify("deleted", "canceled", "");
    await Notify("updated", "past_due", "");
    await Notify("updated", "active", "pro");
    async Task<bool> Claim(string account)
    {
      try { await records.Store(new Purchase(Guid.Parse(account), "test", "same", null, null, null, JsonSerializer.SerializeToElement(new { }))); return true; }
      catch (Exception e) when (e is InvalidOperationException or Microsoft.EntityFrameworkCore.DbUpdateException) { return false; }
    }
    var outcomes = await Task.WhenAll(Claim(id), Claim(other));
    Assert.NotEqual(outcomes[0], outcomes[1]);
    Assert.Equal(Guid.Parse(outcomes[0] ? id : other), (await records.FindByTransaction("test", "same"))!.UserId);
  }
}
