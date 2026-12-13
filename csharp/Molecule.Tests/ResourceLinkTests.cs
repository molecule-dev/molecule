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
using Npgsql;

namespace Molecule.Tests;

public class ResourceLinkTests
{
  private static void CheckRoutes(IServiceProvider services)
  {
    static string Canonical(string path) => Regex.Replace(path, @"\{[^}]+\}|:[a-zA-Z0-9_]+", "{}");
    var file = Path.Combine(AppContext.BaseDirectory, "../../../../../go/app/testdata/typescript-routes.txt");
    var routes = File.ReadLines(file).Select(line => line.Split('\t')).Where(row => row[0] is
      "@molecule/api-resource-comment" or "@molecule/api-resource-bookmark" or
      "@molecule/api-resource-reaction" or "@molecule/api-resource-follow")
      .Select(row => row[1] + " " + Canonical("/api" + row[2])).Order(StringComparer.Ordinal).ToArray();
    var endpoints = services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
      .Where(e => e.RoutePattern.RawText is string path && path.StartsWith("/api/", StringComparison.Ordinal) && !path.StartsWith("/api/users", StringComparison.Ordinal))
      .SelectMany(e => e.Metadata.GetRequiredMetadata<IHttpMethodMetadata>().HttpMethods.Select(m => m + " " + Canonical(e.RoutePattern.RawText!)))
      .Order(StringComparer.Ordinal).ToArray();
    Assert.Equal(20, routes.Length);
    Assert.Equal(routes, endpoints);
  }

