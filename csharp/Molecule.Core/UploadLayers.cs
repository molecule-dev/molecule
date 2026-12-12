using Microsoft.AspNetCore.WebUtilities;
using Molecule.Core.Delegates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record UploadInfo(string Fieldname, string Filename, string MimeType);
public sealed record EncryptedId(string Context, string InnerId);
public sealed class UploadLayerException(string name, string message) : Exception(message) { public string Name => name; }
internal static class UploadSpool
{
  public static FileStream Open()
  {
    var options = new FileStreamOptions
    {
      Access = FileAccess.ReadWrite,
      Mode = FileMode.CreateNew,
      Options = FileOptions.Asynchronous | FileOptions.DeleteOnClose,
      Share = FileShare.None
    }; if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite; return new FileStream(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName()), options);
  }
}
public sealed class EncryptedUploads(IUploads inner, IEncryptionProvider? encryption, Func<UploadInfo, string>? context = null, int? chunkBytes = null) : IUploads
{
  public IUploads Inner => inner;
  IStreamingEncryptionProvider RequireStream() => encryption as IStreamingEncryptionProvider ?? throw new UploadLayerException("EncryptionUnavailableError", encryption == null ?
    "No encryption provider is bonded; bond one with stream encryption, e.g. @molecule/api-encryption-aes." :
    "The bonded encryption provider has no stream encryption; bond one that does, e.g. @molecule/api-encryption-aes.");
  public static string EncodeId(string context, string innerId) => "enc1." + WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(context)) + "." + innerId;
  public static EncryptedId? ParseId(string id)
  {
    if (!id.StartsWith("enc1.", StringComparison.Ordinal)) return null;
    var dot = id.IndexOf('.', 5);
    if (dot <= 5 || dot == id.Length - 1) return null;
    var encoded = id[5..dot];
    if (!Regex.IsMatch(encoded, @"\A[A-Za-z0-9_-]+\z")) return null;
    if (encoded.Length % 4 == 1) encoded = encoded[..^1];
    return new(Encoding.UTF8.GetString(WebEncoders.Base64UrlDecode(encoded)), id[(dot + 1)..]);
  }
  public Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default) => UploadAsync(stream, new UploadInfo("upload", "", contentType), allowActiveTypes, cancel);
  public async Task<string> UploadAsync(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    var provider = RequireStream();
    var aad = context == null ? info.Fieldname : context(info);
    if (string.IsNullOrEmpty(aad)) throw new UploadLayerException("InvalidEncryptionContextError", "The encryption context must be a non-empty string.");
    await using var spool = UploadSpool.Open();
    await using (var writer = chunkBytes is int size && provider is AesEncryption aes ? aes.EncryptStream(spool, aad, size) : provider.EncryptStream(spool, aad))
      await stream.CopyToAsync(writer, cancel);
    spool.Position = 0;
    var id = await inner.UploadAsync(spool, info, allowActiveTypes, cancel);
    return EncodeId(aad, id);
  }
  public Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default) => GetFileAsync(id, destination, null, cancel);
  public async Task<bool> GetFileAsync(string id, Stream destination, string? expectContext, CancellationToken cancel = default)
  {
    var parsed = ParseId(id);
    if (parsed == null) return await inner.GetFileAsync(id, destination, cancel);
    if (expectContext != null && parsed.Context != expectContext) throw new UploadLayerException("EncryptionContextMismatchError", "The file id carries a different encryption context than the one expected.");
    var provider = RequireStream();
    await using var spool = UploadSpool.Open();
    if (!await inner.GetFileAsync(parsed.InnerId, spool, cancel)) return false;
    spool.Position = 0;
    await using var reader = provider.DecryptStream(spool, parsed.Context);
    await reader.CopyToAsync(destination, cancel);
    return true;
  }
  public Task DeleteFileAsync(string id, CancellationToken cancel = default) => inner.DeleteFileAsync(ParseId(id)?.InnerId ?? id, cancel);
}

