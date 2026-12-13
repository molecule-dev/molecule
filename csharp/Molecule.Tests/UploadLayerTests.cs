using Molecule.Core;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class UploadLayerTests
{
  private sealed class CaptureAnalytics : IAnalytics
  {
    public readonly List<string> Failures = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      if (name == "bond.failure")
      {
        lock (Failures) Failures.Add($"{properties["bond"]}:{properties["operation"]}");
      }
      return Task.CompletedTask;
    }
  }

  private sealed class ThrowingStream : Stream
  {
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new IOException("source-broken");
    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => throw new IOException("source-broken");
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => throw new IOException("source-broken");
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  private sealed class BlockingStream(byte[] initial) : Stream
  {
    private bool sent;
    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
      if (!sent)
      {
        sent = true;
        var n = Math.Min(initial.Length, buffer.Length);
        initial.AsMemory(0, n).CopyTo(buffer);
        return n;
      }
      await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
      return 0;
    }
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
      ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  private sealed class FailingUploadProvider : IUploads, IUploadAbortById
  {
    public Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default) =>
      Task.FromException<string>(new IOException("boom-upload"));
    public Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default) =>
      Task.FromException<bool>(new IOException("boom-get"));
    public Task DeleteFileAsync(string id, CancellationToken cancel = default) =>
      Task.FromException(new IOException("boom-delete"));
    public Task AbortUpload(string id) =>
      Task.FromException(new IOException("boom-abort"));
  }

  private sealed class FailingDeleteWrapper(IUploads inner) : IUploads
  {
    public string? LastUploadedId { get; private set; }
    public async Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default)
    {
      LastUploadedId = await inner.UploadAsync(stream, contentType, allowActiveTypes, cancel);
      return LastUploadedId;
    }
    public Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default) =>
      inner.GetFileAsync(id, destination, cancel);
    public Task DeleteFileAsync(string id, CancellationToken cancel = default) =>
      Task.FromException(new IOException("cleanup-delete-failed"));
  }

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
      Assert.True(JsonNode.DeepEquals(data["targets"], JsonSerializer.SerializeToNode(mirrors.Targets, options)));
      Assert.True(JsonNode.DeepEquals(data["locations"], JsonSerializer.SerializeToNode(await mirrors.Locate(ids[1]), options)));
      foreach (var row in data["samples"]!.AsArray())
      {
        string sample = row!["id"]!.ToString();
        Assert.True(JsonNode.DeepEquals(row["mirror"], JsonSerializer.SerializeToNode(MirrorUploads.ParseId(sample), options)));
        Assert.Equal(row["isMirror"]!.GetValue<bool>(), MirrorUploads.IsMirroredId(sample));
        Assert.Equal(row["isMirror"]!.GetValue<bool>(), MirrorUploads.IsMirrorId(sample));
        Assert.True(JsonNode.DeepEquals(row["encrypted"], JsonSerializer.SerializeToNode(EncryptedUploads.ParseId(sample), options)));
        Assert.Equal(row["isEncrypted"]!.GetValue<bool>(), EncryptedUploads.IsEncryptedId(sample));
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
      var unavailable = new EncryptedUploads(files, (Molecule.Core.Delegates.IEncryptionProvider?)null);
      var required = new MirrorUploads([new("first", files), new("second", unavailable)]);
      await Assert.ThrowsAsync<UploadLayerException>(() => required.UploadAsync(new MemoryStream(input), "text/plain"));
      Assert.Single(Directory.GetFiles(directory));
      var optional = new MirrorUploads([new("first", files), new("second", unavailable, false)]);
      var success = await optional.UploadAsync(new MemoryStream(input), "text/plain");
      Assert.Single(MirrorUploads.ParseId(success)!);
      await optional.DeleteFileAsync(success);
      Assert.Single(Directory.GetFiles(directory));

      // EncryptedUploads: lazy Bonds lookup, non-streaming error, empty context, tamper decrypt, encrypt stream error, AbortUpload, and bond-failure telemetry
      var encBonds = new Bonds([]);
      var encCapture = new CaptureAnalytics();
      encBonds.Bond("analytics", encCapture);
      var encAnalytics = new AnalyticsApi(encBonds);

      var lazyEnc = new EncryptedUploads(files, encBonds, analytics: encAnalytics);
      var unbondedEx = await Assert.ThrowsAsync<UploadLayerException>(() => lazyEnc.UploadAsync(new MemoryStream("hello"u8.ToArray()), "text/plain"));
      Assert.Equal(data["unbondedErr"]!.Deserialize<string[]>(), new[] { unbondedEx.Name, unbondedEx.Message });

      encAnalytics.ResetBondFailureThrottleForTests();
      var nonStreamingEnc = new EncryptedUploads(files, new WebCryptoAes(key), analytics: encAnalytics);
      var nonStreamEx = await Assert.ThrowsAsync<UploadLayerException>(() => nonStreamingEnc.UploadAsync(new MemoryStream("hello"u8.ToArray()), "text/plain"));
      Assert.Equal(data["noStreamErr"]!.Deserialize<string[]>(), new[] { nonStreamEx.Name, nonStreamEx.Message });

      encAnalytics.ResetBondFailureThrottleForTests();
      var emptyCtxEnc = new EncryptedUploads(files, new AesEncryption(key), context: _ => "", analytics: encAnalytics);
      var emptyCtxEx = await Assert.ThrowsAsync<UploadLayerException>(() => emptyCtxEnc.UploadAsync(new MemoryStream("hello"u8.ToArray()), "text/plain"));
      Assert.Equal(data["emptyCtxErr"]!.Deserialize<string[]>(), new[] { emptyCtxEx.Name, emptyCtxEx.Message });

      // Bond AesEncryption lazily and upload/tamper-decrypt/encrypt-error/abort
      encBonds.Bond("encryption", new AesEncryption(key));
      var lazyId = await lazyEnc.UploadAsync(new MemoryStream("lazy-secret"u8.ToArray()), new UploadInfo("lazy-ctx", "a.txt", "text/plain"));
      var lazyInner = EncryptedUploads.ParseId(lazyId)!.InnerId;
      var lazyDiskPath = Path.Combine(directory, lazyInner);
      var cipherBytes = await File.ReadAllBytesAsync(lazyDiskPath);
      cipherBytes[^1] ^= 0xff;
      await File.WriteAllBytesAsync(lazyDiskPath, cipherBytes);
      encAnalytics.ResetBondFailureThrottleForTests();
      var tamperThrew = false;
      try { await lazyEnc.GetFileAsync(lazyId, Stream.Null); }
      catch (Exception) { tamperThrew = true; }
      Assert.Equal(data["tamperThrew"]!.GetValue<bool>(), tamperThrew);
      await lazyEnc.DeleteFileAsync(lazyId);

      encAnalytics.ResetBondFailureThrottleForTests();
      await Assert.ThrowsAsync<IOException>(() => lazyEnc.UploadAsync(new ThrowingStream(), "application/octet-stream"));

      var pendingEnc = lazyEnc.StartUpload(new BlockingStream("partial"u8.ToArray()), new UploadInfo("ctx", "a.bin", "application/octet-stream"));
      await Task.Delay(25);
      await ((IUploads)lazyEnc).AbortUpload(pendingEnc.File.Id);
      var encAbortEx = await Assert.ThrowsAsync<UploadAbortedError>(() => pendingEnc.UploadTask);
      Assert.Equal(data["encAbortErr"]!.Deserialize<string[]>(), new[] { encAbortEx.Name, encAbortEx.Message });
      Assert.Single(Directory.GetFiles(directory));

      Assert.Equal(
        data["encTelemetry"]!.Deserialize<string[]>(),
        encCapture.Failures.Distinct().OrderBy(s => s, StringComparer.Ordinal).ToArray());

      // MirrorUploads: rollback & cleanup telemetry, get fallback, locate head failure, abort failure, unknown target error
      var mirBonds = new Bonds([]);
      var mirCapture = new CaptureAnalytics();
      mirBonds.Bond("analytics", mirCapture);
      var mirAnalytics = new AnalyticsApi(mirBonds);

      var failProvider = new FailingUploadProvider();
      var failDelete = new FailingDeleteWrapper(files);
      var rollbackMirror = new MirrorUploads([new("primary", failDelete, true), new("broken", failProvider, true)], analytics: mirAnalytics);
      var rollbackThrew = false;
      try { await rollbackMirror.UploadAsync(new MemoryStream("data"u8.ToArray()), "text/plain"); }
      catch (Exception) { rollbackThrew = true; }
      Assert.Equal(data["rollbackThrew"]!.GetValue<bool>(), rollbackThrew);
      if (failDelete.LastUploadedId != null) await files.DeleteFileAsync(failDelete.LastUploadedId);

      var mixedMirror = new MirrorUploads(
        [
          new("flaky", failProvider, Required: false, Head: _ => Task.FromException<bool>(new IOException("boom-head"))),
          new("solid", files, Required: true)
        ],
        analytics: mirAnalytics);
      var mixedId = await mixedMirror.UploadAsync(new MemoryStream("hello-mirror"u8.ToArray()), "text/plain");
      var locateErr = await mixedMirror.Locate("raw-id");
      Assert.True(JsonNode.DeepEquals(data["locateWithErr"], JsonSerializer.SerializeToNode(locateErr, options)));
      using (var ms = new MemoryStream())
      {
        Assert.True(await mixedMirror.GetFileAsync(mixedId, ms));
        Assert.Equal(data["mixedGet"]!.ToString(), System.Text.Encoding.UTF8.GetString(ms.ToArray()));
      }
      await Assert.ThrowsAsync<IOException>(() => mixedMirror.GetFileAsync("raw-id", Stream.Null));
      await ((IUploads)mixedMirror).AbortUpload(MirrorUploads.EncodeId([new("flaky", "1")]));
      await mixedMirror.DeleteFileAsync(mixedId);

      var unknownEx = await Assert.ThrowsAsync<InvalidOperationException>(() =>
        ((IUploads)mixedMirror).AbortUpload(MirrorUploads.EncodeId([new("ghost", "1")])));
      Assert.Equal(data["abortUnknownErr"]!.ToString(), unknownEx.Message);

      // In-flight MirrorUploads abort throws UploadAbortedError and leaves no partial file
      var pendingMir = mirrors.StartUpload(new BlockingStream("partial"u8.ToArray()), new UploadInfo("f", "a.bin", "application/octet-stream"));
      await Task.Delay(25);
      await ((IUploads)mirrors).AbortUpload(pendingMir.File.Id);
      await Assert.ThrowsAsync<UploadAbortedError>(() => pendingMir.UploadTask);
      Assert.Single(Directory.GetFiles(directory));

      Assert.Equal(
        data["mirrorTelemetry"]!.Deserialize<string[]>(),
        mirCapture.Failures.Distinct().OrderBy(s => s, StringComparer.Ordinal).ToArray());
    }
    finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
  }
}
