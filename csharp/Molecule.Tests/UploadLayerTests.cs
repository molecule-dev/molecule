using Molecule.Core;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class UploadLayerTests
{
  [Fact]
  public async Task PublishedMirroredEncryptedFiles()
  {
    var directory = Path.Combine(Path.GetTempPath(), "mir-" + Guid.NewGuid());
    try
    {
      var files = new FileUploads(directory);
      var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
      var input = RandomNumberGenerator.GetBytes(16601);
      const string context = "team/東京";
      var mirrors = new MirrorUploads([new("local", files), new("backup", files)]);
      var storage = new EncryptedUploads(mirrors, new AesEncryption(key), chunkBytes: 4096);
      var csharpId = await storage.UploadAsync(new MemoryStream(input), new UploadInfo(context, "f", "application/octet-stream"));
      string[] ids = [csharpId, EncryptedUploads.ParseId(csharpId)!.InnerId, "old", "mir1.", "mir1.xx", "mir1.bm90LWpzb24", "enc1.", "enc1..id", "enc1.a.id", "enc1.a$.id", "enc1.YWJj.", "enc1.YWJj.x"];
      var data = JsonNode.Parse(await Published.Run("layers.mjs", JsonSerializer.Serialize(new { directory, key, input, context, csharpId, ids })))!;
      Assert.Equal(input, data["plain"]!.Deserialize<byte[]>());
      var options = JsonSerializerOptions.Web;
      Assert.True(JsonNode.DeepEquals(data["locations"], JsonSerializer.SerializeToNode(await mirrors.Locate(ids[1]), options)));
      foreach (var row in data["samples"]!.AsArray())
      {
        string sample = row!["id"]!.ToString();
        Assert.True(JsonNode.DeepEquals(row["mirror"], JsonSerializer.SerializeToNode(MirrorUploads.ParseId(sample), options)));
        Assert.True(JsonNode.DeepEquals(row["encrypted"], JsonSerializer.SerializeToNode(EncryptedUploads.ParseId(sample), options)));
      }
      MirrorTarget[][] invalid = [[], [new("local", files), new("local", files)], [new("bad.", files)]];
      Assert.Equal(data["errors"]!.Deserialize<string[]>(), invalid.Select(list => Assert.Throws<ArgumentException>(() => new MirrorUploads(list)).Message));
      var id = data["id"]!.ToString();
      var error = await Assert.ThrowsAsync<UploadLayerException>(() => storage.GetFileAsync(id, Stream.Null, "wrong"));
      Assert.Equal(data["mismatch"]!.Deserialize<string[]>(), new[] { error.Name, error.Message });
      var parsed = EncryptedUploads.ParseId(id)!;
      Assert.Equal(context, parsed.Context);
      var copies = MirrorUploads.ParseId(parsed.InnerId)!;
      Assert.Equal(2, copies.Length);
      Assert.Equal(parsed.InnerId, MirrorUploads.EncodeId(copies));
      foreach (var copy in copies)
      {
        var bytes = await File.ReadAllBytesAsync(Path.Combine(directory, copy.Id));
        Assert.True(bytes.AsSpan().StartsWith("MOLAEAD2"u8));
      }
      var path = Path.Combine(directory, copies[0].Id);
      File.Move(path, path + ".offline");
      using var output = new MemoryStream();
      Assert.True(await storage.GetFileAsync(id, output, context));
      Assert.Equal(input, output.ToArray());
      File.Move(path + ".offline", path);
      await storage.DeleteFileAsync(id);
      Assert.Single(Directory.GetFiles(directory));
      var unavailable = new EncryptedUploads(files, null);
      var required = new MirrorUploads([new("first", files), new("second", unavailable)]);
      await Assert.ThrowsAsync<UploadLayerException>(() => required.UploadAsync(new MemoryStream(input), "text/plain"));
      Assert.Single(Directory.GetFiles(directory));
      var optional = new MirrorUploads([new("first", files), new("second", unavailable, false)]);
      var success = await optional.UploadAsync(new MemoryStream(input), "text/plain");
      Assert.Single(MirrorUploads.ParseId(success)!);
      await optional.DeleteFileAsync(success);
      Assert.Single(Directory.GetFiles(directory));
    }
    finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
  }
}
