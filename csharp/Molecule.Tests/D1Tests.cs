using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class D1Tests
{
  sealed class RecordingAnalytics : IAnalytics
  {
    public readonly List<(string Name, IReadOnlyDictionary<string, object> Properties)> Events = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      Events.Add((name, properties));
      return Task.CompletedTask;
    }
  }

  [Fact]
  public async Task PublishedPool()
  {
    var expected = JsonNode.Parse(await Published.Run("d1.mjs"))!;
    Assert.Equal(expected["missing"]!.ToString(), Assert.Throws<ArgumentException>(() => new D1Pool(null)).Message);

    // Capabilities match published npm verbatim
    var expectedCaps = expected["capabilities"]!.AsObject();
    Assert.Equal(expectedCaps.Count, D1Pool.SqlCapabilities.Count);
    foreach (var (key, node) in expectedCaps)
    {
      Assert.True(D1Pool.SqlCapabilities.TryGetValue(key, out var cap), $"missing capability {key}");
      Assert.Equal(node!["support"]!.ToString(), cap.Support);
      Assert.Equal(node["note"]?.ToString(), cap.Note);
    }

    // All 104 query/placeholder/comment/escape/error cases (including E'...' escaped strings)
    var rows = expected["rows"]!.AsArray(); Assert.Equal(104, rows.Count);
    foreach (var row in rows)
    {
      int mode = row!["mode"]!.GetValue<int>();
      JsonArray calls = [];
      var pool = new D1Pool((sql, args) =>
      {
        calls.Add(JsonSerializer.SerializeToNode(new object[] { sql, args }));
        if (sql.StartsWith("FAIL", StringComparison.Ordinal)) throw new Exception("rejected");
        return Task.FromResult(mode switch
        {
          0 => new D1Response(),
          1 => new D1Response([new JsonObject { ["x"] = 1 }], 9),
          2 => new D1Response([], 2),
          _ => new D1Response([new JsonObject { ["x"] = 2 }, new JsonObject { ["x"] = 3 }])
        });
      });
      await using var connection = await pool.Connect();
      var values = row["values"]!.Deserialize<object?[]>()!;
      string sql = row["sql"]!.ToString();
      Task<SqlResult> Query() => mode % 2 == 1 ? connection.Query(sql, values) : pool.Query(sql, values);
      if (row["error"] != null)
      {
        var e = await Record.ExceptionAsync(Query);
        Assert.Equal(row["error"]!.ToString(), e?.Message);
        Assert.Equal(row["statement"]?.ToString(), e?.Data["sql"]?.ToString());
      }
      else
      {
        var result = await Query();
        Assert.True(JsonNode.DeepEquals(row["result"]!["rows"], result.Rows));
        Assert.Equal(row["result"]!["rowCount"]!.GetValue<long>(), result.RowCount);
      }
      Assert.True(JsonNode.DeepEquals(row["calls"], calls), $"expected {row["calls"]} got {calls}");
      await pool.End();
    }

    // DateTime / DateTimeOffset & byte[] coercion matches published npm
    JsonArray coercedCalls = [];
    var coercePool = new D1Pool((sql, args) =>
    {
      coercedCalls.Add(JsonSerializer.SerializeToNode(new object[]
      {
        sql,
        args.Select(a => a is byte[] b ? b.Select(x => (int)x).ToArray() : a).ToArray()
      }));
      return Task.FromResult(new D1Response([], 1));
    });
    await coercePool.Query(
      "INSERT INTO bin (at, raw) VALUES ($1, $2)",
      new DateTimeOffset(2026, 4, 5, 6, 7, 8, 901, TimeSpan.Zero),
      new byte[] { 1, 2, 255 });
    Assert.True(JsonNode.DeepEquals(expected["coercedCalls"], coercedCalls), $"expected {expected["coercedCalls"]} got {coercedCalls}");

    JsonArray dtCalls = [];
    var dtPool = new D1Pool((sql, args) =>
    {
      dtCalls.Add(JsonSerializer.SerializeToNode(args));
      return Task.FromResult(new D1Response([], 1));
    });
    await dtPool.Query("SELECT $1", new DateTime(2026, 4, 5, 6, 7, 8, 901, DateTimeKind.Utc));
    Assert.Equal("2026-04-05T06:07:08.901Z", dtCalls[0]![0]!.ToString());

    // Already-tagged error rethrow + AnalyticsApi TrackBondFailure classification
    var bonds = new Bonds([]);
    var recorder = new RecordingAnalytics();
    var analytics = new AnalyticsApi(bonds);
    analytics.SetProvider(recorder);
    List<string> callbackCodes = [];

    var taggedPool = new D1Pool((_, _) =>
    {
      var err = new InvalidOperationException("already contexted");
      err.Data["sql"] = "ORIGINAL SQL";
      err.Data["code"] = "SQLITE_CONSTRAINT_UNIQUE";
      throw err;
    }, callbackCodes.Add, analytics);
    var taggedEx = await Assert.ThrowsAsync<InvalidOperationException>(() => taggedPool.Query("INSERT INTO t VALUES ($1)", "secret-val"));
    Assert.Equal(expected["alreadyTagged"]!["message"]!.ToString(), taggedEx.Message);
    Assert.Equal(expected["alreadyTagged"]!["sql"]!.ToString(), taggedEx.Data["sql"]?.ToString());
    Assert.Equal(expected["alreadyTagged"]!["code"]!.ToString(), taggedEx.Data["code"]?.ToString());

    var unknownPool = new D1Pool((_, _) =>
    {
      var err = new InvalidOperationException("boom");
      err.Data["code"] = "not-sqlite";
      throw err;
    }, callbackCodes.Add, analytics);
    var unknownEx = await Assert.ThrowsAsync<InvalidOperationException>(() => unknownPool.Query("SELECT $1", "secret-val-2"));
    Assert.Equal(expected["unknownCodeFailure"]!["message"]!.ToString(), unknownEx.Message);
    Assert.Equal(expected["unknownCodeFailure"]!["sql"]!.ToString(), unknownEx.Data["sql"]?.ToString());
    Assert.Equal(expected["unknownCodeFailure"]!["code"]!.ToString(), unknownEx.Data["code"]?.ToString());

    var expectedTelemetry = expected["telemetry"]!.AsArray();
    Assert.Equal(expectedTelemetry.Count, recorder.Events.Count);
    Assert.Equal(new[] { "SQLITE_CONSTRAINT_UNIQUE", "D1Error" }, callbackCodes);
    for (int i = 0; i < expectedTelemetry.Count; i++)
    {
      Assert.Equal(expectedTelemetry[i]!["name"]!.ToString(), recorder.Events[i].Name);
      Assert.Equal(expectedTelemetry[i]!["bond"]!.ToString(), recorder.Events[i].Properties["bond"].ToString());
      Assert.Equal(expectedTelemetry[i]!["operation"]!.ToString(), recorder.Events[i].Properties["operation"].ToString());
      Assert.Equal(expectedTelemetry[i]!["errorName"]!.ToString(), recorder.Events[i].Properties["errorName"].ToString());
      var serialized = JsonSerializer.Serialize(recorder.Events[i].Properties);
      Assert.DoesNotContain("secret-val", serialized, StringComparison.Ordinal);
      Assert.DoesNotContain("already contexted", serialized, StringComparison.Ordinal);
      Assert.DoesNotContain("INSERT INTO", serialized, StringComparison.Ordinal);
    }
  }

  [Fact]
  public async Task PublishedStore()
  {
    var published = JsonNode.Parse(await Published.Run("sql-store.mjs", "{\"driver\":\"d1\",\"config\":{}}"))!;
    Assert.True(Guid.TryParse(published["generated"]?.ToString(), out _));
    var cases = published["cases"]!.AsArray(); Assert.Equal(68, cases.Count); Assert.Equal(9, cases.Count(c => c!["error"] != null));
    var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".sqlite");
    try
    {
      var connection = "Data Source=" + path + ";Pooling=False";
      await using var underlying = new ServiceCollection().AddMolecule().AddSqlStore(SqlDialect.Sqlite, connection).BuildServiceProvider();
      var sqlite = underlying.GetRequiredService<DatabaseApi>();
      await using var services = new ServiceCollection().AddMolecule().AddD1Store(async (sql, parameters) =>
      {
        var result = await sqlite.Query(sql, parameters);
        return new D1Response(result.Rows, result.RowCount ?? 0);
      }).BuildServiceProvider();
      var db = services.GetRequiredService<DatabaseApi>();
      await db.Query("CREATE TABLE demo (id VARCHAR(40) PRIMARY KEY, title VARCHAR(300), weight INTEGER, note VARCHAR(40))");
      await StoreContracts.VerifyCases("d1", cases, db, "demo");
      var generated = await db.Create("demo", new() { ["title"] = "autogenerated" });
      Assert.True(Guid.TryParse(generated.Data?["id"]?.ToString(), out _));
      await Assert.ThrowsAsync<InvalidOperationException>(() => db.WithTransaction(() => Task.FromResult(1)));

      // Table without id column does not auto-inject id
      await db.Query("CREATE TABLE article_tags (article_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (article_id, tag))");
      var joinRow = await db.Create("article_tags", new() { ["article_id"] = "a1", ["tag"] = "csharp" });
      Assert.Equal("a1", joinRow.Data?["article_id"]?.ToString());
      Assert.Equal("csharp", joinRow.Data?["tag"]?.ToString());
      Assert.Null(joinRow.Data?["id"]);

      // Table with INTEGER PRIMARY KEY uses SQLite rowid instead of injecting UUID
      await db.Query("CREATE TABLE numbered (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
      var numbered = await db.Create("numbered", new() { ["label"] = "first" });
      Assert.Equal(1L, numbered.Data?["id"]?.GetValue<long>());

      // JSON and boolean store round-trip
      await db.Query("CREATE TABLE widgets (id TEXT PRIMARY KEY, active BOOLEAN, meta JSONB)");
      await db.Create("widgets", new()
      {
        ["id"] = "w1",
        ["active"] = true,
        ["meta"] = new JsonObject { ["tags"] = new JsonArray("a", "b"), ["n"] = 3 }
      });
      await db.Create("widgets", new()
      {
        ["id"] = "w2",
        ["active"] = false,
        ["meta"] = new JsonArray(1, 2)
      });
      var w1 = await db.FindById("widgets", "w1");
      var w2 = await db.FindById("widgets", "w2");
      Assert.Equal(true, w1?["active"]?.GetValue<bool>());
      Assert.Equal(false, w2?["active"]?.GetValue<bool>());
      Assert.True(JsonNode.DeepEquals(new JsonObject { ["tags"] = new JsonArray("a", "b"), ["n"] = 3 }, w1?["meta"]));
      Assert.True(JsonNode.DeepEquals(new JsonArray(1, 2), w2?["meta"]));

      await db.End(); await sqlite.End();
    }
    finally { File.Delete(path); }
  }
}
