using System.Text.RegularExpressions;
namespace Molecule.Core;

public sealed class FileUploads : IUploads
{
  public string UploadPath { get; }
  public FileUploads(string? path = null)
  {
    UploadPath = Path.GetFullPath(string.IsNullOrEmpty(path) ? "uploads" : path);
    if (Directory.Exists(UploadPath)) return;
    Directory.CreateDirectory(UploadPath);
    try
    {
      using var file = new FileStream(Path.Combine(UploadPath, ".gitignore"), FileMode.CreateNew);
      file.Write("*\n"u8);
    }
    catch (IOException) { }
  }
  static bool Valid(string id) => Regex.IsMatch(id, @"\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z");
  string? Stored(string id)
  {
    if (!Valid(id)) return null;
    var file = new FileInfo(Path.Combine(UploadPath, id));
    return file.Exists && !file.Attributes.HasFlag(FileAttributes.ReparsePoint) && !file.Attributes.HasFlag(FileAttributes.Directory) ? file.FullName : null;
  }
  public async Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    if (Uploads.BlockedTypeRefusal(contentType, allowActiveTypes) is { } error) throw error;
    var id = Guid.NewGuid().ToString();
    var target = Path.Combine(UploadPath, id);
    var temp = target + ".part";
    await using var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true);
    try
    {
      await stream.CopyToAsync(file, cancel);
      await file.DisposeAsync();
      cancel.ThrowIfCancellationRequested();
      File.Move(temp, target); return id;
    }
    catch
    {
      await file.DisposeAsync();
      File.Delete(temp);
      throw;
    }
  }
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
