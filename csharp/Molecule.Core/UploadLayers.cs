using Microsoft.AspNetCore.WebUtilities;
using Molecule.Core.Delegates;
using System.Collections.Concurrent;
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
    };
    if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    return new FileStream(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName()), options);
  }
}

public sealed class EncryptedUploads : IAbortableUploads, IUploadAbortById
{
  private const string BondName = "uploads-encrypted";
  private readonly IUploads inner;
  private readonly IEncryptionProvider? explicitEncryption;
  private readonly Bonds? bonds;
  private readonly Func<UploadInfo, string>? context;
  private readonly int? chunkBytes;
  private readonly AnalyticsApi? analytics;
  private readonly ConcurrentDictionary<string, InFlightEncryption> inFlight = new(StringComparer.Ordinal);

  private sealed class InFlightEncryption(CancellationTokenSource cts)
  {
    public CancellationTokenSource Cts { get; } = cts;
    public volatile string? InnerId;
  }

  public EncryptedUploads(IUploads inner, IEncryptionProvider? encryption, Func<UploadInfo, string>? context = null, int? chunkBytes = null, AnalyticsApi? analytics = null)
  {
    this.inner = inner;
    explicitEncryption = encryption;
    this.context = context;
    this.chunkBytes = chunkBytes;
    this.analytics = analytics;
  }

  public EncryptedUploads(IUploads inner, Bonds bonds, Func<UploadInfo, string>? context = null, int? chunkBytes = null, AnalyticsApi? analytics = null)
  {
    this.inner = inner;
    this.bonds = bonds;
    this.context = context;
    this.chunkBytes = chunkBytes;
    this.analytics = analytics ?? new AnalyticsApi(bonds);
  }

  public IUploads Inner => inner;

  private IStreamingEncryptionProvider RequireStream()
  {
    var resolved = explicitEncryption ?? bonds?.Get<IEncryptionProvider>("encryption");
    return resolved as IStreamingEncryptionProvider ?? throw new UploadLayerException("EncryptionUnavailableError", resolved == null
      ? "No encryption provider is bonded; bond one with stream encryption, e.g. @molecule/api-encryption-aes."
      : "The bonded encryption provider has no stream encryption; bond one that does, e.g. @molecule/api-encryption-aes.");
  }

  private Task TrackFailure(string operation, Exception error) =>
    analytics?.TrackBondFailure(BondName, operation, error) ?? Task.CompletedTask;

