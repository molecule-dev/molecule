using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ResourceStoreTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => new(2026, 3, 1, 10, 0, 0, TimeSpan.Zero); }
  [Fact]
  public async Task PublishedOperationsAndQueryGuards() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var services = new ServiceCollection().AddMolecule().AddSqlStore(provider == "sqlite" ? SqlDialect.Sqlite : SqlDialect.PostgreSql, connection).BuildServiceProvider();
    var database = services.GetRequiredService<DatabaseApi>();
    await database.Query("""CREATE TABLE notes (id TEXT PRIMARY KEY,title TEXT NOT NULL,"createdAt" TEXT NOT NULL,"updatedAt" TEXT NOT NULL)""");
    var data = JsonNode.Parse(await Published.Run("resources.mjs"))!;
    var store = new ResourceStore(new ResourceDefinition("Note", "notes", input =>
    {
      if (input["title"]?.GetValueKind() != JsonValueKind.String) throw new ArgumentException("Note.title: Invalid input: expected string, received " + (input.ContainsKey("title") ? "boolean" : "undefined"));
      return new JsonObject { ["title"] = input["title"]!.ToString() };
    }), database, new Clock());
    Assert.Equal(222, data["cases"]!.AsArray().Count);
    foreach (var row in data["cases"]!.AsArray())
    {
      var args = row!["args"]!;
      var props = args["props"]?.AsObject();
      var id = args["id"]?.ToString();
      var result = row["op"]!.ToString() switch
      {
        "create" => await store.Create(props!, id),
        "read" => await store.Read(id!, props),
        "update" => await store.Update(id!, props!),
        "del" => await store.Delete(id!),
        "query" => await store.Query(args["query"]!.AsObject()),
        _ => throw new InvalidOperationException()
      };
      var expected = row["result"]!;
      Assert.True(expected["statusCode"]!.GetValue<int>() == result.StatusCode && JsonNode.DeepEquals(expected["body"], result.Body), $"expected {row} got {result.StatusCode} {result.Body}");
    }
    foreach (var row in data["responses"]!.AsArray())
    {
      var result = ResourcePipeline.RespondError(row!["error"]?.AsObject(), 500, "fallback", "failed");
      Assert.Equal(row["status"]!.GetValue<int>(), result.StatusCode);
      Assert.True(JsonNode.DeepEquals(row["body"], result.Body));
    }
    foreach (var row in data["mappings"]!.AsArray())
    {
      var mode = row!["mode"]!.ToString();
      var handler = ResourcePipeline.AdaptHandler(
        req => Task.FromResult<ResourceResult?>(mode == "next" ? null : new(200, req.Body!)),
        req => Task.FromResult(mode == "early" ? new ResourceMapping(Response: new ResourceResult(409, "conflict")) : new ResourceMapping(mode == "mapped" ? req with { Body = "mapped" } : req)),
        (result, req) => Task.FromResult(result with { Body = new JsonArray(req.Body?.DeepClone(), result.Body.DeepClone()) }));
      var mapped = await handler(new(new(), new(), "input"));
      if (row["result"] == null) Assert.Null(mapped);
      else
      {
        Assert.Equal(row["result"]!["statusCode"]!.GetValue<int>(), mapped!.StatusCode);
        Assert.True(JsonNode.DeepEquals(row["result"]!["body"], mapped.Body));
      }
    }
    foreach (var row in data["helpers"]!.AsArray())
    {
      object? value = row![0]?.GetValueKind() == JsonValueKind.String ? (object)row[0]!.ToString() : row[0];
      var results = new object?[] { value, ResourceRoutes.QueryString(value), ResourceRoutes.QueryOffset(value), ResourceRoutes.QueryLimit(value), ResourceRoutes.QueryLimit(value, 10), ResourceRoutes.GetUserId(new JsonObject { ["userId"] = row[0]?.DeepClone() }) };
      Assert.True(JsonNode.DeepEquals(row, JsonSerializer.SerializeToNode(results)), row.ToString());
    }
  }
}
