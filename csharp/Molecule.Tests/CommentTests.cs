using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using Npgsql;

namespace Molecule.Tests;

public class CommentTests
{
  private sealed class RejectingRateLimit : IRateLimit
  {
    public Task<LimitResult> Check(string key) => Task.FromResult(new LimitResult(false, 0, 100, DateTimeOffset.UtcNow.AddSeconds(42), 42));
    public Task<LimitResult> Consume(string key, long cost = 1, LimitOptions? options = null) => Check(key);
    public Task<LimitResult> ConsumeRoute(string key, RouteLimits limits) => Check(key);
    public Task Reset(string key) => Task.CompletedTask;
    public Task<long> GetRemaining(string key) => Task.FromResult(0L);
    public Task Refund(string key, long cost = 1) => Task.CompletedTask;
    public void Configure(LimitOptions options) { }
  }

  private static void Normalize(JsonNode? node)
  {
    if (node is JsonArray array) foreach (var child in array) Normalize(child);
    if (node is not JsonObject record) return;
    foreach (var key in new[] { "id", "userId", "parentId", "createdAt", "updatedAt", "editedAt" })
    {
      if (record[key] is not { } value) continue;
      if (key.EndsWith("At")) Assert.True(DateTimeOffset.TryParse(value.ToString(), out _));
      else Assert.True(Guid.TryParse(value.ToString(), out _));
      record[key] = "present";
    }
    Normalize(record["data"]);
    Normalize(record["author"]);
  }