  public static string EncodeId(string context, string innerId) => "enc1." + WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(context)) + "." + innerId;

  public static bool IsEncryptedId(string id) => ParseId(id) != null;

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

  public Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default) =>
    UploadAsync(stream, new UploadInfo("upload", "", contentType), allowActiveTypes, cancel);

  public async Task<string> UploadAsync(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    IStreamingEncryptionProvider provider;
    string aad;
    try
    {
      provider = RequireStream();
      aad = context == null ? info.Fieldname : context(info);
      if (string.IsNullOrEmpty(aad))
        throw new UploadLayerException("InvalidEncryptionContextError", "The encryption context must be a non-empty string.");
    }
    catch (Exception error)
    {
      await TrackFailure("upload", error);
      throw;
    }

    await using var spool = UploadSpool.Open();
    try
    {
      await using (var writer = chunkBytes is int size && provider is AesEncryption aes ? aes.EncryptStream(spool, aad, size) : provider.EncryptStream(spool, aad))
        await stream.CopyToAsync(writer, cancel);
    }
    catch (UploadAbortedError) { throw; }
    catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
    catch (Exception error)
    {
      await TrackFailure("encrypt", error);
      throw;
    }

    spool.Position = 0;
    var id = await inner.UploadAsync(spool, info, allowActiveTypes, cancel);
    return EncodeId(aad, id);
  }

  public PendingUpload StartUpload(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    IStreamingEncryptionProvider provider;
    string aad;
    try
    {
      provider = RequireStream();
      aad = context == null ? info.Fieldname : context(info);
      if (string.IsNullOrEmpty(aad))
        throw new UploadLayerException("InvalidEncryptionContextError", "The encryption context must be a non-empty string.");
    }
    catch (Exception error)
    {
      _ = TrackFailure("upload", error);
      throw;
    }

    var trackingId = EncodeId(aad, Guid.NewGuid().ToString());
    var abortCts = new CancellationTokenSource();
    var state = new InFlightEncryption(abortCts);
    inFlight[trackingId] = state;

    async Task RunAsync()
    {
      using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancel, abortCts.Token);
      try
      {
        await using var spool = UploadSpool.Open();
        try
        {
          await using (var writer = chunkBytes is int size && provider is AesEncryption aes ? aes.EncryptStream(spool, aad, size) : provider.EncryptStream(spool, aad))
            await stream.CopyToAsync(writer, linked.Token);
        }
        catch (OperationCanceledException) when (abortCts.IsCancellationRequested)
        {
          throw new UploadAbortedError();
        }
        catch (UploadAbortedError) { throw; }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
        catch (Exception error)
        {
          await TrackFailure("encrypt", error);
          throw;
        }

        if (abortCts.IsCancellationRequested) throw new UploadAbortedError();
        spool.Position = 0;
        if (inner is IAbortableUploads abortableInner)
        {
          var pending = abortableInner.StartUpload(spool, info, allowActiveTypes, linked.Token);
          state.InnerId = pending.File.Id;
          if (abortCts.IsCancellationRequested)
          {
            await inner.AbortUpload(pending.File.Id);
            throw new UploadAbortedError();
          }
          try { await pending.UploadTask; }
          catch (OperationCanceledException) when (abortCts.IsCancellationRequested)
          {
            await inner.AbortUpload(pending.File.Id);
            throw new UploadAbortedError();
          }
        }
        else
        {
          try { state.InnerId = await inner.UploadAsync(spool, info, allowActiveTypes, linked.Token); }
          catch (OperationCanceledException) when (abortCts.IsCancellationRequested)
          {
            throw new UploadAbortedError();
          }
          if (abortCts.IsCancellationRequested && state.InnerId != null)
          {
            try { await inner.DeleteFileAsync(state.InnerId); }
            catch (Exception) { }
            throw new UploadAbortedError();
          }
        }
      }
      finally
      {
        inFlight.TryRemove(trackingId, out _);
        abortCts.Dispose();
      }
    }

    var file = new UploadedFile(trackingId, info.Fieldname, info.Filename, "7bit", info.MimeType, 0, Uploaded: false);
    return new PendingUpload(file, RunAsync());
  }

  public async Task AbortUpload(string id)
  {
    if (inFlight.TryGetValue(id, out var state))
    {
      try { state.Cts.Cancel(); }
      catch (ObjectDisposedException) { }
      if (state.InnerId is { Length: > 0 } innerId)
        await inner.AbortUpload(innerId);
      return;
    }
    var parsed = ParseId(id);
    await inner.AbortUpload(parsed?.InnerId ?? id);
  }

  public Task AbortUploadAsync(UploadedFile file, CancellationToken cancel = default) => AbortUpload(file.Id);

  public Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default) =>
    GetFileAsync(id, destination, null, cancel);

  public async Task<bool> GetFileAsync(string id, Stream destination, string? expectContext, CancellationToken cancel = default)
  {
    var parsed = ParseId(id);
    if (parsed == null) return await inner.GetFileAsync(id, destination, cancel);
    if (expectContext != null && parsed.Context != expectContext)
      throw new UploadLayerException("EncryptionContextMismatchError", "The file id carries a different encryption context than the one expected.");
    var provider = RequireStream();
    await using var spool = UploadSpool.Open();
    if (!await inner.GetFileAsync(parsed.InnerId, spool, cancel)) return false;
    spool.Position = 0;
    try
    {
      await using var reader = provider.DecryptStream(spool, parsed.Context);
      await reader.CopyToAsync(destination, cancel);
      return true;
    }
    catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
    catch (Exception error)
    {
      await TrackFailure("decrypt", error);
      throw;
    }
  }

  public Task DeleteFileAsync(string id, CancellationToken cancel = default) =>
    inner.DeleteFileAsync(ParseId(id)?.InnerId ?? id, cancel);
}

public sealed record MirrorTarget(string Name, IUploads Provider, bool Required = true, Func<string, Task<bool>>? Head = null);
public sealed record MirrorTargetSummary(string Name, bool Required);
public sealed record MirrorCopy(string Target, string Id);
public sealed record MirrorLocation(string Target, string Id, object Present);

