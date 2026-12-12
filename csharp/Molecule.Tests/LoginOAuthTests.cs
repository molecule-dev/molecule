using Microsoft.Extensions.DependencyInjection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Net.Http.Headers;
using Molecule.Core;
using Molecule.Api;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class LoginOAuthTests
{
  private sealed class Verifier : IOAuthVerifier
  {
    public JsonObject? Profile;
    public JsonArray Calls = [];
    public Task<JsonObject?> Verify(string code, string? verifier = null, string? redirectUri = null)
    {
      Calls.Add(JsonSerializer.SerializeToNode(new[] { code, verifier, redirectUri }));
      return Task.FromResult(Profile);
    }
  }
  [Fact]
  public async Task PublishedCallbacks() => await RecoveryTests.WithAccountStores(Compare);
  private static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
    builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
    .UseSetting("ConnectionStrings:Database", connection).UseSetting("APP_ORIGIN", "https://app.example")
    .UseSetting("injected:0", "@molecule/api-oauth-google"));
    using var client = application.CreateClient(new WebApplicationFactoryClientOptions { HandleCookies = false });
    var verifier = new Verifier();
    application.Services.GetRequiredService<Bonds>().Bond("oauth-verify", verifier, "google");
    const string root = "/api/users";
    const string login = root + "/log-in/oauth";
    var cases = JsonNode.Parse(await Published.Run("oauth-login.mjs"))!.AsArray();
    Assert.Equal(15, cases.Count);
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      db.Accounts.Add(new Account { Email = "case@example.org", Username = "test", TwoFactorEnabled = true, Identity = new OAuthIdentity { Server = "google", Subject = "secured", EmailVerified = true } });
      await db.SaveChangesAsync();
    }
    foreach (var item in cases)
    {
      var row = item!;
      verifier.Profile = row["data"]?.AsObject();
      verifier.Calls.Clear();
      var expected = row["response"]!;
      using var request = new HttpRequestMessage(HttpMethod.Post, login) { Content = JsonContent.Create(row["body"]) };
      if (row["jar"]!.AsObject().Count > 0) request.Headers.Add("Cookie", string.Join("; ", row["jar"]!.AsObject().Select(p => p.Key + "=" + Uri.EscapeDataString(p.Value!.ToString()))));
      var response = await client.SendAsync(request);
      Assert.Equal(expected["statusCode"]!.GetValue<int>(), (int)response.StatusCode);
      var actual = await response.Content.ReadFromJsonAsync<JsonNode>(); Assert.True(JsonNode.DeepEquals(expected["body"], actual), $"expected {expected["body"]}, got {actual}");
      Assert.True(JsonNode.DeepEquals(row["calls"], verifier.Calls));
      var cleared = response.Headers.TryGetValues("Set-Cookie", out var values) ? values.Select(v => SetCookieHeaderValue.Parse(v)).ToArray() : [];
      Assert.Equal(row["cleared"]!.AsArray().Count, cleared.Length);
      for (int i = 0; i < cleared.Length; i++)
      {
        var cookie = cleared[i];
        var options = row["cleared"]![i]!["options"]!;
        Assert.Equal(row["cleared"]![i]!["name"]!.ToString(), cookie.Name.ToString());
        Assert.Equal(options["path"]!.ToString(), cookie.Path.ToString());
        Assert.Equal(options["secure"]?.GetValue<bool>() ?? false, cookie.Secure);
        Assert.Equal(options["sameSite"]?.ToString() ?? "unspecified", cookie.SameSite.ToString().ToLowerInvariant());
        Assert.True(cookie.Expires < DateTimeOffset.UtcNow);
        Assert.Equal("", cookie.Value.ToString());
      }
    }
    using var owner = application.CreateClient();
    var password = Guid.NewGuid().ToString();
    var email = "other@example.org";
    var signup = await owner.PostAsJsonAsync(root, new { username = "existing", email, password });
    signup.EnsureSuccessStatusCode();
    var oldId = (await signup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    async Task<HttpResponseMessage> Login(string subject, bool verified, string input)
    {
      verifier.Profile = new JsonObject { ["username"] = "existing@example.org", ["oauthServer"] = "google", ["oauthId"] = subject, ["email"] = input, ["emailVerified"] = verified, ["name"] = "Cloud" };
      using var request = new HttpRequestMessage(HttpMethod.Post, login) { Content = JsonContent.Create(new { code = "fixture", server = "google", state = "match" }) };
      request.Headers.Add("Cookie", "oauth_state=match");
      return await client.SendAsync(request);
    }
    Assert.Equal(HttpStatusCode.Conflict, (await Login("user1", false, email)).StatusCode);
    Assert.Equal(HttpStatusCode.OK, (await owner.GetAsync(root + "/me")).StatusCode);
    var claim = await Login("user1", true, email);
    claim.EnsureSuccessStatusCode();
    var result = (await claim.Content.ReadFromJsonAsync<JsonObject>())!;
    Assert.Single(result);
    Assert.Equal(oldId, result["props"]!["id"]!.ToString());
    Assert.Null(result["props"]!["oauthId"]);
    Assert.Null(result["props"]!["passwordHash"]);
    Assert.True(claim.Headers.Contains("Authorization"));
    Assert.Equal(HttpStatusCode.Unauthorized, (await owner.GetAsync(root + "/me")).StatusCode);
    Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(root + "/log-in", new { email, password })).StatusCode);
    var created = await Login("user2", true, "new@example.org");
    created.EnsureSuccessStatusCode();
    var user = (await created.Content.ReadFromJsonAsync<JsonNode>())!["props"]!;
    Assert.Equal("existing2", user["username"]!.ToString());
    var again = await Login("user2", true, "new@example.org");
    Assert.Equal(user["id"]!.ToString(), (await again.Content.ReadFromJsonAsync<JsonNode>())!["props"]!["id"]!.ToString());
  }
}