  [Fact]
  public async Task PublishedResourceLinkResponses()
  {
    var dir = Directory.CreateTempSubdirectory("mol-links-");
    try
    {
      await Compare("sqlite", $"Data Source={dir.FullName}/test.db;Pooling=False");
      if (Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES") is { } connection)
      {
        var schema = "links_" + Guid.NewGuid().ToString("N");
        await using var db = new NpgsqlConnection(connection);
        await db.OpenAsync();
        await using var create = new NpgsqlCommand("CREATE SCHEMA " + schema, db);
        await create.ExecuteNonQueryAsync();
        try
        {
          var configured = new NpgsqlConnectionStringBuilder(connection) { Pooling = false, SearchPath = schema };
          await Compare("postgresql", configured.ConnectionString);
        }
        finally
        {
          await using var drop = new NpgsqlCommand("DROP SCHEMA " + schema + " CASCADE", db);
          await drop.ExecuteNonQueryAsync();
        }
      }
    }
    finally { dir.Delete(true); }
  }
  private static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder
      .UseSetting("injected:0", "@molecule/api-resource-bookmark")
      .UseSetting("injected:1", "@molecule/api-resource-follow")
      .UseSetting("injected:2", "@molecule/api-resource-reaction")
      .UseSetting("injected:3", "@molecule/api-resource-comment")
      .UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection));
    using var anonymous = application.CreateClient();
    CheckRoutes(application.Services);
    using var owner = application.CreateClient();
    using var other = application.CreateClient();
    HttpClient[] clients = [anonymous, owner, other];
    var expected = JsonNode.Parse(await Published.Run("resource-links.mjs"))!;
    var users = expected["users"]!.AsArray();
    Dictionary<Guid, string> actors = [];
    Guid first = default;
    for (int i = 1; i <= 2; i++)
    {
      var email = $"actor{i}@example.test";
      using var response = await clients[i].PostAsJsonAsync("/api/users", new { email, password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      using var scope = application.Services.CreateScope();
      var user = await scope.ServiceProvider.GetRequiredService<Store>().Accounts.SingleAsync(a => a.Email == email);
      actors.Add(user.Id, users[i]!.ToString());
      if (i == 1) first = user.Id;
    }
    Dictionary<Guid, Guid> ids = [];
    Dictionary<string, string> stamps = [];
    void CompareKeys(JsonNode? reference, JsonNode? current)
    {
      if (reference is JsonArray array)
      {
        var items = Assert.IsType<JsonArray>(current);
        Assert.Equal(array.Count, items.Count);
        for (int i = 0; i < array.Count; i++) CompareKeys(array[i], items[i]);
      }
      if (reference is not JsonObject row) return;
      var actual = Assert.IsType<JsonObject>(current);
      if (row.ContainsKey("data")) CompareKeys(row["data"], actual["data"]);
      if (row["id"] == null) return;
      var id = Guid.Parse(actual["id"]!.ToString());
      var original = Guid.Parse(row["id"]!.ToString());
      if (!ids.TryAdd(original, id)) Assert.Equal(ids[original], id);
      Assert.Equal(ids.Count, ids.Values.Distinct().Count());
      actual["id"] = original.ToString();
      foreach (var key in new[] { "userId", "followerId" })
        if (row.ContainsKey(key)) actual[key] = actors[Guid.Parse(actual[key]!.ToString())];
      foreach (var key in new[] { "createdAt", "updatedAt" })
      {
        var stamp = actual[key]!.ToString();
        Assert.Matches(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$", stamp);
        Assert.True(DateTimeOffset.TryParse(stamp, out _));
        var referenceStamp = row[key]!.ToString();
        if (!stamps.TryAdd(referenceStamp, stamp)) Assert.Equal(stamps[referenceStamp], stamp);
        actual[key] = referenceStamp;
      }
    }
    var cases = expected["cases"]!.AsArray();
    Assert.Equal(94, cases.Count);
    var checkpoints = expected["service"]!.AsArray();
    Assert.Equal(2, checkpoints.Count);
    var index = 0;
    var unavailable = false;
    using var inspection = application.Services.CreateScope();
    var database = inspection.ServiceProvider.GetRequiredService<Store>();
    var policies = application.Services.GetRequiredService<CommentPolicies>();
    foreach (var item in cases)
    {
      var sample = item!;
      if (index == checkpoints[0]![0]!.GetValue<int>())
      {
        object[] actualService = [await database.GetFollowerCount("post", "one"), await database.GetFollowingCount(first), (await database.GetFollowedIds(first, "post", ["one", "one", "two", "none"])).Order(StringComparer.Ordinal).ToArray(), await database.IsFollowing(null, "post", "one")];
        Assert.True(JsonNode.DeepEquals(checkpoints[0]![1], JsonSerializer.SerializeToNode(actualService)));
      }
      if (index == checkpoints[1]![0]!.GetValue<int>())
      {
        object[] actualService = [await database.GetReactionCounts("post", "one"), (await database.GetUserReactions("post", "one", first)).Select(r => r.Subkey).ToArray()];
        Assert.True(JsonNode.DeepEquals(checkpoints[1]![1], JsonSerializer.SerializeToNode(actualService)));
      }
      index++;
      if (sample["fail"]!.GetValue<bool>() && !unavailable)
      {
        // Run reaction concurrency, policy lifecycle, service API, and malformed JSON checks before simulating outage.
        await VerifyReactionExtras(application, owner, other, database, policies, first);
        policies.RegisterReactionResourceAccessPolicy("post", access => access.ViewerId == first);
        // Only the isolated test schema is affected. Sessions must remain available.
        await database.Database.ExecuteSqlRawAsync("""ALTER TABLE "ResourceLinks" RENAME TO "UnavailableLinks" """);
        unavailable = true;
      }
      if (sample["policy"]!.GetValue<bool>() && !policies.HasPolicies)
        policies.RegisterReactionResourceAccessPolicy("post", access => access.ViewerId == first);
      var userIdx = sample["user"]!.GetValue<int>();
      var client = clients[userIdx];
      var path = "/api" + sample["path"];
      using var request = new HttpRequestMessage(new HttpMethod(sample["method"]!.ToString().ToUpperInvariant()), path);
      if (request.Method == HttpMethod.Post)
        request.Content = new StringContent(sample["body"]?.ToJsonString() ?? "null", Encoding.UTF8, "application/json");
      using var response = await client.SendAsync(request);
      if (userIdx > 0 && path.EndsWith("/reactions", StringComparison.Ordinal))
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
      var text = await response.Content.ReadAsStringAsync();
      var actual = text.Length == 0 ? null : JsonNode.Parse(text);
      Assert.Equal(sample["status"]!.GetValue<int>(), (int)response.StatusCode);
      CompareKeys(sample["response"], actual);
      Assert.True(JsonNode.DeepEquals(sample["response"], actual), $"{path} expected {sample["response"]}, got {actual}");
    }
  }

  private static async Task VerifyReactionExtras(WebApplicationFactory<Program> application, HttpClient owner, HttpClient other, Store database, CommentPolicies policies, Guid first)
  {
    // Malformed JSON body must return structured 400 reaction.error.validationFailed.
    using (var bad = await owner.PostAsync("/api/post/malformed/reactions", new StringContent("{bad", Encoding.UTF8, "application/json")))
    {
      Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
      Assert.Equal("no-store", bad.Headers.CacheControl?.ToString());
      Assert.Equal("reaction.error.validationFailed", (await bad.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }

    // Concurrent idempotent POST WITHOUT policy.
    policies.ClearReactionResourceAccessPolicies();
    var noPolicyRace = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => owner.PostAsJsonAsync("/api/post/race-open/reactions", new { type = "fire" })));
    var openIds = new List<string>();
    foreach (var r in noPolicyRace)
    {
      Assert.Equal(HttpStatusCode.Created, r.StatusCode);
      openIds.Add((await r.Content.ReadFromJsonAsync<JsonNode>())!["id"]!.ToString());
    }
    Assert.Single(openIds.Distinct());

    // Concurrent idempotent POST WITH active policy (verifies zero PG 25P02 transaction poisoning & zero SQLite busy failures).
    policies.RegisterReactionResourceAccessPolicy("post", access => access.ViewerId == first);
    var policyRace = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => owner.PostAsJsonAsync("/api/post/race-policy/reactions", new { type = "fire" })));
    var policyIds = new List<string>();
    foreach (var r in policyRace)
    {
      Assert.Equal(HttpStatusCode.Created, r.StatusCode);
      policyIds.Add((await r.Content.ReadFromJsonAsync<JsonNode>())!["id"]!.ToString());
    }
    Assert.Single(policyIds.Distinct());

    // Wildcard '*' policy + Unregister + Clear + CanAccessReactionResource + dedicated service API.
    policies.RegisterReactionResourceAccessPolicy("*", access => access.ViewerId == first);
    Assert.True(await policies.CanAccessReactionResource("note", "n1", "read", first));
    Assert.False(await policies.CanAccessReactionResource("note", "n1", "read", Guid.NewGuid()));
    var added = await database.AddReaction("note", "n1", first, "clap", policies);
    Assert.Equal("clap", added.Subkey);
    await Assert.ThrowsAsync<ReactionResourceAccessException>(() => database.AddReaction("note", "n1", Guid.NewGuid(), "clap", policies));
    var summary = await database.GetReactionSummary("note", "n1", first);
    Assert.Equal(1, summary.Total);
    Assert.Equal(1, summary.Counts["clap"]);
    Assert.Equal(["clap"], summary.UserReactions);
    await database.RemoveReaction("note", "n1", first, "clap");
    Assert.Equal(0, (await database.GetReactionSummary("note", "n1", first)).Total);

    // Unregister 'post' leaves '*' active; Clear restores unrestricted access.
    policies.UnregisterReactionResourceAccessPolicy("post");
    Assert.True(await policies.CanAccessReactionResource("post", "p1", "read", first));
    Assert.False(await policies.CanAccessReactionResource("post", "p1", "read", Guid.NewGuid()));

    // Bonded Translation override on policy denial 404.
    var translation = application.Services.GetRequiredService<Translation>();
    translation.GetProvider().AddTranslations("en", new JsonObject { ["resource.error.notFound"] = "Custom missing reaction target" });
    using (var denied = await other.GetAsync("/api/note/n1/reactions"))
    {
      Assert.Equal(HttpStatusCode.NotFound, denied.StatusCode);
      Assert.Equal("no-store", denied.Headers.CacheControl?.ToString());
      Assert.Equal("Custom missing reaction target", (await denied.Content.ReadFromJsonAsync<JsonNode>())!["error"]!.ToString());
    }
    translation.GetProvider().AddTranslations("en", new JsonObject { ["resource.error.notFound"] = "Not found." });

    policies.ClearReactionResourceAccessPolicies();
    Assert.True(await policies.CanAccessReactionResource("note", "n1", "read", null));
  }
}
