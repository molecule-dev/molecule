using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;
using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record PendingUpload(UploadedFile File, Task UploadTask);

public interface IAbortableUploads : IUploads
{
  PendingUpload StartUpload(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default);
  Task AbortUploadAsync(UploadedFile file, CancellationToken cancel = default);
}

public static class MultipartUploads
{
  const string BondName = "middleware-body-parser-express";
  const string Bad = "middleware.error.badRequest";
  const int DefaultAbortSettleMs = 5000;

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
    if (ctx.Response.HasStarted) return;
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
  public static HttpMiddleware Create(UploadParserOptions registration, AnalyticsApi? analytics = null, int abortSettleMs = DefaultAbortSettleMs) => async (ctx, next) =>
  {
    var options = registration.Options;
    var request = ctx.Request;
    var cancel = ctx.RequestAborted;
    var telemetry = analytics ?? ctx.RequestServices?.GetService(typeof(AnalyticsApi)) as AnalyticsApi;
    if (!string.Equals(request.ContentType?.Split(';')[0].TrimEnd(), "multipart/form-data", StringComparison.OrdinalIgnoreCase))
    {
      await Refuse(ctx, 415, "middleware.error.notMultipart", $"Send the file as multipart/form-data in the \"{options.Field}\" field."); return;
    }
    if (request.Body.CanSeek && request.Body.Position > 0 && request.Body.Position == request.Body.Length)
      throw new InvalidOperationException("The upload body was already read before the upload parser ran: remove the other parser that reads multipart bodies on this route.");

    IUploads storage;
    try { storage = registration.Storage(); }
    catch (Exception)
    {
      if (telemetry != null) await telemetry.TrackBondFailure(BondName, "storage", new { name = "StorageConfigurationError" });
      throw;
    }

    if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var media) || HeaderUtilities.RemoveQuotes(media.Boundary).Value is not { Length: > 0 and <= 1024 } boundary)
    {
      await Refuse(ctx, 400, Bad, "Bad request."); return;
    }

    var reader = new MultipartReader(boundary, request.Body);
    var files = new List<UploadedFile>();
    var stored = new HashSet<UploadedFile>(ReferenceEqualityComparer.Instance);
    var pending = new Dictionary<UploadedFile, Task>(ReferenceEqualityComparer.Instance);
    var removed = new HashSet<UploadedFile>(ReferenceEqualityComparer.Instance);
    var fields = new JsonObject();
    int fieldCount = 0;
    int partCount = 0;
    int partsLimit = options.MaxFiles + 1 + options.MaxFields;
    bool success = false;

    async Task DiscardFiles(IReadOnlyList<UploadedFile> candidates)
    {
      await Task.WhenAll(candidates.Select(async file =>
      {
        lock (removed)
        {
          if (!removed.Add(file)) return;
        }
        try
        {
          bool shouldDelete;
          bool isStored;
          lock (stored) isStored = stored.Contains(file);
          if (isStored)
          {
            shouldDelete = true;
          }
          else if (pending.TryGetValue(file, out var uploadTask))
          {
            async Task<bool> AbortAndSettle()
            {
              if (storage is IAbortableUploads abortable)
              {
                try { await abortable.AbortUploadAsync(file, CancellationToken.None); }
                catch (Exception)
                {
                  if (telemetry != null) await telemetry.TrackBondFailure(BondName, "abort", new { name = "StorageAbortError" });
                }
              }
              try { await uploadTask; return true; }
              catch (Exception) { return false; }
            }
            var settleTask = AbortAndSettle();
            var completed = await Task.WhenAny(settleTask, Task.Delay(Math.Max(0, abortSettleMs)));
            if (completed == settleTask)
            {
              shouldDelete = await settleTask;
            }
            else
            {
              _ = settleTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
              if (telemetry != null)
                await telemetry.TrackBondFailure(BondName, "cleanup", new Exception("An aborted upload did not settle before cleanup"));
              shouldDelete = true;
            }
          }
          else
          {
            shouldDelete = true;
          }
          if (shouldDelete) await storage.DeleteFileAsync(file.Id, CancellationToken.None);
        }
        catch (Exception)
        {
          if (telemetry != null) await telemetry.TrackBondFailure(BondName, "cleanup", new { name = "StorageCleanupError" });
        }
      }));
      foreach (var f in candidates.Select(x => x.Fieldname).Distinct())
        HttpParsers.SetParsedUploads(ctx, f, Uploads.GetUploads(ctx, f).Where(x => !removed.Contains(x)).ToArray());
    }

    try
    {
      while (await Read(reader, cancel) is { } part)
      {
        if (!ContentDispositionHeaderValue.TryParse(part.ContentDisposition, out var disposition) || !disposition.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase)) continue;
        if (++partCount > partsLimit) throw Large();
        var field = HeaderUtilities.RemoveQuotes(disposition.Name).Value ?? "";
        var filename = HeaderUtilities.RemoveQuotes(disposition.FileNameStar.HasValue ? disposition.FileNameStar : disposition.FileName).Value;
        var mime = Uploads.BaseUploadType(part.ContentType ?? "text/plain");
        if (string.IsNullOrEmpty(filename) && mime != "application/octet-stream")
        {
          if (++fieldCount > options.MaxFields) throw Large();
          using var fieldBuffer = new MemoryStream();
          await Copy(part.Body, fieldBuffer, options.MaxFieldBytes, false, cancel);
          fields[field] = Encoding.UTF8.GetString(fieldBuffer.ToArray());
          continue;
        }
        if (field != options.Field) throw new BodyParserError($"Send the file in the \"{options.Field}\" field, not \"{field}\".", 400, "middleware.error.unexpectedFile");
        if (files.Count >= options.MaxFiles) throw new BodyParserError($"Too many files. The limit is {options.MaxFiles}.", 413, "middleware.error.tooManyFiles");
        if (!AcceptsType(options.Types, mime)) throw new BodyParserError($"This file type is not allowed. Allowed types: {string.Join(", ", options.Types!)}.", 415, "middleware.error.fileTypeNotAllowed");
        if (Uploads.BlockedTypeRefusal(mime, options.AllowActiveTypes) is { } refusal) throw refusal;
        var name = Path.GetFileName((filename ?? "").Replace('\\', '/'));
        var encoding = part.Headers?.GetValueOrDefault("Content-Transfer-Encoding").FirstOrDefault() ?? "7bit";
        if (storage is IAbortableUploads abortableStorage)
        {
          var mem = new MemoryStream();
          long bytes = await Copy(part.Body, mem, options.MaxFileBytes, true, cancel);
          mem.Position = 0;
          PendingUpload started;
          try { started = abortableStorage.StartUpload(mem, new UploadInfo(field, name, mime), options.AllowActiveTypes, cancel); }
          catch (UploadRefusedException) { mem.Dispose(); throw; }
          catch (OperationCanceledException) when (cancel.IsCancellationRequested) { mem.Dispose(); throw; }
          catch (Exception)
          {
            mem.Dispose();
            if (telemetry != null) await telemetry.TrackBondFailure(BondName, "upload", new { name = "StorageUploadError" });
            throw;
          }
          var uploadedFile = started.File with { Size = bytes, Encoding = encoding };
          files.Add(uploadedFile);
          var trackedTask = started.UploadTask.ContinueWith(t =>
          {
            mem.Dispose();
            if (t.IsCompletedSuccessfully) lock (stored) stored.Add(uploadedFile);
            return t;
          }, TaskScheduler.Default).Unwrap();
          pending[uploadedFile] = trackedTask;
        }
        else
        {
          await using var buffer = new FileBufferingReadStream(part.Body, 65536, null, Path.GetTempPath);
          long bytes = await Copy(buffer, Stream.Null, options.MaxFileBytes, true, cancel);
          buffer.Position = 0;
          string id;
          try { id = await storage.UploadAsync(buffer, new UploadInfo(field, name, mime), options.AllowActiveTypes, cancel); }
          catch (UploadRefusedException) { throw; }
          catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
          catch (Exception)
          {
            if (telemetry != null) await telemetry.TrackBondFailure(BondName, "upload", new { name = "StorageUploadError" });
            throw;
          }
          var uploadedFile = new UploadedFile(id, field, name, encoding, mime, bytes);
          files.Add(uploadedFile);
          stored.Add(uploadedFile);
        }
      }
      if (files.Count == 0 && options.Required) throw new BodyParserError($"Send a file in the \"{options.Field}\" field.", 400, "middleware.error.fileMissing");
      if (pending.Count > 0)
      {
        foreach (var task in pending.Values)
        {
          try { await task; }
          catch (UploadRefusedException) { throw; }
          catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
          catch (Exception)
          {
            if (telemetry != null) await telemetry.TrackBondFailure(BondName, "upload", new { name = "StorageUploadError" });
            throw;
          }
        }
        for (var i = 0; i < files.Count; i++)
        {
          if (!files[i].Uploaded)
          {
            var completedFile = files[i] with { Uploaded = true };
            lock (stored)
            {
              stored.Remove(files[i]);
              stored.Add(completedFile);
            }
            files[i] = completedFile;
          }
        }
      }
      ctx.Items[BodyParser.BodyKey] = fields;
      HttpParsers.SetParsedUploads(ctx, options.Field, files);
      success = true;
    }
    catch (OperationCanceledException) when (cancel.IsCancellationRequested) { /* Client disconnected mid-upload; discard silently. */ }
    catch (BodyParserError error) { await Refuse(ctx, error.StatusCode, error.ErrorKey!, error.Message); }
    catch (UploadRefusedException error) { await Refuse(ctx, error.Status, error.ErrorKey, error.Message); }
    finally { if (!success) await DiscardFiles(files); }
    if (!success) return;
    async Task Cleanup()
    {
      var listed = Uploads.GetUploads(ctx, options.Field).Where(file => files.Contains(file)).ToArray();
      await DiscardFiles(listed);
    }
    ctx.Response.OnCompleted(() => ctx.Response.StatusCode >= 400 ? Cleanup() : Task.CompletedTask);
    try { await next(ctx); } catch { await Cleanup(); throw; }
    if (ctx.Response.StatusCode >= 400) await Cleanup();
  };
}