  [Fact]
  public async Task PublishedCommentHandlerResponses()
  {
    var dir = Directory.CreateTempSubdirectory("mol-comments-");
    try
    {
      await Compare("sqlite", $"Data Source={dir.FullName}/test.db;Pooling=False");
      if (Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES") is { } connection)
      {
        var schema = "comments_" + Guid.NewGuid().ToString("N");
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
      .UseSetting("injected:0", "@molecule/api-resource-comment")
      .UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection));
    using var client = application.CreateClient();
    using var other = application.CreateClient();
    using var anonymous = application.CreateClient();
    const string target = "/api/project/sample/comments";
    var reference = JsonNode.Parse(await Published.Run("comments.mjs"))!;
    var expected = reference["http"]!.AsArray();
    var index = 0;
    async Task<JsonNode?> Check(Task<HttpResponseMessage> task)
    {
      using var response = await task;
      var body = await response.Content.ReadAsStringAsync();
      var result = body.Length == 0 ? null : JsonNode.Parse(body);
      var normalized = result?.DeepClone();
      Normalize(normalized);
      var observed = new JsonArray((int)response.StatusCode, normalized);
      Assert.True(JsonNode.DeepEquals(expected[index], observed), $"{index}: expected {expected[index]}, got {observed}");
      index++;
      return result;
    }
    await Check(anonymous.PostAsJsonAsync(target, new { }));
    await Check(anonymous.PutAsJsonAsync("/api/comments/not-a-uuid", new { body = "x" }));
    await Check(anonymous.DeleteAsync("/api/comments/not-a-uuid"));
    var ownerSignup = await client.PostAsJsonAsync("/api/users", new { username = "owner", email = "owner@example.test", name = "Owner Name", password = Guid.NewGuid().ToString() });
    ownerSignup.EnsureSuccessStatusCode();
    var ownerId = Guid.Parse((await ownerSignup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString());
    (await client.PatchAsJsonAsync($"/api/users/{ownerId}", new { bio = "Owner bio" })).EnsureSuccessStatusCode();
    var otherSignup = await other.PostAsJsonAsync("/api/users", new { username = "other", email = "other@example.test", password = Guid.NewGuid().ToString() });
    otherSignup.EnsureSuccessStatusCode();
    var otherId = Guid.Parse((await otherSignup.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString());

    await Check(client.GetAsync("/api/comments/not-a-uuid"));
    foreach (var item in new object[] { new { }, new { body = "" }, new { body = 1, parentId = "bad", authorName = "" }, new { body = new string('x', 10001), authorName = new string('x', 121) } })
      await Check(client.PostAsJsonAsync(target, item));
    var first = await Check(client.PostAsJsonAsync(target, new { body = " first ", authorName = "ignored" }));
    var id = first!["id"]!.ToString();
    var path = "/api/comments/" + id;
    var reply = await Check(client.PostAsJsonAsync(target, new { body = "reply", parentId = id }));
    Assert.Equal(id, reply!["parentId"]!.ToString());
    var replyId = reply["id"]!.ToString();
    var third = await Check(client.PostAsJsonAsync(target, new { body = "third" }));
    var thirdId = Guid.Parse(third!["id"]!.ToString());
    var thirdNumber = third["number"]!.GetValue<int>();
    await Check(client.GetAsync(target));
    await Check(client.GetAsync(target + "?limit=1abc&offset=1"));
    await Check(client.GetAsync(path + "/replies?limit=900&offset=-3"));
    await Check(client.GetAsync(target + "/count"));
    await Check(client.GetAsync(path));
    await Check(client.PutAsJsonAsync(path, new { body = " " }));
    await Check(other.PutAsJsonAsync(path, new { body = "edited" }));
    await Check(other.DeleteAsync(path));
    var edited = await Check(client.PutAsJsonAsync(path, new { body = " edited " }));
    Assert.Equal(id, edited!["id"]!.ToString());
    var policies = application.Services.GetRequiredService<CommentPolicies>();
    policies.Register("unknown", _ => Task.FromResult(true));
    await Check(client.GetAsync(target));
    await Check(client.GetAsync(target + "/count"));
    await Check(client.GetAsync(path + "/replies"));
    await Check(client.GetAsync(path));
    await Check(client.PostAsJsonAsync(target, new { body = "denied" }));
    policies.Register("*", access => Task.FromResult(access.Action == "moderate"));
    await Check(other.DeleteAsync(path));
    policies.Clear();
    await Check(client.GetAsync(path));
    await Check(client.GetAsync("/api/comments/" + replyId));
    Assert.Equal(expected.Count, index);

    // Cross-resource parentId must return 404 JSON.
    using (var cross = await client.PostAsJsonAsync("/api/project/different/comments", new { body = "cross", parentId = thirdId }))
    {
      Assert.Equal(HttpStatusCode.NotFound, cross.StatusCode);
      Assert.Equal("resource.error.notFound", (await cross.Content.ReadFromJsonAsync<JsonNode>())!["errorKey"]!.ToString());
    }

    // Cascade delete check: deleting `first` removed `reply` AND both CommentNumbers, leaving only `third`.
    using (var scope = application.Services.CreateScope())
    {
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      await store.InitializeAsync(true);
      Assert.Equal(1, await store.Comments.CountAsync());
      Assert.Equal(1, await store.CommentNumbers.CountAsync());

      // Service-level parity checks against published @molecule/api-resource-comment.
      var svc = reference["service"]!;
      var ascFirst = await Comments.CreateNumberedComment(store, "project", "order", ownerId, new("one"));
      await Task.Delay(5);
      var ascSecond = await Comments.CreateNumberedComment(store, "project", "order", ownerId, new("two"));
      var asc = (await Comments.GetCommentsByResource(store, "project", "order", order: "asc")).Data.Select(c => c.Body).ToArray();
      var desc = (await Comments.GetCommentsByResource(store, "project", "order", order: "desc")).Data.Select(c => c.Body).ToArray();
      Assert.True(JsonNode.DeepEquals(svc["asc"], JsonSerializer.SerializeToNode(asc)));
      Assert.True(JsonNode.DeepEquals(svc["desc"], JsonSerializer.SerializeToNode(desc)));

      // HTTP ?order=asc|desc
      var httpAsc = (await client.GetFromJsonAsync<JsonNode>("/api/project/order/comments?order=asc"))!["data"]!.AsArray().Select(x => x!["body"]!.ToString()).ToArray();
      var httpDesc = (await client.GetFromJsonAsync<JsonNode>("/api/project/order/comments?order=desc"))!["data"]!.AsArray().Select(x => x!["body"]!.ToString()).ToArray();
      Assert.Equal(["one", "two"], httpAsc);
      Assert.Equal(["two", "one"], httpDesc);

      // Guest comments + moderator deletion.
      var guestErr = await Assert.ThrowsAsync<ArgumentException>(() => Comments.CreateComment(store, "project", "guest", null, new("anon")));
      Assert.StartsWith(svc["guestError"]!.ToString(), guestErr.Message);
      var guest = await Comments.CreateComment(store, "project", "guest", null, new("hello from guest", AuthorName: "  Guest User  "));
      var guestJson = JsonSerializer.SerializeToNode(guest, JsonSerializerOptions.Web)!;
      Normalize(guestJson);
      Assert.True(JsonNode.DeepEquals(svc["guest"], guestJson), $"expected {svc["guest"]}, got {guestJson}");
      Assert.Null(await Comments.UpdateComment(store, guest.Id, ownerId, "nope"));
      Assert.False(await Comments.DeleteComment(store, guest.Id, otherId, policies));
      policies.Register("project", access => Task.FromResult(access.Action == "moderate"));
      Assert.True(await Comments.DeleteComment(store, guest.Id, otherId, policies));
      policies.Clear();

      // Numbering API: GetCommentByNumber, CommentNumbers, NumberComment (idempotent + raw unnumbered).
      Assert.Null(await Comments.GetCommentByNumber(store, 0));
      var byNum = await Comments.GetCommentByNumber(store, thirdNumber);
      Assert.NotNull(byNum);
      var byNumJson = JsonSerializer.SerializeToNode(byNum, JsonSerializerOptions.Web)!;
      Normalize(byNumJson);
      Assert.True(JsonNode.DeepEquals(svc["byNumValid"], byNumJson), $"expected {svc["byNumValid"]}, got {byNumJson}");
      var map = await Comments.CommentNumbers(store, [thirdId, ascFirst.Id, ascSecond.Id]);
      Assert.Equal(svc["nums"]!["third"]!.GetValue<int>(), map[thirdId]);
      Assert.Equal(svc["nums"]!["ascFirst"]!.GetValue<int>(), map[ascFirst.Id]);
      Assert.Equal(svc["nums"]!["ascSecond"]!.GetValue<int>(), map[ascSecond.Id]);
      Assert.Equal(thirdNumber, await Comments.NumberComment(store, thirdId));
      var raw = new Comment { UserId = ownerId, ResourceType = "project", ResourceId = "raw", Body = "unnumbered" };
      store.Comments.Add(raw);
      await store.SaveChangesAsync();
      var allocated = await Comments.NumberComment(store, raw.Id);
      Assert.True(allocated > ascSecond.Number);
      Assert.Equal(allocated, await Comments.NumberComment(store, raw.Id));
      // Active-policy transaction check: policy executes inside an active DB transaction.
      var sawActiveTx = false;
      policies.Register("project", access =>
      {
        if (access.Action == "create") sawActiveTx = store.Database.CurrentTransaction != null;
        return Task.FromResult(true);
      });
      var txComment = await Comments.CreateComment(store, "project", "sample", ownerId, new("tx-ok"), policies);
      Assert.True(sawActiveTx);
      Assert.NotNull(txComment.Number);
      policies.Clear();
    }

    // 429 JSON response + Retry-After header.
    application.Services.GetRequiredService<Bonds>().Bond("rate-limit", new RejectingRateLimit());
    using (var limited = await client.PostAsJsonAsync(target, new { body = "throttled" }))
    {
      Assert.Equal((HttpStatusCode)429, limited.StatusCode);
      Assert.Equal("42", Assert.Single(limited.Headers.GetValues("Retry-After")));
      var err = (await limited.Content.ReadFromJsonAsync<JsonNode>())!;
      Assert.Equal("rateLimit.error.tooManyRequests", err["errorKey"]!.ToString());
      Assert.Equal("Too many requests. Please try again later.", err["error"]!.ToString());
    }
  }
}
