using Molecule.Core;
using MySqlConnector;
using Npgsql;
using System.Data.Common;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ServerArchiveTests
{
  [Fact]
  public async Task PublishedServerRoundTrips()
  {
    foreach (var kind in new[] { "postgresql", "mysql" })
    {
      bool pg = kind == "postgresql";
      string name = "archive_" + Guid.NewGuid().ToString("N");
      var postgres = new NpgsqlConnectionStringBuilder(Environment.GetEnvironmentVariable("MOLECULE_TEST_POSTGRES") ?? throw new InvalidOperationException()) { Pooling = false };
      var mysql = new MySqlConnectionStringBuilder(Environment.GetEnvironmentVariable("MOLECULE_TEST_MYSQL") ?? throw new InvalidOperationException()) { Pooling = false };
      Assert.Contains(pg ? postgres.Host : mysql.Server, new[] { "localhost", "127.0.0.1" });
      var user = Uri.EscapeDataString((pg ? postgres.Username : mysql.UserID)!);
      var password = Uri.EscapeDataString((pg ? postgres.Password : mysql.Password) ?? "");
      var port = pg ? postgres.Port : (int)mysql.Port;
      if (Environment.GetEnvironmentVariable(pg ? "MOLECULE_TEST_PG_CONTAINER" : "MOLECULE_TEST_MYSQL_CONTAINER") != null) port = pg ? 5432 : 3306;
      string url = $"{kind}://{user}:{password}@127.0.0.1:{port}/{name}";
      DbConnection OpenConnection() => pg ? new NpgsqlConnection(postgres.ConnectionString) : new MySqlConnection(mysql.ConnectionString);
      await using var admin = OpenConnection(); await admin.OpenAsync();
      async Task<object?> Execute(DbConnection conn, string sql)
      {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        return await cmd.ExecuteScalarAsync();
      }
      var temp = Directory.CreateTempSubdirectory();
      string root = temp.FullName;
      await Execute(admin, "CREATE DATABASE " + name);
      try
      {
        postgres.Database = name; mysql.Database = name;
        async Task<object?> Query(string sql)
        {
          await using var connection = OpenConnection(); await connection.OpenAsync();
          return await Execute(connection, sql);
        }
        await Query("CREATE TABLE sample (id INTEGER PRIMARY KEY, label VARCHAR(50))");
        await Query("INSERT INTO sample VALUES (1,'hello'),(2,'world')");
        var web = JsonSerializerOptions.Web;
        var server = new ServerArchive(kind, _ => Task.FromResult(new[] { url }));
        var expected = JsonNode.Parse(await Published.Run("server-archive.mjs", JsonSerializer.Serialize(new { kind, root, url })))!;
        foreach (var test in expected["parsed"]!.AsArray())
        {
          string text = test!["text"]!.ToString();
          if (test["error"] != null)
          {
            Assert.Equal(test["error"]!.ToString(), Assert.Throws<ArgumentException>(() => server.ParseConnection(text)).Message);
          }
          else
          {
            var parsed = server.ParseConnection(text);
            Assert.Equal(test["result"]!["database"]!.ToString(), parsed.Database);
            Assert.True(JsonNode.DeepEquals(test["result"]!["env"], JsonSerializer.SerializeToNode(parsed.Env)));
            if (!pg) Assert.Equal(test["result"]!["args"]!.Deserialize<string[]>(), parsed.Args);
          }
        }
        var errors = expected["errors"]!.Deserialize<string[]>()!;
        var invalid = new ServerArchive(kind, _ => Task.FromResult(new[] { "" }));
        Assert.Equal(errors[0], (await Assert.ThrowsAsync<InvalidOperationException>(() => invalid.Capture("tenant"))).Message);
        for (int i = 1; i < 3; i++)
        {
          var bad = new DatabaseSnapshot([], [new(kind, "unknown", i == 1 ? null : "db")]);
          Assert.Equal(errors[i], (await Assert.ThrowsAsync<InvalidDataException>(() => server.Restore("tenant", bad))).Message);
        }
        var snapshot = await server.Capture("tenant");
        var reference = expected.Deserialize<DatabaseSnapshot>(web)!;
        Assert.Equal(reference.Records, snapshot.Records);
        Assert.Single(snapshot.Parts); Assert.NotEmpty(snapshot.Parts[0].Content);
        Assert.Equal(reference.Parts[0].Path, snapshot.Parts[0].Path);
        Assert.Equal(reference.Parts[0].Kind, snapshot.Parts[0].Kind);
        Assert.True(JsonNode.DeepEquals(reference.Parts[0].Meta, snapshot.Parts[0].Meta));
        foreach (bool native in new[] { true, false })
        {
          await Query("DROP TABLE sample");
          if (native) await server.Restore("tenant", reference);
          else await Published.Run("server-archive.mjs", JsonSerializer.Serialize(new { kind, url, root, restore = snapshot }, web));
          Assert.Equal("hello", await Query("SELECT label FROM sample WHERE id=1"));
          Assert.Equal("world", await Query("SELECT label FROM sample WHERE id=2"));
        }
      }
      finally
      {
        await Execute(admin, "DROP DATABASE " + name);
        temp.Delete(true);
      }
    }
  }
}