public sealed class MirrorUploads : IAbortableUploads, IUploadAbortById
{
  private const string BondName = "uploads-mirror";
  private readonly MirrorTarget[] targets;
  private readonly Action<string, string, Exception>? report;
  private readonly AnalyticsApi? analytics;
  private readonly Dictionary<string, MirrorTarget> byName = new(StringComparer.Ordinal);
  private readonly ConcurrentDictionary<string, InFlightMirror> inFlight = new(StringComparer.Ordinal);

  private sealed class InFlightMirror(CancellationTokenSource cts)
  {
    public CancellationTokenSource Cts { get; } = cts;
    public List<MirrorCopy> ActiveCopies { get; } = [];
    public Lock Gate { get; } = new();
  }

  public IReadOnlyList<MirrorTargetSummary> Targets { get; }

  static bool Valid(string? name) => name != null && Regex.IsMatch(name, @"\A[A-Za-z0-9_-]{1,32}\z");

  public MirrorUploads(IEnumerable<MirrorTarget> providers, Action<string, string, Exception>? onFailure = null, AnalyticsApi? analytics = null)
  {
    targets = providers.ToArray();
    report = onFailure;
    this.analytics = analytics;
    if (targets.Length == 0) throw new ArgumentException("uploads-mirror: `targets` must list at least one upload provider");
    foreach (var t in targets)
    {
      if (!Valid(t.Name)) throw new ArgumentException($"uploads-mirror: target name {JsonSerializer.Serialize(t.Name)} must match [A-Za-z0-9_-]{{1,32}}");
      if (!byName.TryAdd(t.Name, t)) throw new ArgumentException($"uploads-mirror: duplicate target name \"{t.Name}\"");
      if (t.Provider == null) throw new ArgumentException($"uploads-mirror: target \"{t.Name}\" has no upload provider");
    }
    Targets = targets.Select(t => new MirrorTargetSummary(t.Name, t.Required)).ToArray();
  }

  private async Task ReportAsync(string name, string operation, Exception e)
  {
    if (analytics != null) await analytics.TrackBondFailure(BondName, operation, e);
    try { report?.Invoke(name, operation, e); }
    catch {/* Observers cannot change the storage outcome. */}
  }

  public static string EncodeId(IEnumerable<MirrorCopy> copies) =>
    "mir1." + WebEncoders.Base64UrlEncode(JsonSerializer.SerializeToUtf8Bytes(
      copies.Select(c => new[] { c.Target, c.Id }),
      new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));

  public static bool IsMirroredId(string id) => ParseId(id) != null;
  public static bool IsMirrorId(string id) => ParseId(id) != null;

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

  MirrorTarget Lookup(string name) =>
    byName.GetValueOrDefault(name) ?? throw new InvalidOperationException($"uploads-mirror: the id names target \"{name}\", which is not configured");

