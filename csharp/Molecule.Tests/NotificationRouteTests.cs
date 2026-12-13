using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public class NotificationRouteTests
{
  private sealed class MemoryActivitySink : IActivitySink
  {
    public List<ActivityEvent> Records { get; } = [];
    public Task RecordAsync(ActivityEvent activity)
    {
      lock (Records) Records.Add(activity);
      return Task.CompletedTask;
    }
  }

  private static void CheckRoutes(IServiceProvider services)
  {
    static string Canonical(string path) => Regex.Replace(path, @"\{[^}]+\}|:[a-zA-Z0-9_]+", "{}");
    var file = Path.Combine(AppContext.BaseDirectory, "../../../../../go/app/testdata/typescript-routes.txt");
    var expected = File.ReadLines(file).Select(line => line.Split('\t'))
      .Where(row => row[0] is "@molecule/api-notifications-preferences" or "@molecule/api-resource-notification")
      .Select(row => row[1] + " " + Canonical("/api" + row[2])).Order(StringComparer.Ordinal).ToArray();
    var actual = services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
      .Where(e => e.RoutePattern.RawText is string p && (p.StartsWith("/api/notifications", StringComparison.Ordinal) || p.StartsWith("/api/me/notification-preferences", StringComparison.Ordinal)))
      .SelectMany(e => e.Metadata.GetRequiredMetadata<IHttpMethodMetadata>().HttpMethods.Select(m => m + " " + Canonical(e.RoutePattern.RawText!)))
      .Order(StringComparer.Ordinal).ToArray();
    Assert.Equal(9, expected.Length);
    Assert.Equal(expected, actual);
  }

  [Fact]
  public async Task PublishedNotificationRoutes() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-notification-center-database")
      .UseSetting("injected:1", "@molecule/api-resource-notification").UseSetting("injected:2", "@molecule/api-notifications-preferences")
      .UseSetting("injected:3", "@molecule/api-emails-capture"));
    CheckRoutes(application.Services);
    using var client = application.CreateClient();
    using var other = application.CreateClient();
    using var racer = application.CreateClient();
    using var anonymous = application.CreateClient();
    async Task<string> Signup(HttpClient http)
    {
      var response = await http.PostAsJsonAsync("/api/users", new { email = Guid.NewGuid() + "@example.org", password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      return (await response.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    }
    var userId = await Signup(client);
    var otherId = await Signup(other);
    var racerId = await Signup(racer);
    var center = application.Services.GetRequiredService<NotificationCenterApi>();
    List<JsonElement> items = [];
    foreach (var type in new[] { "mention", "task", "news", "mention" })
      items.Add(await center.Send(userId, JsonSerializer.SerializeToElement(new { type, title = "Test", body = "Example", data = new { n = items.Count } })));
    var data = JsonNode.Parse(await Published.Run("notification-routes.mjs", JsonSerializer.Serialize(new { userId, otherId, items })))!;
    var rows = data["rows"]!.AsArray();
    Assert.True(rows.Count > 100);
    foreach (var row in rows)
    {
      var http = row!["who"]?.ToString() switch { null => anonymous, "other" => other, _ => client };
      var path = row["path"]!.ToString();
      using var req = new HttpRequestMessage(new HttpMethod(row["method"]!.ToString()), path);
      if (req.Method == HttpMethod.Put) req.Content = JsonContent.Create(row["input"]);
      using var response = await http.SendAsync(req);
      if (path.StartsWith("/api/me/notification-preferences", StringComparison.Ordinal))
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
      var text = await response.Content.ReadAsStringAsync();
      var body = text == "" ? null : JsonNode.Parse(text);
      Assert.True((int)response.StatusCode == row["status"]!.GetValue<int>() && JsonNode.DeepEquals(row["body"], body), $"expected {row}, got {(int)response.StatusCode} {body}");
    }
    foreach (var (content, mediaType) in new[] { ("{bad", "application/json"), ("not json", "text/plain"), ("", "application/json") })
    {
      using var malformed = await client.PutAsync("/api/me/notification-preferences", new StringContent(content, Encoding.UTF8, mediaType));
      Assert.Equal(HttpStatusCode.BadRequest, malformed.StatusCode);
      Assert.Equal("no-store", malformed.Headers.CacheControl?.ToString());
      var err = (await malformed.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Equal("notificationsPreferences.error.validationFailed", err["errorKey"]!.ToString());
    }
    // Concurrent PUT merge race on a brand-new user (both first-insert PK race and sibling-channel merge).
    var concurrent = await Task.WhenAll(
      racer.PutAsJsonAsync("/api/me/notification-preferences", new { order = new { email = false } }),
      racer.PutAsJsonAsync("/api/me/notification-preferences", new { order = new { push = false } }),
      racer.PutAsJsonAsync("/api/me/notification-preferences", new { order = new { sms = false } }),
      racer.PutAsJsonAsync("/api/me/notification-preferences", new { billing = new { inApp = false } }));
    foreach (var r in concurrent)
    {
      Assert.Equal(HttpStatusCode.OK, r.StatusCode);
      Assert.Equal("no-store", r.Headers.CacheControl?.ToString());
    }
    var merged = (await racer.GetFromJsonAsync<JsonNode>("/api/me/notification-preferences"))!["preferences"]!;
    Assert.False(merged["order"]!["email"]!.GetValue<bool>());
    Assert.False(merged["order"]!["push"]!.GetValue<bool>());
    Assert.False(merged["order"]!["sms"]!.GetValue<bool>());
    Assert.True(merged["order"]!["inApp"]!.GetValue<bool>());
    Assert.False(merged["billing"]!["inApp"]!.GetValue<bool>());
    Assert.True(merged["billing"]!["email"]!.GetValue<bool>());
    using (var scope = application.Services.CreateScope())
    {
      var prefs = scope.ServiceProvider.GetRequiredService<NotificationPreferences>();
      foreach (var row in data["enabled"]!.AsArray())
        Assert.Equal(row![2]!.GetValue<bool>(), await prefs.IsEnabled(Guid.Parse(userId), row[0]!.ToString(), row[1]!.ToString()));
      // Gate a real EmailCapture dispatch path using IsEnabled().
      var sink = new MemoryActivitySink();
      application.Services.GetRequiredService<Activity>().SetSink(sink);
      var emails = application.Services.GetRequiredService<Emails>();
      var racerGuid = Guid.Parse(racerId);
      async Task Dispatch(string type, string subject)
      {
        if (await prefs.IsEnabled(racerGuid, type, "email"))
          await emails.SendMail(new("no-reply@example.org", ["racer@example.org"], subject, "body"));
      }
      await Dispatch("order", "suppressed-order-email");
      await Dispatch("billing", "allowed-billing-email");
      await Dispatch("security.alert", "default-on-alert");
      Assert.Equal(["allowed-billing-email", "default-on-alert"], sink.Records.Select(r => r.Summary ?? "").ToArray());
    }
    // Bonded I18n override check against published @molecule/api-notifications-preferences.
    var translation = application.Services.GetRequiredService<Translation>();
    translation.GetProvider().AddTranslations("en", new JsonObject
    {
      ["notificationsPreferences.error.validationFailed"] = "Custom invalid payload",
      ["resource.error.unauthorized"] = "Custom unauthorized"
    });
    foreach (var row in data["translated"]!.AsArray())
    {
      var handler = row!["handler"]!.ToString();
      using var response = handler == "getPreferences"
        ? await anonymous.GetAsync("/api/me/notification-preferences")
        : await client.PutAsJsonAsync("/api/me/notification-preferences", Array.Empty<int>());
      Assert.Equal(row["status"]!.GetValue<int>(), (int)response.StatusCode);
      Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
      Assert.True(JsonNode.DeepEquals(row["body"], await response.Content.ReadFromJsonAsync<JsonNode>()));
    }
    // 500 error paths against published @molecule/api-notifications-preferences.
    using (var scope = application.Services.CreateScope())
      await scope.ServiceProvider.GetRequiredService<Store>().Database.ExecuteSqlRawAsync("""ALTER TABLE "ChannelSettings" RENAME TO "UnavailableChannels" """);
    foreach (var row in data["failures"]!.AsArray())
    {
      var handler = row!["handler"]!.ToString();
      using var response = handler == "getPreferences"
        ? await client.GetAsync("/api/me/notification-preferences")
        : await client.PutAsJsonAsync("/api/me/notification-preferences", new { a = new { email = false } });
      Assert.Equal(row["status"]!.GetValue<int>(), (int)response.StatusCode);
      Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
      Assert.True(JsonNode.DeepEquals(row["body"], await response.Content.ReadFromJsonAsync<JsonNode>()));
    }
  }
}
