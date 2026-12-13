using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.EntityFrameworkCore;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class AccountFactorTests
{
  private sealed class Enrollment(Totp provider, string secret) : Molecule.Core.Delegates.ITwoFactorProvider
  {
    public string GenerateSecret() => secret;
    public Task<JsonElement> GetUrls(JsonElement input) => provider.GetUrls(input);
    public Task<JsonElement> Verify(JsonElement input) => provider.Verify(input);
  }
  [Fact]
  public async Task PublishedFactorRoutes() => await RecoveryTests.WithAccountStores(Compare);
  private static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
    builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
    .UseSetting("ConnectionStrings:Database", connection).UseSetting("APP_NAME", "App")
    .UseSetting("injected:0", "@molecule/api-two-factor-otplib"));
    using var owner = application.CreateClient();
    using var peer = application.CreateClient();
    var clock = new TotpTests.Clock();
    var otp = new Totp(clock);
    var registry = application.Services.GetRequiredService<Bonds>();
    var secret = otp.GenerateSecret();
    registry.Bond("two-factor", new Enrollment(otp, secret));
    const string root = "/api/users";
    const string username = "factor";
    var password = Guid.NewGuid().ToString();
    var signup = await owner.PostAsJsonAsync(root, new { username, password });
    signup.EnsureSuccessStatusCode();
    var id = (await signup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    var path = $"{root}/{id}/verify-two-factor";
    Assert.Equal(HttpStatusCode.Unauthorized, (await peer.PostAsJsonAsync(path, new { action = "setup" })).StatusCode);
    var reference = JsonNode.Parse(await Published.Run("user-factor.mjs", JsonSerializer.Serialize(new { secret, id })))!;
    var rows = reference["result"]!.AsArray();
    Assert.Equal(15, rows.Count);
    for (int i = 0; i < rows.Count; i++)
    {
      var row = rows[i]!;
      var body = row["body"]!.AsObject();
      var login = row["name"]!.ToString() == "logIn";
      if (login) body["password"] = password;
      if (i == rows.Count - 1)
      {
        var next = reference["next"]!.ToString();
        var attempts = await Task.WhenAll(Enumerable.Range(0, 2).Select(async _ =>
        {
          using var independent = application.CreateClient();
          return await independent.PostAsJsonAsync(root + "/log-in", new { username, password, twoFactorToken = next });
        }));
        Assert.Single(attempts, r => r.StatusCode == HttpStatusCode.OK);
        Assert.Single(attempts, r => r.StatusCode == HttpStatusCode.Forbidden);
        using var scope = application.Services.CreateScope();
        var stored = await scope.ServiceProvider.GetRequiredService<Store>().Factors.SingleAsync();
        Assert.NotNull(stored.Active);
        Assert.NotEqual(secret, stored.Active);
        Assert.Equal(60000001, stored.LastStep);
        clock.Epoch += 60;
      }
      if (body["action"]?.ToString() == "setup")
      {
        var start = await owner.PostAsJsonAsync(path, new { action = "setup" });
        start.EnsureSuccessStatusCode();
        var enrollment = await start.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal(secret, enrollment!["secret"]!.ToString());
        Assert.StartsWith("data:image/png;base64,", enrollment["QRImageUrl"]!.ToString());
        enrollment.Remove("QRImageUrl");
        Assert.Equal(200, row["statusCode"]!.GetValue<int>());
        Assert.True(JsonNode.DeepEquals(row["response"], enrollment));
        continue;
      }
      var response = login ? await peer.PostAsJsonAsync(root + "/log-in", body) : await owner.PostAsJsonAsync(path, body);
      Assert.Equal(row["statusCode"]!.GetValue<int>(), (int)response.StatusCode);
      if (login) Assert.False(response.Headers.Contains("Set-Cookie"));
      var actual = await response.Content.ReadFromJsonAsync<JsonNode>();
      Assert.True(JsonNode.DeepEquals(row["response"], actual), $"Mismatch for {i}, HTTP {(int)response.StatusCode}");
    }
    Assert.Equal(HttpStatusCode.OK, (await peer.PostAsJsonAsync(root + "/log-in", new { username, password })).StatusCode);
    registry.Bond("rate-limit", new MemoryRateLimit());
    for (int i = 0; i < 6; i++)
    {
      var attempt = await owner.PostAsJsonAsync(i % 2 == 0 ? path : path + "/", new { action = "disable" });
      Assert.Equal(i == 5 ? 429 : 400, (int)attempt.StatusCode);
      Assert.Equal("5", Assert.Single(attempt.Headers.GetValues("RateLimit-Limit")));
    }
    // A partly restored account must never silently bypass its second factor.
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      await db.Accounts.ExecuteUpdateAsync(p => p.SetProperty(a => a.TwoFactorEnabled, true));
    }
    var unavailable = await peer.PostAsJsonAsync(root + "/log-in", new { username, password });
    Assert.Equal(500, (int)unavailable.StatusCode);
    Assert.Equal("user.error.twoFactorVerificationUnavailable", (await unavailable.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    Assert.False(unavailable.Headers.Contains("Set-Cookie"));
  }
}
