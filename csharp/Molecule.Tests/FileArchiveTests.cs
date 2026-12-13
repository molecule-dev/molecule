using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class FileArchiveTests
{
  [Fact]
  public async Task PublishedArchiveRoundTrips()
  {
    foreach (var kind in new[] { "duckdb", "sqlite" })
    {
      var temp = Directory.CreateTempSubdirectory(); try
      {
        string root = temp.FullName;
        string[] paths = [Path.Combine(root, "example é (a)!.db"), Path.Combine(root, "b.db")];
        Task<string> Fixture(string path, bool create) => Published.Run("db-fixture.mjs", JsonSerializer.Serialize(new { kind, path, create }));
        foreach (string path in paths) await Fixture(path, true);
        string wal = paths[0] + ".wal";
        byte[] sidecar = [0, 255, 1, 7];
        if (kind == "duckdb") await File.WriteAllBytesAsync(wal, sidecar);
        var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var provider = new FileDatabaseArchive(kind, _ => Task.FromResult(paths));
        var expected = JsonNode.Parse(await Published.Run("file-archive.mjs", JsonSerializer.Serialize(new { kind, root, paths })))!;
        var snapshot = await provider.Capture("tenant");
        var errors = expected["errors"]!.Deserialize<string[]>()!;
        expected.AsObject().Remove("errors");
        var actual = JsonSerializer.SerializeToNode(snapshot, web);
        Assert.True(JsonNode.DeepEquals(expected, actual));
        Assert.Equal(kind == "duckdb" ? 3 : 2, snapshot.Records.Length);
        var missing = new FileDatabaseArchive(kind, _ => Task.FromResult(new[] { Path.Combine(root, "absent") }));
        var invalid = new FileDatabaseArchive(kind, _ => Task.FromResult(new[] { "" }));
        Assert.Equal(errors[0], (await Assert.ThrowsAsync<FileNotFoundException>(() => missing.Capture("tenant"))).Message);
        Assert.Equal(errors[1], (await Assert.ThrowsAsync<InvalidOperationException>(() => invalid.Capture("tenant"))).Message);
        for (int i = 2; i < 4; i++)
        {
          var bad = new DatabaseSnapshot([], [new(kind, "unknown", i == 2 ? null : "db")]);
          Assert.Equal(errors[i], (await Assert.ThrowsAsync<InvalidDataException>(() => provider.Restore("tenant", bad))).Message);
        }
        foreach (bool native in new[] { true, false })
        {
          foreach (var path in paths) File.Delete(path);
          if (kind == "duckdb") File.Delete(wal);
          if (native) await provider.Restore("tenant", expected.Deserialize<DatabaseSnapshot>(web)!);
          else await Published.Run("file-archive.mjs", JsonSerializer.Serialize(new { kind, paths, root, restore = snapshot }, web));
          if (kind == "duckdb") { Assert.Equal(sidecar, await File.ReadAllBytesAsync(wal)); File.Delete(wal); }
          foreach (string path in paths) Assert.Equal(new[] { "α", "β" }, JsonSerializer.Deserialize<string[]>(await Fixture(path, false)));
        }
      }
      finally { temp.Delete(true); }
    }
  }
}
