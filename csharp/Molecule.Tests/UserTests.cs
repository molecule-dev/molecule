using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Molecule.Tests;

public class UserTests
{
  [Fact]
  public async Task BrowserSessionsAndPasswordRevocation()
  {
    var pg = Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES");
    var file = Path.Combine(Path.GetTempPath(), $"{Guid.NewGuid()}.db");
    try
    {
      await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
          builder.UseEnvironment("Development").UseSetting("DatabaseProvider", pg is null ? "sqlite" : "postgresql")
          .UseSetting("ConnectionStrings:Database", pg ?? $"Data Source={file};Pooling=False"));
      using var client = application.CreateClient();
      using var other = application.CreateClient();
      var email = $"{Guid.NewGuid():N}@example.org";
      var password = Guid.NewGuid().ToString();
      var login = new { email, password };
      const string root = "/api/users";
      var invalid = await client.PostAsJsonAsync(root, new { email, password = "short" });
      Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
      Assert.Equal("user.error.passwordTooShort", (await invalid.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errorKey").GetString());
      var response = await client.PostAsJsonAsync(root, new { email, password, name = "Original", emailVerified = true });
      Assert.Equal(HttpStatusCode.Created, response.StatusCode);
      var cookie = Assert.Single(response.Headers.GetValues("Set-Cookie"), s => s.StartsWith("token="));
      Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
      Assert.Contains("samesite=lax", cookie, StringComparison.OrdinalIgnoreCase);
      var body = await response.Content.ReadFromJsonAsync<JsonElement>();
      var user = body.GetProperty("user");
      Assert.False(user.TryGetProperty("passwordHash", out _));
      Assert.False(user.TryGetProperty("emailVerified", out _));
      var path = root + "/" + user.GetProperty("id").GetString();
      var loggedIn = await other.PostAsJsonAsync(root + "/log-in", login);
      Assert.Equal(HttpStatusCode.OK, loggedIn.StatusCode);
      Assert.Equal(HttpStatusCode.OK, (await client.PatchAsJsonAsync(path, new { name = "Updated" })).StatusCode);
      var restored = await client.GetFromJsonAsync<JsonElement>(root + "/me");
      Assert.Equal("Updated", restored.GetProperty("user").GetProperty("name").GetString());
      Assert.False(restored.TryGetProperty("accessToken", out _));
      var newPassword = Guid.NewGuid().ToString();
      Assert.Equal(HttpStatusCode.Forbidden, (await client.PatchAsJsonAsync(path + "/password", new { currentPassword = "incorrect", newPassword })).StatusCode);
      Assert.Equal(HttpStatusCode.OK, (await client.PatchAsJsonAsync(path + "/password", new { currentPassword = password, newPassword })).StatusCode);
      Assert.Equal(HttpStatusCode.Unauthorized, (await other.GetAsync(root + "/me")).StatusCode);
      Assert.Equal(HttpStatusCode.OK, (await client.GetAsync(root + "/me")).StatusCode);
      var logout = await client.PostAsync(root + "/logout", null);
      Assert.Equal(HttpStatusCode.OK, logout.StatusCode);
      Assert.Contains(logout.Headers.GetValues("Set-Cookie"), s => s.StartsWith("token=") && s.Contains("max-age=0"));
      Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(root + "/me")).StatusCode);
      Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(root + "/log-in", login)).StatusCode);
      Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync(root + "/log-in", new { email, password = newPassword })).StatusCode);
    }
    finally { File.Delete(file); }
  }
}
