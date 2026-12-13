using System.Collections.Concurrent;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class FileUploads : IAbortableUploads, IUploadAbortById
{
  private readonly ConcurrentDictionary<string, CancellationTokenSource> inFlight = new(StringComparer.Ordinal);
  public string UploadPath { get; }

  public FileUploads(string? path = null, ProcessLifecycle? lifecycle = null)
  {
    var configured = string.IsNullOrEmpty(path) ? null : path;
    UploadPath = Path.GetFullPath(configured ?? "uploads");
    if (!Directory.Exists(UploadPath))
    {
      try
      {
        Directory.CreateDirectory(UploadPath);
      }
      catch (Exception error)
      {
        var current = configured != null ? $"\"{configured}\"" : "unset, defaulting to \"uploads\"";
        throw new InvalidOperationException(
          $"@molecule/api-uploads-filesystem: could not create upload directory \"{UploadPath}\". Set FILE_UPLOAD_PATH to a writable path (currently {current}).",
          error);
      }
      try
      {
        using var file = new FileStream(Path.Combine(UploadPath, ".gitignore"), FileMode.CreateNew);
        file.Write("*\n"u8);
      }
      catch (IOException) { }
    }
    if (lifecycle != null) RegisterLifecycle(lifecycle);
  }

  public Action RegisterLifecycle(ProcessLifecycle lifecycle) =>
    lifecycle.RegisterReadinessCheck(new LifecycleCheck(
      "storage",
      async () => { await Ping(); return new CheckResult(true); },
      TimeoutMs: 1_000,
      Critical: false,
      Description: "The upload directory is writable"));

  static bool Valid(string id) => Regex.IsMatch(id, @"\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z");

  string? Stored(string id)
  {
    if (!Valid(id)) return null;
    var file = new FileInfo(Path.Combine(UploadPath, id));
    return file.Exists && !file.Attributes.HasFlag(FileAttributes.ReparsePoint) && !file.Attributes.HasFlag(FileAttributes.Directory) ? file.FullName : null;
  }

  private async Task WriteUploadAsync(string id, Stream stream, CancellationTokenSource abortCts, CancellationToken cancel)
  {
    var target = Path.Combine(UploadPath, id);
    var temp = target + ".part";
    using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, abortCts.Token);
    try
    {
      await using var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
      try
      {
        await stream.CopyToAsync(file, linked.Token);
        await file.DisposeAsync();
        if (abortCts.IsCancellationRequested) throw new UploadAbortedError();
        cancel.ThrowIfCancellationRequested();
        File.Move(temp, target);
        if (abortCts.IsCancellationRequested)
        {
          TryDelete(target);
          throw new UploadAbortedError();
        }
      }
      catch (OperationCanceledException) when (abortCts.IsCancellationRequested)
      {
        await file.DisposeAsync();
        TryDelete(temp);
        TryDelete(target);
        throw new UploadAbortedError();
      }
      catch
      {
        await file.DisposeAsync();
        TryDelete(temp);
        throw;
      }
    }
    finally
    {
      inFlight.TryRemove(id, out _);
      abortCts.Dispose();
    }
  }

  private static void TryDelete(string path)
  {
    try { if (File.Exists(path)) File.Delete(path); }
    catch (IOException) { }
  }

  public PendingUpload StartUpload(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    if (Uploads.BlockedTypeRefusal(info.MimeType, allowActiveTypes) is { } error) throw error;
    var id = Guid.NewGuid().ToString();
    var abortCts = new CancellationTokenSource();
    inFlight[id] = abortCts;
    var task = WriteUploadAsync(id, stream, abortCts, cancel);
    var file = new UploadedFile(id, info.Fieldname, info.Filename, "7bit", info.MimeType, 0, Uploaded: false);
    return new PendingUpload(file, task);
  }

  public async Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    if (Uploads.BlockedTypeRefusal(contentType, allowActiveTypes) is { } error) throw error;
    var id = Guid.NewGuid().ToString();
    var abortCts = new CancellationTokenSource();
    inFlight[id] = abortCts;
    await WriteUploadAsync(id, stream, abortCts, cancel);
    return id;
  }

  public Task AbortUpload(string id)
  {
    if (inFlight.TryGetValue(id, out var cts))
    {
      try { cts.Cancel(); }
      catch (ObjectDisposedException) { }
      return Task.CompletedTask;
    }
    if (Valid(id))
    {
      TryDelete(Path.Combine(UploadPath, id + ".part"));
      if (Stored(id) is { } stored) TryDelete(stored);
    }
    return Task.CompletedTask;
  }

  public Task AbortUploadAsync(UploadedFile file, CancellationToken cancel = default) => AbortUpload(file.Id);

  public Stream GetFileStream(string id)
  {
    if (!Valid(id)) throw new ArgumentException("Invalid file ID");
    var path = Stored(id) ?? throw new FileNotFoundException($"ENOENT: no stored file has the id {id}");
    return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true);
  }

  public async Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default)
  {
    if (Stored(id) == null) return false;
    await using var source = GetFileStream(id);
    await source.CopyToAsync(destination, cancel);
    return true;
  }

  public Task DeleteFileAsync(string id, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    if (!Valid(id)) return Task.CompletedTask;
    if (Stored(id) is { } path) File.Delete(path);
    else if (!Path.Exists(Path.Combine(UploadPath, id))) throw new FileNotFoundException($"ENOENT: no stored file has the id {id}");
    return Task.CompletedTask;
  }

  public Task Ping()
  {
    using var file = new FileStream(Path.Combine(UploadPath, ".check-" + Guid.NewGuid()), FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose);
    return Task.CompletedTask;
  }
}
