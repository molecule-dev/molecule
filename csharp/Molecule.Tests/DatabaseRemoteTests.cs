using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class DatabaseRemoteTests
{
  [Fact]
  public async Task TargetGuardsMutatingSniffAndSqliteInspectionMatchPublishedDatabaseRemote()
  {
    var tempRoot = Path.Combine(Path.GetTempPath(), $"mol-db-remote-{Guid.NewGuid():N}");
    var outsideDir = Path.Combine(Path.GetTempPath(), $"mol-db-outside-{Guid.NewGuid():N}");
    Directory.CreateDirectory(tempRoot);
    Directory.CreateDirectory(outsideDir);
    try
    {
      var insideFile = Path.Combine(tempRoot, "app.db");
      var outsideFile = Path.Combine(outsideDir, "other.db");

      var expected = (await Published.RunJson("database-remote.mjs", JsonSerializer.Serialize(new
      {
        rootDir = tempRoot,
        insideFile,
        outsideFile
      }))).AsObject();

      var mut = expected["mutating"]!.AsObject();
      Assert.Equal(mut["select"]!.GetValue<bool>(), DatabaseRemote.IsMutating("SELECT 1"));
      Assert.Equal(mut["commentedInsert"]!.GetValue<bool>(), DatabaseRemote.IsMutating("-- note\n/* block */ INSERT INTO t VALUES (1)"));
      Assert.Equal(mut["withCte"]!.GetValue<bool>(), DatabaseRemote.IsMutating("WITH x AS (SELECT 1) SELECT * FROM x"));
      Assert.Equal(mut["drop"]!.GetValue<bool>(), DatabaseRemote.IsMutating("DROP TABLE users"));
      Assert.Equal(mut["pragma"]!.GetValue<bool>(), DatabaseRemote.IsMutating("PRAGMA table_info(\"users\")"));

      var pgPublic = await DatabaseRemote.ServerTargetAsync(
        "postgresql://u:p@db.example.com:5432/app?sslmode=require",
        "postgresql",
        resolve: _ => Task.FromResult<IReadOnlyList<ResolvedAddress>>([new ResolvedAddress("93.184.216.34", 4)]));
      Assert.Equal(expected["pgPublic"]!.GetValue<string>(), pgPublic.ConnectionString);

      var pgVerifyFull = await DatabaseRemote.ServerTargetAsync(
        "postgresql://u:p@db.example.com:5432/app?sslmode=verify-full",
        "postgresql",
        resolve: _ => Task.FromResult<IReadOnlyList<ResolvedAddress>>([new ResolvedAddress("93.184.216.34", 4)]));
      Assert.Equal(expected["pgVerifyFull"]!["connectionString"]!.GetValue<string>(), pgVerifyFull.ConnectionString);
      Assert.Equal(expected["pgVerifyFull"]!["hasSsl"]!.GetValue<bool>(), pgVerifyFull.Ssl?.RejectUnauthorized == true);

      var privErr = await Assert.ThrowsAsync<RemoteDbException>(() => DatabaseRemote.ServerTargetAsync("postgresql://u:p@127.0.0.1:5432/app", "postgresql"));
      Assert.Equal(expected["privateErr"]!["code"]!.GetValue<string>(), privErr.Code);

      var sockErr = await Assert.ThrowsAsync<RemoteDbException>(() => DatabaseRemote.ServerTargetAsync("socket:///var/run/postgresql/app", "postgresql"));
      Assert.Equal(expected["socketErr"]!["code"]!.GetValue<string>(), sockErr.Code);

      var extraErr = await Assert.ThrowsAsync<RemoteDbException>(() => DatabaseRemote.ServerTargetAsync("postgresql://u:p@db.example.com:5432/app?sslkey=/etc/passwd", "postgresql", allowPrivateNetworks: true));
      Assert.Equal(expected["extraParamErr"]!["code"]!.GetValue<string>(), extraErr.Code);

      var noRoots = Assert.Throws<RemoteDbException>(() => DatabaseRemote.SqliteFileWithin(insideFile, []));
      Assert.Equal(expected["noRootsErr"]!["code"]!.GetValue<string>(), noRoots.Code);

      var outside = Assert.Throws<RemoteDbException>(() => DatabaseRemote.SqliteFileWithin(outsideFile, [tempRoot]));
      Assert.Equal(expected["outsideErr"]!["code"]!.GetValue<string>(), outside.Code);

      Assert.Equal(expected["allowedMemory"]!.GetValue<string>(), DatabaseRemote.SqliteFileWithin(":memory:", []));
      Assert.Equal(expected["allowedInside"]!.GetValue<string>(), DatabaseRemote.SqliteFileWithin(insideFile, [tempRoot]));

      await using var db = await DatabaseRemote.ConnectRemoteAsync(
        new RemoteDbConnection(insideFile, "sqlite", Readonly: false),
        new ConnectRemoteOptions(SqliteRoots: [tempRoot]));
      await db.RunQueryAsync("CREATE TABLE orgs (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
      await db.RunQueryAsync("CREATE TABLE members (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id), email TEXT UNIQUE NOT NULL)");
      await db.RunQueryAsync("INSERT INTO orgs (id, name) VALUES (?, ?)", [1, "Acme"]);
      await db.RunQueryAsync("INSERT INTO members (id, org_id, email) VALUES (?, ?, ?)", [10, 1, "a@acme.test"]);
      await db.RunQueryAsync("INSERT INTO members (id, org_id, email) VALUES (?, ?, ?)", [11, 1, "b@acme.test"]);

      var schemas = await db.ListSchemasAsync();
      Assert.Single(schemas);
      Assert.Equal("main", schemas[0].Name);

      var tables = await db.ListTablesAsync();
      Assert.Equal(["members", "orgs"], tables.Select(t => t.Name).ToArray());

      var schema = await db.DescribeTableAsync("main", "members");
      Assert.Equal("members", schema.Name);
      Assert.Equal(3, schema.Columns.Count);
      Assert.True(schema.Columns[0].PrimaryKey);
      Assert.Single(schema.ForeignKeys);
      Assert.Equal("orgs", schema.ForeignKeys[0].ReferencedTable);
      Assert.NotEmpty(schema.Indexes);

      var capped = await db.RunQueryAsync("SELECT id, email FROM members ORDER BY id", options: new RunQueryOptions(MaxRows: 1));
      Assert.Single(capped.Rows);
      Assert.True(capped.Truncated);

      var missing = await Assert.ThrowsAsync<RemoteDbException>(() => db.DescribeTableAsync("main", "nope"));
      Assert.Equal("table-not-found", missing.Code);

      await db.DisconnectAsync();
      var disconnected = await Assert.ThrowsAsync<RemoteDbException>(() => db.ListSchemasAsync());
      Assert.Equal("not-connected", disconnected.Code);

      await using var ro = await DatabaseRemote.ConnectRemoteAsync(
        new RemoteDbConnection(insideFile, "sqlite", Readonly: true),
        new ConnectRemoteOptions(SqliteRoots: [tempRoot]));
      var roErr = await Assert.ThrowsAsync<RemoteDbException>(() => ro.RunQueryAsync("DELETE FROM members"));
      Assert.Equal("readonly-violation", roErr.Code);
    }
    finally
    {
      if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true);
      if (Directory.Exists(outsideDir)) Directory.Delete(outsideDir, recursive: true);
    }
  }
}