  public Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default) =>
    UploadAsync(stream, new UploadInfo("upload", "", contentType), allowActiveTypes, cancel);

  private async Task<string> ExecuteUploadAsync(Stream stream, UploadInfo info, bool allowActiveTypes, CancellationToken cancel, CancellationTokenSource? abortCts, InFlightMirror? state)
  {
    using var linked = abortCts != null ? CancellationTokenSource.CreateLinkedTokenSource(cancel, abortCts.Token) : null;
    var ct = linked?.Token ?? cancel;
    await using var buffer = new FileBufferingReadStream(stream, 65536, null, Path.GetTempPath);
    try
    {
      await buffer.CopyToAsync(Stream.Null, ct);
    }
    catch (OperationCanceledException) when (abortCts?.IsCancellationRequested == true)
    {
      throw new UploadAbortedError();
    }

    List<MirrorCopy> copies = [];
    Exception? first = null;
    try
    {
      foreach (var t in targets)
      {
        if (abortCts?.IsCancellationRequested == true) throw new UploadAbortedError();
        buffer.Position = 0;
        try
        {
          string copyId;
          if (state != null && t.Provider is IAbortableUploads abortableTarget)
          {
            var pending = abortableTarget.StartUpload(buffer, info, allowActiveTypes, ct);
            copyId = pending.File.Id;
            lock (state.Gate) state.ActiveCopies.Add(new(t.Name, copyId));
            await pending.UploadTask;
          }
          else
          {
            copyId = await t.Provider.UploadAsync(buffer, info, allowActiveTypes, ct);
          }
          copies.Add(new(t.Name, copyId));
        }
        catch (OperationCanceledException) when (abortCts?.IsCancellationRequested == true)
        {
          throw new UploadAbortedError();
        }
        catch (Exception e)
        {
          await ReportAsync(t.Name, "upload", e);
          first ??= e;
          if (t.Required || cancel.IsCancellationRequested) throw;
        }
      }
      if (copies.Count == 0) throw first!;
      if (abortCts?.IsCancellationRequested == true) throw new UploadAbortedError();
      cancel.ThrowIfCancellationRequested();
      return EncodeId(copies);
    }
    catch
    {
      foreach (var copy in copies)
      {
        try { await Lookup(copy.Target).Provider.DeleteFileAsync(copy.Id); }
        catch (Exception e) { await ReportAsync(copy.Target, "delete", e); }
      }
      throw;
    }
  }

  public Task<string> UploadAsync(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default) =>
    ExecuteUploadAsync(stream, info, allowActiveTypes, cancel, null, null);

  public PendingUpload StartUpload(Stream stream, UploadInfo info, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    var trackingId = EncodeId(targets.Select(t => new MirrorCopy(t.Name, Guid.NewGuid().ToString())));
    var abortCts = new CancellationTokenSource();
    var state = new InFlightMirror(abortCts);
    inFlight[trackingId] = state;

    async Task RunAsync()
    {
      try
      {
        await ExecuteUploadAsync(stream, info, allowActiveTypes, cancel, abortCts, state);
      }
      finally
      {
        inFlight.TryRemove(trackingId, out _);
        abortCts.Dispose();
      }
    }

    var file = new UploadedFile(trackingId, info.Fieldname, info.Filename, "7bit", info.MimeType, 0, Uploaded: false);
    return new PendingUpload(file, RunAsync());
  }

  public async Task AbortUpload(string id)
  {
    MirrorCopy[] copies;
    if (inFlight.TryGetValue(id, out var live))
    {
      try { live.Cts.Cancel(); }
      catch (ObjectDisposedException) { }
      lock (live.Gate) copies = live.ActiveCopies.ToArray();
    }
    else
    {
      copies = Copies(id);
    }

    Exception? requiredFailure = null;
    foreach (var copy in copies)
    {
      if (!byName.TryGetValue(copy.Target, out var target))
      {
        requiredFailure ??= new InvalidOperationException($"uploads-mirror: the id names target \"{copy.Target}\", which is not configured");
        continue;
      }
      try { await target.Provider.AbortUpload(copy.Id); }
      catch (Exception e)
      {
        await ReportAsync(target.Name, "abort", e);
        if (target.Required) requiredFailure ??= e;
      }
    }
    if (requiredFailure != null) throw requiredFailure;
  }

  public Task AbortUploadAsync(UploadedFile file, CancellationToken cancel = default) => AbortUpload(file.Id);

  public async Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default)
  {
    Exception? first = null;
    foreach (var copy in Copies(id).OrderBy(c => byName.TryGetValue(c.Target, out var t) ? Array.IndexOf(targets, t) : int.MaxValue))
    {
      await using var spool = UploadSpool.Open();
      try { if (!await Lookup(copy.Target).Provider.GetFileAsync(copy.Id, spool, cancel)) continue; }
      catch (Exception e) when (!cancel.IsCancellationRequested) { await ReportAsync(copy.Target, "get", e); first ??= e; continue; }
      spool.Position = 0;
      await spool.CopyToAsync(destination, cancel);
      return true;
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
      catch (Exception e)
      {
        await ReportAsync(copy.Target, "delete", e);
        if (!byName.TryGetValue(copy.Target, out var t) || t.Required) failure ??= e;
      }
    }
    cancel.ThrowIfCancellationRequested();
    if (failure != null) throw failure;
  }

  public Task<MirrorLocation[]> Locate(string id) => Task.WhenAll(Copies(id).Select(async copy =>
  {
    object present = "unknown";
    if (byName.GetValueOrDefault(copy.Target)?.Head is { } head)
    {
      try { present = await head(copy.Id); }
      catch (Exception e) { await ReportAsync(copy.Target, "head", e); }
    }
    return new MirrorLocation(copy.Target, copy.Id, present);
  }));
}
