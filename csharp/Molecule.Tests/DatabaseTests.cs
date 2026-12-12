using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class DatabaseTests
{
  static JsonNode? Node(object? value) => JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);
  static void Match(JsonNode? expected, JsonNode? actual) => Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  class Fixture(JsonArray calls) : ISqlPool, IDataStore, ISqlConnection
  {
    public static JsonObject Row => new() { ["id"] = 4, ["name"] = "map" };
    public Task<T> Record<T>(T result, params object?[] args) { calls.Add(Node(args)); return Task.FromResult(result); }
    public Task<SqlResult> Query(string text, params object?[] values) => Record(new SqlResult([Row], 1), "query", text, values);
    public Task<ISqlConnection> Connect() => Record<ISqlConnection>(this, "connect");
    public Task End() => Record(1, "end");
    public ValueTask DisposeAsync() { calls.Add(new JsonArray("release")); return ValueTask.CompletedTask; }
    public Task<JsonObject?> FindById(string table, object id) => Record<JsonObject?>(Row, "findById", table, id);
    public Task<JsonObject?> FindOne(string table, JsonElement where) => Record<JsonObject?>(Row, "findOne", table, where);
    public Task<JsonArray> FindMany(string table, JsonElement options = default) => Record<JsonArray>([Row], "findMany", table, Arg(options));
    static object? Arg(JsonElement el) => el.ValueKind == JsonValueKind.Undefined ? null : el;
    public Task<long> Count(string table, JsonElement where = default) => Record(1L, "count", table, Arg(where));
    static MutationResult Mutation => new(Row, 1);
    public Task<MutationResult> Create(string table, JsonObject data) => Record(Mutation, "create", table, data);
    public Task<MutationResult> UpdateById(string table, object id, JsonObject data) => Record(Mutation, "updateById", table, id, data);
    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data) => Record(Mutation, "updateMany", table, where, data);
    public Task<MutationResult> DeleteById(string table, object id) => Record(Mutation, "deleteById", table, id);
    public Task<MutationResult> DeleteMany(string table, JsonElement where) => Record(Mutation, "deleteMany", table, where);
  }
  sealed class Tx(JsonArray trace, string mode) : Fixture(new JsonArray()), ISqlPool, ISqlTransaction
  {
    Task Stage(string name)
    {
      trace.Add(name);
      if (mode == name) throw new InvalidOperationException(name);
      return Task.CompletedTask;
    }
    public async Task<ISqlTransaction> Transaction() { await Stage("begin"); return this; }
    public Task Commit() => Stage("commit");
    public Task Rollback() => Stage("rollback");
  }
  [Fact]
  public async Task PublishedGuardsDelegationAndTransactions()
  {
    var expected = JsonNode.Parse(await Published.Run("database.mjs"))!;
    var api = new DatabaseApi(new Bonds([]));
    Match(expected["missing"], new JsonArray(api.HasPool(), Assert.Throws<InvalidOperationException>(api.GetPool).Message, api.HasStore(), Assert.Throws<InvalidOperationException>(api.GetStore).Message, api.HasMigrator(), Assert.Throws<InvalidOperationException>(api.GetMigrator).Message));
    var calls = new JsonArray();
    var fixture = new Fixture(calls);
    api.SetStore(fixture);
    var row = Fixture.Row;
    Assert.Equal(465, expected["guards"]!.AsArray().Count);
    foreach (var test in expected["guards"]!.AsArray())
    {
      var arg = test!.AsObject().ContainsKey("arg") ? JsonSerializer.SerializeToElement(test["arg"]) : default;
      var before = calls.Count;
      try
      {
        object? result = test["op"]!.ToString() switch
        {
          "findOne" => await api.FindOne("things", arg),
          "findMany" => await api.FindMany("things", arg),
          "count" => await api.Count("things", arg),
          "deleteMany" => await api.DeleteMany("things", arg),
          "updateMany" => await api.UpdateMany("things", arg, row),
          _ => throw new InvalidOperationException()
        };
        Match(test["result"], Node(result));
        Assert.Null(test["error"]);
      }
      catch (ArgumentException error) { Assert.Equal(test["error"]?.ToString(), error.Message); }
      Assert.Equal(test["called"]!.GetValue<int>(), calls.Count - before);
    }
    calls.Clear();
    api.SetPool(fixture);
    api.SetMigrator((dir, opts) => () => fixture.Record(0, "migrate", dir, opts));
    var results = new JsonArray(api.HasStore(), api.HasPool(), api.HasMigrator(), api.GetStore() == fixture, api.GetPool() == fixture);
    var query = await api.Query("SELECT $1", 4);
    results.Add(Node(new { query.Rows, query.RowCount }));
    await (await api.Connect()).DisposeAsync();
    await api.RunMigrations("abc", new("demo", ["legacy"]));
    var where = JsonSerializer.SerializeToElement(new[] { new { field = "id", @operator = "=", value = 4 } });
    foreach (var x in new object?[] { await api.FindById("things", 4), await api.FindOne("things", where), await api.FindMany("things", JsonSerializer.SerializeToElement(new { where })), await api.Count("things"), await api.Create("things", row), await api.UpdateById("things", 4, row), await api.UpdateMany("things", where, row), await api.DeleteById("things", 4), await api.DeleteMany("things", JsonSerializer.SerializeToElement(Array.Empty<int>())) }) results.Add(Node(x));
    await api.End();
    Match(expected["results"], results);
    Match(expected["calls"], calls);
    Assert.Equal(6, expected["transactions"]!.AsArray().Count);
    foreach (var entry in expected["transactions"]!.AsArray())
    {
      var trace = new JsonArray();
      var mode = entry!["mode"]!.ToString();
      if (mode != "unsupported") api.SetPool(new Tx(trace, mode));
      try
      {
        trace.Add(await api.WithTransaction(async () =>
        {
          var tx = api.GetActiveTransaction();
          trace.Add(tx != null);
          return await api.WithTransaction(async () =>
          {
            await Task.Yield();
            trace.Add(tx != null && tx == api.GetActiveTransaction());
            if (mode is "fail" or "rollback") throw new InvalidOperationException("work");
            return 7;
          });
        }));
      }
      catch (AggregateException error) { trace.Add(Node(error.InnerExceptions.Select(e => e.Message))); }
      catch (InvalidOperationException error) { trace.Add(error.Message); }
      trace.Add(api.GetActiveTransaction() != null);
      Match(entry["trace"], trace);
    }
  }
}
