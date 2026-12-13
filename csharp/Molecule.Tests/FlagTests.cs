using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using Molecule.Api;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class FlagTests
{
  sealed class Clock : TimeProvider
  {
    public long Now;
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Now);
  }
  [Fact]
  public async Task PublishedEvaluationAndManagement() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var services = new ServiceCollection().AddMolecule().AddSqlStore(provider == "sqlite" ? SqlDialect.Sqlite : SqlDialect.PostgreSql, connection).BuildServiceProvider();
    var database = services.GetRequiredService<DatabaseApi>();
    await database.Query("CREATE TABLE flags(id TEXT PRIMARY KEY, name TEXT UNIQUE, enabled BOOLEAN, description TEXT, rules TEXT, percentage REAL, created_at TEXT, updated_at TEXT)");
    var clock = new Clock();
    var flags = new DatabaseFlags(database, "flags", clock);
    var cases = JsonNode.Parse(await Published.Run("flags.mjs"))!.AsArray();
    Assert.Equal(337, cases.Count);
    foreach (var item in cases)
    {
      var c = item!;
      clock.Now = c["now"]!.GetValue<long>();
      var args = c["args"]!.AsArray();
      var name = args.FirstOrDefault()?.ToString() ?? "";
      var op = c["op"]!.ToString();
      if (op == "deleteFlag")
      {
        if (c["error"] != null) Assert.Equal(c["error"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => flags.DeleteFlag(name))).Message);
        else await flags.DeleteFlag(name);
        continue;
      }
      Assert.Null(c["error"]);
      object? result = op switch
      {
        "getFlag" => await flags.GetFlag(name),
        "getAllFlags" => await flags.GetAllFlags(),
        "evaluateForUser" => await flags.EvaluateForUser(name, args[1]?.Deserialize<string[]>()),
        "setFlag" => await flags.SetFlag(args[0]!.Deserialize<JsonElement>()),
        "isEnabled" => await flags.IsEnabled(name, args.Count > 1 ? args[1]?.Deserialize<JsonElement>() : null),
        _ => throw new InvalidOperationException()
      };
      var actual = JsonSerializer.SerializeToNode(result);
      Assert.True(JsonNode.DeepEquals(c["result"], actual), $"{op} {args} expected {c["result"]} got {actual}");
    }
  }
}
