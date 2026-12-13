using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class BodyParserTests
{
  private static readonly Lazy<Task<JsonNode>> Reference = new(async () => JsonNode.Parse(await Published.Run("body.mjs"))!);

  private sealed class TrackingAnalytics : IAnalytics
  {
    public List<JsonObject> Events { get; } = [];
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
    public Task Track(AnalyticsEvent item)
    {
      Events.Add(new JsonObject
      {
        ["name"] = item.Name,
        ["bond"] = item.Properties?.GetValueOrDefault("bond")?.ToString(),
        ["operation"] = item.Properties?.GetValueOrDefault("operation")?.ToString(),
        ["errorName"] = item.Properties?.GetValueOrDefault("errorName")?.ToString()
      });
      return Task.CompletedTask;
    }
  }

  private sealed class DisconnectingStream(byte[] firstChunk, CancellationTokenSource cancelSource) : Stream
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
        firstChunk.CopyTo(buffer);
        return firstChunk.Length;
      }
      cancelSource.Cancel();
      await Task.Yield();
      cancellationToken.ThrowIfCancellationRequested();
      return 0;
    }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
  }

  private sealed class FakeAbortableUploads(
    Func<Stream, UploadInfo, PendingUpload> onStart,
    Func<UploadedFile, Task>? onAbort = null,
    Func<string, Task>? onDelete = null) : IAbortableUploads
  {
    public PendingUpload StartUpload(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default) =>
      onStart(stream, info);
    public Task AbortUploadAsync(UploadedFile file, CancellationToken cancel = default) =>
      onAbort != null ? onAbort(file) : Task.CompletedTask;
    public Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default) =>
      throw new NotSupportedException();
    public Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default) =>
      Task.FromResult(false);
    public Task DeleteFileAsync(string id, CancellationToken cancel = default) =>
      onDelete != null ? onDelete(id) : Task.CompletedTask;
  }

  private static byte[] Compress(byte[] input, string encoding)
  {
    using var ms = new MemoryStream();
    if (encoding == "gzip")
    {
      using var s = new GZipStream(ms, CompressionLevel.Fastest, leaveOpen: true);
      s.Write(input);
    }
    else if (encoding == "deflate")
    {
      using var s = new ZLibStream(ms, CompressionLevel.Fastest, leaveOpen: true);
      s.Write(input);
    }
    else if (encoding == "br")
    {
      using var s = new BrotliStream(ms, CompressionLevel.Fastest, leaveOpen: true);
      s.Write(input);
    }
    return ms.ToArray();
  }

  private static async Task<JsonObject> RunExpress(HttpMiddleware mw, string contentType, byte[] bytes, string? contentEncoding = null)
  {
    var ctx = new DefaultHttpContext();
    ctx.Request.ContentType = contentType;
    ctx.Request.ContentLength = bytes.Length;
    if (contentEncoding != null) ctx.Request.Headers.ContentEncoding = contentEncoding;
    await using var input = new MemoryStream(bytes);
    await using var output = new MemoryStream();
    ctx.Request.Body = input;
    ctx.Response.Body = output;
    var observed = new JsonObject();
    try
    {
      await mw(ctx, _ => { observed["next"] = true; return Task.CompletedTask; });
      if (output.Length > 0)
      {
        observed["status"] = ctx.Response.StatusCode;
        observed["payload"] = JsonNode.Parse(output.ToArray());
      }
      else
      {
        if (ctx.Items.ContainsKey(BodyParser.BodyKey)) observed["body"] = BodyParser.Body(ctx);
        if (BodyParser.RawBody(ctx) is { } raw) observed["rawBody"] = raw;
      }
    }
    catch (BodyParserError error)
    {
      observed["status"] = error.StatusCode;
      observed["errorKey"] = error.ErrorKey;
      observed["type"] = error.Type;
      observed["message"] = error.Message;
    }
    return observed;
  }

  [Fact]
  public async Task PublishedBodies()
  {
    var data = await Reference.Value;
    var cases = data["rows"]!.AsArray();
    Assert.Equal(1008, cases.Count);
    foreach (var row in cases)
    {
      var parser = new BodyParser(row!["kind"]!.ToString() == "hono" ? MiddlewareFlavor.Hono : MiddlewareFlavor.Express);
      var handler = row["options"] is JsonObject opts ? parser.Create(opts) : parser.Default();
      var ctx = new DefaultHttpContext();
      var bytes = Encoding.UTF8.GetBytes(row["body"]!.ToString());
      ctx.Request.ContentType = row["type"]!.ToString();
      ctx.Request.ContentLength = bytes.Length;
      await using var input = new MemoryStream(bytes);
      await using var output = new MemoryStream();
      ctx.Request.Body = input; ctx.Response.Body = output;
      var observed = new JsonObject();
      try
      {
        await handler(ctx, _ => { observed["next"] = true; return Task.CompletedTask; });
        if (output.Length > 0) { observed["status"] = ctx.Response.StatusCode; observed["payload"] = JsonNode.Parse(output.ToArray()); }
      }
      catch (BodyParserError error)
      {
        if (error.ErrorKey == null) observed["error"] = error.Message;
        else { observed["status"] = error.StatusCode; observed["errorKey"] = error.ErrorKey; }
      }
      if (ctx.Items.ContainsKey(BodyParser.BodyKey)) observed["body"] = BodyParser.Body(ctx);
      if (BodyParser.RawBody(ctx) is { } raw) observed["rawBody"] = raw;
      Assert.True(JsonNode.DeepEquals(row["expected"], observed), $"expected {row}, got {observed}");
    }

    // Express extended contracts
    var extras = data["expressExtras"]!.AsObject();
    foreach (var entry in extras["typePredicates"]!.AsArray())
    {
      var ct = entry!["contentType"]?.ToString();
      Assert.Equal(entry["isUrlEncoded"]!.GetValue<bool>(), BodyParser.IsUrlEncoded(ct));
      Assert.Equal(entry["isMultipartBody"]!.GetValue<bool>(), BodyParser.IsMultipartBody(ct));
    }

    var express = new BodyParser(MiddlewareFlavor.Express);
    var jsonBytes = "{\"ok\":1}"u8.ToArray();
    Assert.True(JsonNode.DeepEquals(extras["gzipDefault"], await RunExpress(express.Default(), "application/json", Compress(jsonBytes, "gzip"), "gzip")));
    Assert.True(JsonNode.DeepEquals(extras["deflateDefault"], await RunExpress(express.Default(), "application/json", Compress(jsonBytes, "deflate"), "deflate")));
    Assert.True(JsonNode.DeepEquals(extras["brDefault"], await RunExpress(express.Default(), "application/json", Compress(jsonBytes, "br"), "br")));
    Assert.True(JsonNode.DeepEquals(extras["bogusEncoding"], await RunExpress(express.Default(), "application/json", jsonBytes, "bogus")));
    Assert.True(JsonNode.DeepEquals(extras["gzipInflateFalse"], await RunExpress(express.Create(new JsonParserOptions(Inflate: false)), "application/json", Compress(jsonBytes, "gzip"), "gzip")));
    Assert.True(JsonNode.DeepEquals(extras["charsetLatin1"], await RunExpress(express.Default(), "application/json; charset=latin1", jsonBytes)));
    Assert.True(JsonNode.DeepEquals(extras["charsetIso"], await RunExpress(express.Default(), "application/json; charset=iso-8859-1", jsonBytes)));

    JsonObject? seen = null;
    var verifyOkMw = express.Create(new JsonParserOptions(Verify: (_, buf, enc) => seen = new JsonObject { ["len"] = buf.Length, ["enc"] = enc }));
    var verifyOkOutcome = await RunExpress(verifyOkMw, "application/json", jsonBytes);
    Assert.True(JsonNode.DeepEquals(extras["verifyOk"], new JsonObject { ["outcome"] = verifyOkOutcome, ["seen"] = seen }));

    var verifyFailMw = express.Create(new JsonParserOptions(Verify: (_, _, _) => throw new InvalidOperationException("bad sig")));
    Assert.True(JsonNode.DeepEquals(extras["verifyFail"], await RunExpress(verifyFailMw, "application/json", jsonBytes)));

    Assert.True(JsonNode.DeepEquals(extras["formName100"], await RunExpress(express.Default(), "application/x-www-form-urlencoded", Encoding.UTF8.GetBytes(new string('k', 100) + "=1"))));
    Assert.True(JsonNode.DeepEquals(extras["formName101"], await RunExpress(express.Default(), "application/x-www-form-urlencoded", Encoding.UTF8.GetBytes(new string('k', 101) + "=1"))));
    Assert.True(JsonNode.DeepEquals(extras["formFieldOver1MiB"], await RunExpress(express.Default(), "application/x-www-form-urlencoded", Encoding.UTF8.GetBytes("a=" + new string('x', 1024 * 1024 + 1)))));
    Assert.True(JsonNode.DeepEquals(extras["formTotalOver2MiB"], await RunExpress(express.Default(), "application/x-www-form-urlencoded", Encoding.UTF8.GetBytes("a=" + new string('x', 1024 * 1024) + "&b=" + new string('y', 1024 * 1024) + "&c=1"))));

    // Silent client disconnect on URL-encoded form body
    {
      using var cts = new CancellationTokenSource();
      var ctx = new DefaultHttpContext { RequestAborted = cts.Token };
      ctx.Request.ContentType = "application/x-www-form-urlencoded";
      ctx.Request.Body = new DisconnectingStream("a=1&"u8.ToArray(), cts);
      await using var output = new MemoryStream();
      ctx.Response.Body = output;
      bool nextCalled = false;
      await express.Default()(ctx, _ => { nextCalled = true; return Task.CompletedTask; });
      Assert.False(nextCalled);
      Assert.Equal(0, output.Length);
    }
  }

  private static string BuildMultipart(params (string Name, string? Filename, string Data)[] parts)
  {
    const string boundary = "molbound";
    var sb = new StringBuilder();
    foreach (var (name, filename, data) in parts)
    {
      sb.Append($"--{boundary}\r\n");
      if (filename != null)
        sb.Append($"Content-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\nContent-Type: text/plain\r\n\r\n");
      else
        sb.Append($"Content-Disposition: form-data; name=\"{name}\"\r\n\r\n");
      sb.Append(data).Append("\r\n");
    }
    sb.Append($"--{boundary}--\r\n");
    return sb.ToString();
  }

  [Fact]
  public async Task PublishedMultipartErrorsAndTelemetry()
  {
    var data = await Reference.Value;
    var cases = data["multipartCases"]!.AsObject();
    var sink = new TrackingAnalytics();
    var bonds = new Bonds([]);
    bonds.Bond("analytics", sink);
    var analytics = new AnalyticsApi(bonds);
    const string contentType = "multipart/form-data; boundary=molbound";

    JsonArray TakeTelemetry()
    {
      analytics.ResetBondFailureThrottleForTests();
      var arr = new JsonArray(sink.Events.Select(e => e.DeepClone()).ToArray());
      sink.Events.Clear();
      return arr;
    }

    // 1. storage() throws -> storage telemetry
    {
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file"), () => throw new InvalidOperationException("storage down")), analytics);
      var ctx = new DefaultHttpContext();
      ctx.Request.ContentType = contentType;
      ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(BuildMultipart(("file", "a.txt", "hi"))));
      var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => mw(ctx, _ => Task.CompletedTask));
      Assert.Equal(cases["storageError"]!["outcome"]!["nextError"]!.ToString(), ex.Message);
      Assert.True(JsonNode.DeepEquals(cases["storageError"]!["telemetry"], TakeTelemetry()));
    }

    // 2. upload fails on 2nd file -> upload telemetry + deletes 1st stored file
    {
      List<string> deleted = [];
      int n = 0;
      var storage = new FakeAbortableUploads(
        (_, info) =>
        {
          var id = "f-" + ++n;
          var file = new UploadedFile(id, info.Fieldname, info.Filename, "7bit", info.MimeType, 0);
          return n == 2
            ? new PendingUpload(file, Task.FromException(new InvalidOperationException("disk full")))
            : new PendingUpload(file, Task.CompletedTask);
        },
        onDelete: id => { deleted.Add(id); return Task.CompletedTask; });
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file", MaxFiles: 2), () => storage), analytics);
      var ctx = new DefaultHttpContext();
      ctx.Request.ContentType = contentType;
      ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(BuildMultipart(("file", "a.txt", "one"), ("file", "b.txt", "two"))));
      var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => mw(ctx, _ => Task.CompletedTask));
      Assert.Equal(cases["uploadError"]!["outcome"]!["nextError"]!.ToString(), ex.Message);
      Assert.Equal(cases["uploadError"]!["deleted"]!.AsArray().Select(x => x!.ToString()).ToArray(), deleted);
      Assert.True(JsonNode.DeepEquals(cases["uploadError"]!["telemetry"], TakeTelemetry()));
    }

    // 3. abort fails + delete fails on cleanup -> abort & cleanup telemetry, 413 refusal survives
    {
      int aborted = 0, deleted = 0;
      var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var storage = new FakeAbortableUploads(
        (_, info) => new PendingUpload(new UploadedFile("f-live", info.Fieldname, info.Filename, "7bit", info.MimeType, 0), tcs.Task),
        onAbort: _ =>
        {
          aborted++;
          tcs.TrySetResult();
          throw new InvalidOperationException("abort failed");
        },
        onDelete: _ =>
        {
          deleted++;
          throw new InvalidOperationException("delete failed");
        });
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file", MaxFiles: 1), () => storage), analytics);
      var ctx = new DefaultHttpContext();
      ctx.Request.ContentType = contentType;
      ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(BuildMultipart(("file", "a.txt", "one"), ("file", "b.txt", "two"))));
      await using var output = new MemoryStream();
      ctx.Response.Body = output;
      await mw(ctx, _ => Task.CompletedTask);
      var obs = new JsonObject { ["status"] = ctx.Response.StatusCode, ["payload"] = JsonNode.Parse(output.ToArray()) };
      Assert.True(JsonNode.DeepEquals(cases["abortAndCleanupError"]!["outcome"], obs));
      Assert.Equal(cases["abortAndCleanupError"]!["aborted"]!.GetValue<int>(), aborted);
      Assert.Equal(cases["abortAndCleanupError"]!["deleted"]!.GetValue<int>(), deleted);
      Assert.True(JsonNode.DeepEquals(cases["abortAndCleanupError"]!["telemetry"], TakeTelemetry()));
    }

    // 4. unsettled abort timeout -> cleanup telemetry + still deletes
    {
      int deleted = 0;
      var neverSettles = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var storage = new FakeAbortableUploads(
        (_, info) => new PendingUpload(new UploadedFile("f-stuck", info.Fieldname, info.Filename, "7bit", info.MimeType, 0), neverSettles.Task),
        onDelete: _ => { deleted++; return Task.CompletedTask; });
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file", MaxFiles: 1), () => storage), analytics, abortSettleMs: 25);
      var ctx = new DefaultHttpContext();
      ctx.Request.ContentType = contentType;
      ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(BuildMultipart(("file", "a.txt", "one"), ("file", "b.txt", "two"))));
      await using var output = new MemoryStream();
      ctx.Response.Body = output;
      await mw(ctx, _ => Task.CompletedTask);
      Assert.Equal(413, ctx.Response.StatusCode);
      Assert.Equal(1, deleted);
      var tel = TakeTelemetry();
      Assert.Single(tel);
      Assert.Equal("cleanup", tel[0]!["operation"]!.ToString());
    }

    // 5. partsLimit (maxFiles + 1 + maxFields) -> 413 payloadTooLarge
    {
      var storage = new FakeAbortableUploads((_, info) => new PendingUpload(new UploadedFile("f1", info.Fieldname, info.Filename, "7bit", info.MimeType, 0), Task.CompletedTask));
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file", MaxFiles: 1, Required: false, MaxFields: 1), () => storage), analytics);
      var ctx = new DefaultHttpContext();
      ctx.Request.ContentType = contentType;
      ctx.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(BuildMultipart(("a", null, "1"), ("file", "f.txt", "ok"), ("b", null, "2"), ("c", null, "3"))));
      await using var output = new MemoryStream();
      ctx.Response.Body = output;
      await mw(ctx, _ => Task.CompletedTask);
      var obs = new JsonObject { ["status"] = ctx.Response.StatusCode, ["payload"] = JsonNode.Parse(output.ToArray()) };
      Assert.True(JsonNode.DeepEquals(cases["partsLimit"]!["outcome"], obs));
      Assert.Empty(TakeTelemetry());
    }

    // 6. pre-read body -> InvalidOperationException
    {
      var storage = new FakeAbortableUploads((_, _) => throw new InvalidOperationException("unused"));
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file"), () => storage), analytics);
      var ctx = new DefaultHttpContext();
      ctx.Request.ContentType = contentType;
      var body = new MemoryStream(Encoding.UTF8.GetBytes(BuildMultipart(("file", "a.txt", "hi"))));
      body.Position = body.Length;
      ctx.Request.Body = body;
      var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => mw(ctx, _ => Task.CompletedTask));
      Assert.Equal(cases["preRead"]!["outcome"]!["nextError"]!.ToString(), ex.Message);
      Assert.Empty(TakeTelemetry());
    }

    // 7. Client disconnect mid-upload -> silent + cleans up already-uploaded file
    {
      List<string> deleted = [];
      var storage = new FakeAbortableUploads(
        (_, info) => new PendingUpload(new UploadedFile("f-disc", info.Fieldname, info.Filename, "7bit", info.MimeType, 0), Task.CompletedTask),
        onDelete: id => { deleted.Add(id); return Task.CompletedTask; });
      var mw = MultipartUploads.Create(new UploadParserOptions(new ReceiveOptions("file", MaxFiles: 2), () => storage), analytics);
      var full = BuildMultipart(("file", "a.txt", "one"), ("file", "b.txt", new string('x', 200)));
      var firstPartEnd = full.IndexOf("name=\"file\"; filename=\"b.txt\"", StringComparison.Ordinal);
      using var cts = new CancellationTokenSource();
      var ctx = new DefaultHttpContext { RequestAborted = cts.Token };
      ctx.Request.ContentType = contentType;
      ctx.Request.Body = new DisconnectingStream(Encoding.UTF8.GetBytes(full[..firstPartEnd]), cts);
      await using var output = new MemoryStream();
      ctx.Response.Body = output;
      bool nextCalled = false;
      await mw(ctx, _ => { nextCalled = true; return Task.CompletedTask; });
      Assert.False(nextCalled);
      Assert.Equal(0, output.Length);
      Assert.Equal(["f-disc"], deleted);
      Assert.Empty(TakeTelemetry());
    }
  }
}
