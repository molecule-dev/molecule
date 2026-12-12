using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;
using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public static class MultipartUploads
{
  const string Bad = "middleware.error.badRequest";
  public static bool AcceptsType(IEnumerable<string>? allowed, string mimeType)
  {
    var declared = Uploads.BaseUploadType(mimeType);
    if (allowed == null) return true;
    bool any = false;
    foreach (var entry in allowed)
    {
      any = true;
      var type = entry.Trim().ToLowerInvariant();
      if (type.EndsWith("/*", StringComparison.Ordinal) ? declared.StartsWith(type[..^1], StringComparison.Ordinal) : declared == type) return true;
    }
    return !any;
  }
  public static string FormatByteLimit(long bytes)
  {
    if (bytes < 1024) return bytes + " B";
    var mb = bytes >= 1048576;
    return Math.Round((decimal)bytes / (mb ? 1048576 : 1024), 1, MidpointRounding.AwayFromZero).ToString("0.#", CultureInfo.InvariantCulture) + (mb ? " MB" : " KB");
  }
  static async Task Refuse(HttpContext ctx, int status, string errorKey, string error)
  {
    ctx.Response.StatusCode = status;
    await ctx.Response.WriteAsJsonAsync(new { error, errorKey });
  }
  static BodyParserError Large() => new("The request is too large.", 413, "middleware.error.payloadTooLarge");
  static async Task<MultipartSection?> Read(MultipartReader reader, CancellationToken cancel)
  {
    try { return await reader.ReadNextSectionAsync(cancel); }
    catch (Exception e) when (e is IOException or InvalidDataException) { throw new BodyParserError("Bad request.", 400, Bad); }
  }
  static async Task<long> Copy(Stream source, Stream target, long max, bool file, CancellationToken cancel)
  {
    var buffer = new byte[16384];
    long total = 0;
    while (true)
    {
      int count;
      try { count = await source.ReadAsync(buffer, cancel); }
      catch (IOException) { throw new BodyParserError("Bad request.", 400, Bad); }
      if (count == 0) return total;
      total += count;
      if (total > max) throw file ? new BodyParserError($"The file is larger than {FormatByteLimit(max)}.", 413, "middleware.error.fileTooLarge") : Large();
      await target.WriteAsync(buffer.AsMemory(0, count), cancel);
    }
  }
  public static HttpMiddleware Create(UploadParserOptions registration) => async (ctx, next) =>
  {
    var options = registration.Options;
    var request = ctx.Request;
    var cancel = ctx.RequestAborted;
    if (!string.Equals(request.ContentType?.Split(';')[0].TrimEnd(), "multipart/form-data", StringComparison.OrdinalIgnoreCase))
    {
      await Refuse(ctx, 415, "middleware.error.notMultipart", $"Send the file as multipart/form-data in the \"{options.Field}\" field."); return;
    }
    if (request.Body.CanSeek && request.Body.Position > 0 && request.Body.Position == request.Body.Length) throw new InvalidOperationException("The upload body was already read before the upload parser ran: remove the other parser that reads multipart bodies on this route.");
    var storage = registration.Storage();
    if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var media) || HeaderUtilities.RemoveQuotes(media.Boundary).Value is not { Length: > 0 and <= 1024 } boundary)
    {
      await Refuse(ctx, 400, Bad, "Bad request."); return;
    }
    var reader = new MultipartReader(boundary, request.Body);
    var files = new List<UploadedFile>(); var fields = new JsonObject(); int count = 0;
    bool success = false;
    try
    {
      while (await Read(reader, cancel) is { } part)
      {
        if (!ContentDispositionHeaderValue.TryParse(part.ContentDisposition, out var disposition) || !disposition.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase)) continue;
        var field = HeaderUtilities.RemoveQuotes(disposition.Name).Value ?? "";
        var filename = HeaderUtilities.RemoveQuotes(disposition.FileNameStar.HasValue ? disposition.FileNameStar : disposition.FileName).Value;
        var mime = Uploads.BaseUploadType(part.ContentType ?? "text/plain");
        if (string.IsNullOrEmpty(filename) && mime != "application/octet-stream")
        {
          if (++count > options.MaxFields) throw Large();
          using var fieldBuffer = new MemoryStream();
          await Copy(part.Body, fieldBuffer, options.MaxFieldBytes, false, cancel);
          fields[field] = Encoding.UTF8.GetString(fieldBuffer.ToArray());
          continue;
        }
        if (field != options.Field) throw new BodyParserError($"Send the file in the \"{options.Field}\" field, not \"{field}\".", 400, "middleware.error.unexpectedFile");
        if (files.Count >= options.MaxFiles) throw new BodyParserError($"Too many files. The limit is {options.MaxFiles}.", 413, "middleware.error.tooManyFiles");
        if (!AcceptsType(options.Types, mime)) throw new BodyParserError($"This file type is not allowed. Allowed types: {string.Join(", ", options.Types!)}.", 415, "middleware.error.fileTypeNotAllowed");
        if (Uploads.BlockedTypeRefusal(mime, options.AllowActiveTypes) is { } refusal) throw refusal;
        await using var buffer = new FileBufferingReadStream(part.Body, 65536, null, Path.GetTempPath);
        long bytes = await Copy(buffer, Stream.Null, options.MaxFileBytes, true, cancel);
        buffer.Position = 0;
        var name = Path.GetFileName((filename ?? "").Replace('\\', '/'));
        var id = await storage.UploadAsync(buffer, new UploadInfo(field, name, mime), options.AllowActiveTypes, cancel);
        files.Add(new(id, field, name, part.Headers?.GetValueOrDefault("Content-Transfer-Encoding").FirstOrDefault() ?? "7bit", mime, bytes));
      }
      if (files.Count == 0 && options.Required) throw new BodyParserError($"Send a file in the \"{options.Field}\" field.", 400, "middleware.error.fileMissing");
      ctx.Items[BodyParser.BodyKey] = fields;
      HttpParsers.SetParsedUploads(ctx, options.Field, files);
      success = true;
    }
    catch (BodyParserError error) { await Refuse(ctx, error.StatusCode, error.ErrorKey!, error.Message); }
    catch (UploadRefusedException error) { await Refuse(ctx, error.Status, error.ErrorKey, error.Message); }
    finally { if (!success) await Uploads.Discard(ctx, storage, files); }
    if (!success) return;
    async Task Cleanup()
    {
      var listed = Uploads.GetUploads(ctx, options.Field).Where(file => files.Contains(file)).ToArray();
      await Uploads.Discard(ctx, storage, listed);
    }
    ctx.Response.OnCompleted(() => ctx.Response.StatusCode >= 400 ? Cleanup() : Task.CompletedTask);
    try { await next(ctx); } catch { await Cleanup(); throw; }
    if (ctx.Response.StatusCode >= 400) await Cleanup();
  };
}
