using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using Molecule.Core.Delegates;
using Molecule.Api;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class AuditTests
{
  sealed class Clock : TimeProvider
  {
    public DateTimeOffset Stamp;
    public override DateTimeOffset GetUtcNow() => Stamp;
  }
  [Fact]
  public async Task PublishedStorageAndExports() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var services = new ServiceCollection().AddMolecule().AddSqlStore(provider == "sqlite" ? SqlDialect.Sqlite : SqlDialect.PostgreSql, connection).BuildServiceProvider();
    var database = services.GetRequiredService<DatabaseApi>();
    await database.Query("CREATE TABLE events(id TEXT PRIMARY KEY, actor TEXT, action TEXT, resource TEXT, resource_id TEXT, details TEXT, ip TEXT, user_agent TEXT, timestamp TEXT)");
    var clock = new Clock();
    var directory = Directory.CreateTempSubdirectory().FullName;
    try
    {
      var db = new DatabaseAudit(database, "events", clock);
      var file = new FileAudit(directory, 1, "history", clock);
      List<JsonElement> entries = [];
      for (int i = 0; i < 24; i++)
      {
        clock.Stamp = new DateTimeOffset(2024, 1, 1 + i % 3, 0, 0, 0, TimeSpan.Zero);
        JsonObject entry = new() { ["actor"] = i % 2 == 0 ? "owner" : "guest", ["action"] = i % 3 == 0 ? "edit" : "view", ["resource"] = i % 4 == 0 ? "user" : "group" };
        if (i % 3 == 1) { entry["resourceId"] = "z"; entry["details"] = new JsonObject { ["key"] = "café,\r\n\"<&", ["n"] = i }; entry["ip"] = "::1"; entry["userAgent"] = "foo,\"bar\""; }
        var e = JsonSerializer.SerializeToElement(entry);
        entries.Add(e); await db.Log(e); await file.Log(e);
      }
      Assert.Equal(24, Directory.GetFiles(directory).Length);
      foreach (var path in Directory.GetFiles(directory))
      {
        if (!OperatingSystem.IsWindows()) Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));
        var record = JsonNode.Parse(await File.ReadAllTextAsync(path))!;
        Assert.True(Guid.TryParse(record["id"]!.ToString(), out _));
      }
      await File.WriteAllTextAsync(Path.Combine(directory, "history-invalid.ndjson"), "broken\n{}\nnull\n{\"id\":12}\n");
      var rows = (await database.Query("SELECT * FROM events")).Rows;
      var output = JsonNode.Parse(await Published.Run("audit.mjs", JsonSerializer.Serialize(new { directory, entries, rows })))!;
      Assert.Equal(24, output["rotated"]!.GetValue<int>());
      var inserted = output["inserted"]!.AsArray();
      Assert.Equal(entries.Count, inserted.Count);
      foreach (var item in inserted)
      {
        var r = item!.AsObject();
        Assert.True(Guid.TryParse(r["id"]!.ToString(), out _));
        Assert.True(DateTimeOffset.TryParse(r["timestamp"]!.ToString(), out _));
        r.Remove("id"); r.Remove("timestamp");
      }
      foreach (var row in rows) { row!.AsObject().Remove("id"); row.AsObject().Remove("timestamp"); }
      Assert.True(JsonNode.DeepEquals(rows, inserted));
      var cases = output["cases"]!.AsArray();
      Assert.Equal(80, cases.Count);
      // The reference wrote a second batch. Keep it for the interoperability check.
      var all = await file.Query(JsonSerializer.SerializeToElement(new { perPage = 100 }));
      Assert.True(JsonNode.DeepEquals(output["appended"], JsonNode.Parse(all.GetRawText())));
      Assert.Equal(48, all.GetProperty("total").GetInt32());
      foreach (var path in Directory.GetFiles(directory, "history-????-??-??*.ndjson"))
        if (!Path.GetFileName(path).StartsWith("history-2024-", StringComparison.Ordinal)) File.Delete(path);
      foreach (var test in cases)
      {
        var c = test!;
        IAuditProvider p = c["kind"]!.ToString() == "file" ? file : db;
        var query = c["query"]!.Deserialize<JsonElement>();
        var actual = await p.Query(query);
        Assert.True(JsonNode.DeepEquals(c["result"], JsonNode.Parse(actual.GetRawText())), c["kind"] + " " + query);
        foreach (var format in new[] { "csv", "json" }) Assert.Equal(c[format]!.ToString(), Encoding.UTF8.GetString(await p.Export(query, JsonSerializer.SerializeToElement(format))));
      }
      Assert.Equal(5, output["errors"]!.AsArray().Count);
      foreach (var item in output["errors"]!.AsArray())
      {
        var args = item!["args"]!;
        Assert.Equal(item["error"]!.ToString(), Assert.Throws<ArgumentException>(() => new FileAudit(directory, args["maxFileSize"]?.GetValue<int>() ?? 1, args["filePrefix"]?.ToString() ?? "history")).Message);
      }
      if (!OperatingSystem.IsWindows())
      {
        var target = Path.Combine(directory, "unrelated");
        await File.WriteAllTextAsync(target, "private");
        File.CreateSymbolicLink(Path.Combine(directory, "test-2024-01-03.ndjson"), target);
        var restricted = new FileAudit(directory, 1, "test", clock);
        await Assert.ThrowsAsync<IOException>(() => restricted.Log(entries[0]));
        Assert.Equal("private", await File.ReadAllTextAsync(target));
      }
    }
    finally { Directory.Delete(directory, true); }
  }
}
