using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CommentTests
{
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
    const string target = "/api/project/sample/comments";
    var expected = JsonNode.Parse(await Published.Run("comments.mjs"))!.AsArray();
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
    await Check(client.PostAsJsonAsync(target, new { }));
    foreach (var (user, address) in new[] { (client, "owner@example.test"), (other, "other@example.test") })
      (await user.PostAsJsonAsync("/api/users", new { email = address, password = Guid.NewGuid().ToString() })).EnsureSuccessStatusCode();
    foreach (var item in new object[] { new { }, new { body = "" }, new { body = 1, parentId = "bad", authorName = "" }, new { body = new string('x', 10001), authorName = new string('x', 121) } })
      await Check(client.PostAsJsonAsync(target, item));
    var first = await Check(client.PostAsJsonAsync(target, new { body = " first ", authorName = "ignored" }));
    var id = first!["id"]!.ToString();
    var path = "/api/comments/" + id;
    var reply = await Check(client.PostAsJsonAsync(target, new { body = "reply", parentId = id }));
    Assert.Equal(id, reply!["parentId"]!.ToString());
    await Check(client.PostAsJsonAsync(target, new { body = "third" }));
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
    await Check(client.GetAsync(path));
    await Check(client.PostAsJsonAsync(target, new { body = "denied" }));
    policies.Register("*", access => Task.FromResult(access.Action == "moderate"));
    await Check(other.DeleteAsync(path));
    policies.Clear();
    await Check(client.GetAsync(path));
    Assert.Equal(expected.Count, index);
    using var scope = application.Services.CreateScope();
    var store = scope.ServiceProvider.GetRequiredService<Store>();
    await store.InitializeAsync(true);
    Assert.Equal(3, await store.CommentNumbers.CountAsync());
  }
}
