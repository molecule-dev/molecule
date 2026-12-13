using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class UploadTests
{
  static JsonNode? Node(object? value) => JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);
  static void Match(JsonNode? expected, JsonNode? actual) => Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");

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

  [Fact]
  public async Task PublishedStorageMultipartAndDownload()
  {
    var directory = Path.Combine(Path.GetTempPath(), "uploads-" + Guid.NewGuid());
    try
    {
      var lifecycleBonds = new Bonds([]);
      var lifecycle = new ProcessLifecycle(lifecycleBonds);
      var lifecycleProvider = new LifecycleProvider(TimeProvider.System);
      lifecycle.SetProvider(lifecycleProvider);
      lifecycleProvider.MarkReady();

      var files = new FileUploads(directory, lifecycle);
      Assert.Equal("*\n", await File.ReadAllTextAsync(Path.Combine(directory, ".gitignore")));
      await files.Ping();

      await lifecycle.IsReady();
      var readiness = await lifecycle.IsReady();
      Assert.True(readiness.Ready);
      var storageCheck = Assert.Single(readiness.Checks, c => c.Name == "storage");
      Assert.True(storageCheck.Ok);
      Assert.False(storageCheck.Critical);

      byte[] bytes = [0, 5, 170, 255, 42];
      var csharpId = await files.UploadAsync(new MemoryStream(bytes), "image/png");
      var data = JsonNode.Parse(await Published.Run("uploads.mjs", JsonSerializer.Serialize(new { directory, csharpId })))!;
      Assert.Equal(Convert.ToBase64String(bytes), data["peerData"]!.ToString());
      Assert.False(File.Exists(Path.Combine(directory, csharpId)));
      var fileId = data["fileId"]!.ToString();
      using var destination = new MemoryStream();
      Assert.True(await files.GetFileAsync(fileId, destination));
      Assert.Equal(bytes, destination.ToArray());
      await files.DeleteFileAsync(fileId);
      foreach (var entry in data["ids"]!.AsArray())
      {
        var id = entry!["id"]!.ToString();
        Assert.Null(entry["read"]);
        Assert.False(await files.GetFileAsync(id, Stream.Null));
        if (entry["error"] != null)
        {
          Assert.Equal("ENOENT", entry["error"]!.ToString());
          await Assert.ThrowsAsync<FileNotFoundException>(() => files.DeleteFileAsync(id));
        }
        else await files.DeleteFileAsync(id);
        var streamEx = Assert.ThrowsAny<Exception>(() => files.GetFileStream(id));
        Assert.Equal(entry["streamError"]!.ToString(), streamEx.Message);
      }

      // AbortUpload throws UploadAbortedError and unlinks partial file
      var pending = files.StartUpload(new BlockingStream("partial"u8.ToArray()), new UploadInfo("upload", "abort.bin", "application/octet-stream"));
      await Task.Delay(25);
      await ((IUploads)files).AbortUpload(pending.File.Id);
      var abortEx = await Assert.ThrowsAsync<UploadAbortedError>(() => pending.UploadTask);
      Assert.Equal(data["abortError"]!["name"]!.ToString(), abortEx.Name);
      Assert.Equal(data["abortError"]!["message"]!.ToString(), abortEx.Message);
      Assert.False(data["abortError"]!["leftOnDisk"]!.GetValue<bool>());
      Assert.False(File.Exists(Path.Combine(directory, pending.File.Id)));
      Assert.False(File.Exists(Path.Combine(directory, pending.File.Id + ".part")));

      // Unwritable-dir actionable error naming FILE_UPLOAD_PATH
      var blocker = Path.Combine(directory, "blocker-file");
      await File.WriteAllTextAsync(blocker, "x");
      var badPath = Path.Combine(blocker, "sub");
      try
      {
        var dirEx = Assert.Throws<InvalidOperationException>(() => new FileUploads(badPath));
        Assert.Equal(data["unwritableError"]!.ToString(), dirEx.Message);
        Assert.Contains("FILE_UPLOAD_PATH", dirEx.Message);
      }
      finally { File.Delete(blocker); }

      if (!OperatingSystem.IsWindows())
      {
        var link = Guid.NewGuid().ToString();
        var linkedPath = Path.Combine(directory, link);
        File.CreateSymbolicLink(linkedPath, Path.Combine(directory, ".gitignore"));
        Assert.False(await files.GetFileAsync(link, Stream.Null));
        await files.DeleteFileAsync(link);
        Assert.NotNull(new FileInfo(linkedPath).LinkTarget);
        File.Delete(linkedPath);
      }
      using var cancelled = new CancellationTokenSource();
      cancelled.Cancel();
      await Assert.ThrowsAnyAsync<OperationCanceledException>(() => files.UploadAsync(new MemoryStream(bytes), "image/png", cancel: cancelled.Token));
      var bonds = new Bonds([]);
      var parsers = new HttpParsers(bonds);
      var api = new Uploads(bonds, parsers);
      var life = new JsonArray(api.HasProvider(), Assert.Throws<InvalidOperationException>(api.GetProvider).Message);
      api.SetProvider(files);
      life.Add(api.HasProvider()); life.Add(api.GetProvider() == files);
      Match(data["life"], life);
      parsers.SetUploadParserFactory(args => MultipartUploads.Create((UploadParserOptions)args[0]!));
      Assert.Equal(27, data["types"]!.AsArray().Count);
      foreach (var entry in data["types"]!.AsArray())
      {
        var type = entry!["type"]!.ToString();
        Assert.Equal(entry["base"]!.ToString(), Uploads.BaseUploadType(type));
        Assert.Equal(entry["inline"]!.GetValue<bool>(), Uploads.IsInlineUploadType(type));
        Assert.Equal(entry["blocked"]!.GetValue<bool>(), Uploads.IsBlockedUploadType(type));
        Assert.Equal(entry["refusal"]?.ToString(), Uploads.BlockedTypeRefusal(type)?.Message);
        Assert.Null(Uploads.BlockedTypeRefusal(type, true));
        Assert.Equal(entry["accepted"]!.GetValue<bool>(), MultipartUploads.AcceptsType(["image/*", "text/plain"], type));
        if (entry["error"] != null) Assert.Equal(entry["error"]!.ToString(), Assert.Throws<ArgumentException>(() => api.ReceiveUploads(new("upload", Types: [type]))).Message);
        else Assert.NotNull(api.ReceiveUploads(new("upload", Types: [type])));
      }
      foreach (var pair in data["sizes"]!.AsArray()) Assert.Equal(pair![1]!.ToString(), MultipartUploads.FormatByteLimit(pair[0]!.GetValue<long>()));
      Assert.Equal(324, data["deliveries"]!.AsArray().Count);
      foreach (var entry in data["deliveries"]!.AsArray())
      {
        var ctx = new DefaultHttpContext();
        using var output = new MemoryStream();
        ctx.Response.Body = output;
        await Uploads.SendUpload(ctx.Response, new MemoryStream(bytes), entry!["options"]!.Deserialize<SendUploadOptions>(JsonSerializerOptions.Web));
        Assert.Equal(entry["bytes"]!.ToString(), Convert.ToBase64String(output.ToArray()));
        Match(entry["headers"], Node(ctx.Response.Headers.ToDictionary(p => p.Key.ToLowerInvariant(), p => p.Value.ToString())));
      }
      Assert.Equal(18, data["forms"]!.AsArray().Count);
      foreach (var entry in data["forms"]!.AsArray())
      {
        var ctx = new DefaultHttpContext();
        using var output = new MemoryStream();
        ctx.Response.Body = output;
        ctx.Request.ContentType = entry!["contentType"]!.ToString();
        ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(entry["body"]!.ToString()));
        var handler = api.ReceiveUploads(entry["options"]!.Deserialize<ReceiveOptions>(JsonSerializerOptions.Web)!);
        var outcome = new JsonObject();
        await handler(ctx, c =>
        {
          c.Response.StatusCode = entry["status"]!.GetValue<int>();
          outcome["body"] = BodyParser.Body(c);
          outcome["files"] = Node(Uploads.GetUploads(c).Select(f => new { f.Fieldname, f.Filename, f.Mimetype, f.Encoding, f.Size, f.Uploaded }));
          return Task.CompletedTask;
        });
        outcome["status"] = ctx.Response.StatusCode;
        if (output.Length > 0) outcome["payload"] = JsonNode.Parse(output.ToArray());
        Match(entry["outcome"], outcome);
        if (ctx.Response.StatusCode < 400) await api.DiscardUploads(ctx);
        Assert.Empty(Uploads.GetUploads(ctx));
        Assert.Equal([".gitignore"], Directory.GetFiles(directory).Select(Path.GetFileName));
      }
    }
    finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
  }
}