public sealed record MirrorTarget(string Name, IUploads Provider, bool Required = true, Func<string, Task<bool>>? Head = null);
public sealed record MirrorCopy(string Target, string Id);
public sealed record MirrorLocation(string Target, string Id, object Present);
public sealed class MirrorUploads : IUploads
{
  readonly MirrorTarget[] targets;
  readonly Action<string, string, Exception>? report;
  readonly Dictionary<string, MirrorTarget> byName = new(StringComparer.Ordinal);
  static bool Valid(string? name) => name != null && Regex.IsMatch(name, @"\A[A-Za-z0-9_-]{1,32}\z");
  public MirrorUploads(IEnumerable<MirrorTarget> providers, Action<string, string, Exception>? onFailure = null)
  {
    targets = providers.ToArray();
    report = onFailure;
    if (targets.Length == 0) throw new ArgumentException("uploads-mirror: `targets` must list at least one upload provider");
    foreach (var t in targets)
    {
      if (!Valid(t.Name)) throw new ArgumentException($"uploads-mirror: target name {JsonSerializer.Serialize(t.Name)} must match [A-Za-z0-9_-]{{1,32}}");
      if (!byName.TryAdd(t.Name, t)) throw new ArgumentException($"uploads-mirror: duplicate target name \"{t.Name}\"");
      if (t.Provider == null) throw new ArgumentException($"uploads-mirror: target \"{t.Name}\" has no upload provider");
    }
  }
  void Report(string name, string operation, Exception e) { try { report?.Invoke(name, operation, e); } catch {/* Observers cannot change the storage outcome. */} }
  public static string EncodeId(IEnumerable<MirrorCopy> copies) => "mir1." + WebEncoders.Base64UrlEncode(JsonSerializer.SerializeToUtf8Bytes(copies.Select(c => new[] { c.Target, c.Id }), new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
  public static MirrorCopy[]? ParseId(string id)
  {
    if (!Regex.IsMatch(id, @"\Amir1\.[A-Za-z0-9_-]+\z")) return null;
    try
    {
      var rows = JsonSerializer.Deserialize<string[][]>(WebEncoders.Base64UrlDecode(id[5..]));
      if (rows == null || rows.Length == 0 || rows.Any(r => r == null || r.Length != 2 || !Valid(r[0]) || string.IsNullOrEmpty(r[1])) || rows.Select(r => r[0]).Distinct().Count() != rows.Length) return null;
      return rows.Select(r => new MirrorCopy(r[0], r[1])).ToArray();
    }
    catch (Exception e) when (e is FormatException or JsonException) { return null; }
  }
  MirrorCopy[] Copies(string id) => ParseId(id) ?? targets.Select(t => new MirrorCopy(t.Name, id)).ToArray();
  MirrorTarget Lookup(string name) => byName.GetValueOrDefault(name) ?? throw new InvalidOperationException($"uploads-mirror: the id names target \"{name}\", which is not configured");
  public Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default) => UploadAsync(stream, new UploadInfo("upload", "", contentType), allowActiveTypes, cancel);
  public async Task<string> UploadAsync(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    await using var buffer = new FileBufferingReadStream(stream, 65536, null, Path.GetTempPath);
    await buffer.CopyToAsync(Stream.Null, cancel);
    List<MirrorCopy> copies = [];
    Exception? first = null;
    try
    {
      foreach (var t in targets)
      {
        buffer.Position = 0;
        try { copies.Add(new(t.Name, await t.Provider.UploadAsync(buffer, info, allowActiveTypes, cancel))); }
        catch (Exception e) { Report(t.Name, "upload", e); first ??= e; if (t.Required || cancel.IsCancellationRequested) throw; }
      }
      if (copies.Count == 0) throw first!;
      cancel.ThrowIfCancellationRequested();
      return EncodeId(copies);
    }
    catch
    {
      foreach (var copy in copies)
      {
        try { await Lookup(copy.Target).Provider.DeleteFileAsync(copy.Id); }
        catch (Exception e) { Report(copy.Target, "delete", e); }
      }
      throw;
    }
  }
  public async Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default)
  {
    Exception? first = null;
    foreach (var copy in Copies(id).OrderBy(c => byName.TryGetValue(c.Target, out var t) ? Array.IndexOf(targets, t) : int.MaxValue))
    {
      await using var spool = UploadSpool.Open();
      try { if (!await Lookup(copy.Target).Provider.GetFileAsync(copy.Id, spool, cancel)) continue; }
      catch (Exception e) when (!cancel.IsCancellationRequested) { Report(copy.Target, "get", e); first ??= e; continue; }
      spool.Position = 0; await spool.CopyToAsync(destination, cancel); return true;
    }
    if (first != null) throw first;
    return false;
  }
  public async Task DeleteFileAsync(string id, CancellationToken cancel = default)
  {
    Exception? failure = null;
    foreach (var copy in Copies(id))
    {
      try { await Lookup(copy.Target).Provider.DeleteFileAsync(copy.Id, cancel); }
      catch (Exception e) { Report(copy.Target, "delete", e); if (!byName.TryGetValue(copy.Target, out var t) || t.Required) failure ??= e; }
    }
    cancel.ThrowIfCancellationRequested();
    if (failure != null) throw failure;
  }
  public Task<MirrorLocation[]> Locate(string id) => Task.WhenAll(Copies(id).Select(async copy =>
  {
    object present = "unknown";
    if (byName.GetValueOrDefault(copy.Target)?.Head is { } head)
    {
      try { present = await head(copy.Id); } catch (Exception e) { Report(copy.Target, "head", e); }
    }
    return new MirrorLocation(copy.Target, copy.Id, present);
  }));
}
