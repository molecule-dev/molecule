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

namespace Molecule.Tests;

public class ProjectRouteTests
{
  private sealed class SpyAnalytics : IAnalytics
  {
    public List<AnalyticsEvent> Events { get; } = [];
    public Task Track(AnalyticsEvent item) { lock (Events) Events.Add(item); return Task.CompletedTask; }
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      lock (Events) Events.Add(new(name, properties, UserId: userId));
      return Task.CompletedTask;
    }
  }

  private static void CheckRoutes(IServiceProvider services)
  {
    static string Canonical(string path) => Regex.Replace(path, @"\{[^}]+\}|:[a-zA-Z0-9_]+", "{}");
    var file = Path.Combine(AppContext.BaseDirectory, "../../../../../go/app/testdata/typescript-routes.txt");
    var expected = File.ReadLines(file).Select(line => line.Split('\t'))
      .Where(row => row[0] == "@molecule/api-resource-project")
      .Select(row => row[1] + " " + Canonical("/api" + row[2])).Order(StringComparer.Ordinal).ToArray();
    var actual = services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
      .Where(e => e.RoutePattern.RawText is string p && p.StartsWith("/api/projects", StringComparison.Ordinal))
      .SelectMany(e => e.Metadata.GetRequiredMetadata<IHttpMethodMetadata>().HttpMethods.Select(m => m + " " + Canonical(e.RoutePattern.RawText!)))
      .Order(StringComparer.Ordinal).ToArray();
    Assert.Equal(5, expected.Length);
    Assert.Equal(expected, actual);
  }

  [Fact]
  public async Task PublishedOwnerScopedProjects() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-resource-project"));
    CheckRoutes(application.Services);
    var analytics = new SpyAnalytics();
    application.Services.GetRequiredService<Bonds>().Bond("analytics", analytics);
    using var client = application.CreateClient();
    using var second = application.CreateClient();
    using var anonymous = application.CreateClient();
    async Task<string> Signup(HttpClient http)
    {
      var response = await http.PostAsJsonAsync("/api/users", new { email = Guid.NewGuid() + "@example.org", password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      return (await response.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    }
    var user = await Signup(client);
    var other = await Signup(second);
    var reference = JsonNode.Parse(await Published.Run("projects.mjs", JsonSerializer.Serialize(new { user, other })))!;
    var rows = reference["rows"]!.AsArray();
    Assert.Equal(28, rows.Count);
    var ids = new Dictionary<string, string>();
    var creation = new Dictionary<string, string>();
    void CompareProject(JsonNode expected, JsonNode actual, bool added)
    {
      var original = expected["id"]!.ToString();
      if (added)
      {
        Assert.True(Guid.TryParse(actual["id"]!.ToString(), out _));
        ids.Add(original, actual["id"]!.ToString());
        creation.Add(original, actual["createdAt"]!.ToString());
      }
      expected["id"] = ids[original];
      Assert.Equal(creation[original], actual["createdAt"]!.ToString());
      foreach (var key in new[] { "createdAt", "updatedAt" })
      {
        var time = actual[key]!.ToString();
        Assert.InRange((DateTimeOffset.Parse(time) - DateTimeOffset.Parse(expected[key]!.ToString())).Duration(), TimeSpan.Zero, TimeSpan.FromSeconds(60));
        expected[key] = time;
      }
    }
    foreach (var row in rows)
    {
      var who = row!["who"]?.ToString();
      var http = who == null ? anonymous : who == user ? client : second;
      var rawId = row["id"]?.ToString();
      var path = "/api/projects" + (rawId != null ? "/" + (ids.TryGetValue(rawId, out var mapped) ? mapped : rawId) : "");
      using var request = new HttpRequestMessage(new HttpMethod(row["method"]!.ToString()), path);
      if (request.Method == HttpMethod.Post || request.Method == HttpMethod.Patch) request.Content = JsonContent.Create(row["input"]);
      using var response = await http.SendAsync(request);
      Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
      var text = await response.Content.ReadAsStringAsync();
      var actual = text == "" ? null : JsonNode.Parse(text);
      var expected = row["body"];
      Assert.True((int)response.StatusCode == row["status"]!.GetValue<int>(), $"{row["op"]} expected {row["status"]} got {response.StatusCode}");
      if (expected is JsonArray list)
      {
        Assert.Equal(list.Count, actual!.AsArray().Count);
        for (int i = 0; i < list.Count; i++) CompareProject(list[i]!, actual[i]!, false);
      }
      else if (expected?["id"] != null) CompareProject(expected, actual!, row["op"]!.ToString() == "create");
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
    // Verify project.created & project.deleted analytics against published reference.
    var firstCreated = analytics.Events.First(e => e.Name == "project.created");
    var expectedFirst = reference["firstCreatedEvent"]!;
    Assert.Equal(expectedFirst["userId"]!.ToString(), firstCreated.UserId);
    Assert.True(JsonNode.DeepEquals(expectedFirst["properties"], JsonSerializer.SerializeToNode(firstCreated.Properties, JsonSerializerOptions.Web)));
    Assert.Equal(reference["deletedEventCount"]!.GetValue<int>(), analytics.Events.Count(e => e.Name == "project.deleted"));

    // Malformed/non-object JSON, non-string name, and non-array packages guard.
    foreach (var bad in new[] { "{bad", "[]", "null", """{"name":123,"projectType":"app"}""" })
    {
      using var res = await client.PostAsync("/api/projects", new StringContent(bad, Encoding.UTF8, "application/json"));
      Assert.Equal(HttpStatusCode.BadRequest, res.StatusCode);
      Assert.Equal("no-store", res.Headers.CacheControl?.ToString());
      Assert.Equal("project.error.nameAndTypeRequired", (await res.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }
    using (var nonArrayPackages = await client.PostAsJsonAsync("/api/projects", new { name = "NonArrayPkg", projectType = "app", packages = "not-an-array" }))
    {
      Assert.Equal(HttpStatusCode.Created, nonArrayPackages.StatusCode);
      var created = (await nonArrayPackages.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Empty(created["packages"]!.AsArray());
      var pid = created["id"]!.ToString();
      using var badPatch = await client.PatchAsync("/api/projects/" + pid, new StringContent("[]", Encoding.UTF8, "application/json"));
      Assert.Equal(HttpStatusCode.BadRequest, badPatch.StatusCode);
      // Concurrent PATCH merges must preserve all sibling settings & envVars keys.
      var patches = await Task.WhenAll(
        client.PatchAsJsonAsync("/api/projects/" + pid, new { settings = new { k1 = "v1" }, envVars = new { E1 = "1" } }),
        client.PatchAsJsonAsync("/api/projects/" + pid, new { settings = new { k2 = "v2" }, envVars = new { E2 = "2" } }),
        client.PatchAsJsonAsync("/api/projects/" + pid, new { settings = new { k3 = "v3" }, envVars = new { E3 = "3" } }));
      foreach (var p in patches) Assert.Equal(HttpStatusCode.OK, p.StatusCode);
      var afterMerge = (await client.GetFromJsonAsync<JsonNode>("/api/projects/" + pid))!;
      Assert.Equal("v1", afterMerge["settings"]!["k1"]!.ToString());
      Assert.Equal("v2", afterMerge["settings"]!["k2"]!.ToString());
      Assert.Equal("v3", afterMerge["settings"]!["k3"]!.ToString());
      Assert.Equal("1", afterMerge["envVars"]!["E1"]!.ToString());
      Assert.Equal("2", afterMerge["envVars"]!["E2"]!.ToString());
      Assert.Equal("3", afterMerge["envVars"]!["E3"]!.ToString());
    }

    // Concurrent POST slug uniqueness race: 4 identical names produce 4 distinct slugs.
    var raced = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => client.PostAsJsonAsync("/api/projects", new { name = "Race Slug", projectType = "app" })));
    var slugs = new List<string>();
    foreach (var r in raced)
    {
      Assert.Equal(HttpStatusCode.Created, r.StatusCode);
      slugs.Add((await r.Content.ReadFromJsonAsync<JsonNode>())!["slug"]!.ToString());
    }
    Assert.Equal(["race-slug", "race-slug-2", "race-slug-3", "race-slug-4"], slugs.Order(StringComparer.Ordinal).ToArray());

    // Bonded Translation override.
    var translation = application.Services.GetRequiredService<Translation>();
    translation.GetProvider().AddTranslations("en", new JsonObject { ["project.error.forbidden"] = "Custom project forbidden" });
    using (var denied = await client.GetAsync("/api/projects/not-a-uuid"))
    {
      Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
      Assert.Equal("Custom project forbidden", (await denied.Content.ReadFromJsonAsync<JsonNode>())!["error"]!.ToString());
    }

    // 500 error paths (listFailed & createFailed).
    using (var scope = application.Services.CreateScope())
      await scope.ServiceProvider.GetRequiredService<Store>().Database.ExecuteSqlRawAsync("""ALTER TABLE "Projects" RENAME TO "UnavailableProjects" """);
    using (var listErr = await client.GetAsync("/api/projects"))
    {
      var expectedFailure = reference["failures"]![0]!;
      Assert.Equal(expectedFailure["status"]!.GetValue<int>(), (int)listErr.StatusCode);
      Assert.True(JsonNode.DeepEquals(expectedFailure["body"], await listErr.Content.ReadFromJsonAsync<JsonNode>()));
    }
    using (var createErr = await client.PostAsJsonAsync("/api/projects", new { name = "Boom", projectType = "app" }))
    {
      Assert.Equal(HttpStatusCode.InternalServerError, createErr.StatusCode);
      Assert.Equal("project.error.createFailed", (await createErr.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }
  }
}
