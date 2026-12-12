using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core.Delegates;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class NotificationRouteTests
{
  [Fact]
  public async Task PublishedNotificationRoutes() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-notification-center-database")
      .UseSetting("injected:1", "@molecule/api-resource-notification").UseSetting("injected:2", "@molecule/api-notifications-preferences"));
    using var client = application.CreateClient();
    using var other = application.CreateClient();
    using var anonymous = application.CreateClient();
    async Task<string> Signup(HttpClient http)
    {
      var response = await http.PostAsJsonAsync("/api/users", new { email = Guid.NewGuid() + "@example.org", password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      return (await response.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    }
    var userId = await Signup(client);
    await Signup(other);
    var center = application.Services.GetRequiredService<NotificationCenterApi>();
    List<JsonElement> items = [];
    foreach (var type in new[] { "mention", "task", "news", "mention" })
      items.Add(await center.Send(userId, JsonSerializer.SerializeToElement(new { type, title = "Test", body = "Example", data = new { n = items.Count } })));
    var data = JsonNode.Parse(await Published.Run("notification-routes.mjs", JsonSerializer.Serialize(new { userId, items })))!;
    var rows = data["rows"]!.AsArray();
    Assert.True(rows.Count > 90);
    foreach (var row in rows)
    {
      var http = row!["who"]?.ToString() switch { null => anonymous, "other" => other, _ => client };
      using var req = new HttpRequestMessage(new HttpMethod(row["method"]!.ToString()), row["path"]!.ToString());
      if (req.Method == HttpMethod.Put) req.Content = JsonContent.Create(row["input"]);
      using var response = await http.SendAsync(req);
      var text = await response.Content.ReadAsStringAsync();
      var body = text == "" ? null : JsonNode.Parse(text);
      Assert.True((int)response.StatusCode == row["status"]!.GetValue<int>() && JsonNode.DeepEquals(row["body"], body), $"expected {row}, got {(int)response.StatusCode} {body}");
    }
    using var scope = application.Services.CreateScope();
    var prefs = scope.ServiceProvider.GetRequiredService<NotificationPreferences>();
    foreach (var row in data["enabled"]!.AsArray())
      Assert.Equal(row![2]!.GetValue<bool>(), await prefs.IsEnabled(Guid.Parse(userId), row[0]!.ToString(), row[1]!.ToString()));
  }
}
