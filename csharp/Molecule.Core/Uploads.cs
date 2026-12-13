using Microsoft.AspNetCore.Http;
using Molecule.Core.Delegates;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record UploadedFile(string Id, string Fieldname, string Filename, string Encoding, string Mimetype, long Size, bool Uploaded = true, string? Location = null);
public sealed record ReceiveOptions(string Field, long MaxFileBytes = HttpParsers.DefaultMaxFileBytes, int MaxFiles = 1, string[]? Types = null, bool AllowActiveTypes = false, bool Required = true, int MaxFields = HttpParsers.DefaultMaxFields, int MaxFieldBytes = HttpParsers.DefaultMaxFieldBytes);
public sealed record UploadParserOptions(ReceiveOptions Options, Func<IUploads> Storage);
public sealed record SendUploadOptions(string? Filename = null, bool Inline = false, string? Type = null, long? Size = null);
public sealed class UploadAbortedException() : OperationCanceledException("Upload was aborted.");
public class UploadAbortedError(string message = "Upload was aborted.") : OperationCanceledException(message)
{
  public string Name => "UploadAbortedError";
}
public class UploadTooLargeError(string message = "The upload exceeded the size limit; nothing was stored.") : Exception(message)
{
  public string Name => "UploadTooLargeError";
}
public class UploadSourceClosedError(string message = "The upload stream closed before it ended; nothing was stored.") : Exception(message)
{
  public string Name => "UploadSourceClosedError";
}
public interface IUploadAbortById
{
  Task AbortUpload(string id);
}
public static class UploadProviderExtensions
{
  public static Task AbortUpload(this IUploads provider, string id) =>
    provider is IUploadAbortById abortable ? abortable.AbortUpload(id) : Task.CompletedTask;
}
public sealed class Uploads(Bonds bonds, HttpParsers parsers) : ProviderFacade<IUploads>(bonds, "uploads", "Upload provider not configured. Call setProvider() first.")
{
  public static string BaseUploadType(string type) => type.Split(';')[0].Trim().ToLowerInvariant();
  public static bool IsBlockedUploadType(string type)
  {
    var name = BaseUploadType(type);
    var sub = name[(name.IndexOf('/') + 1)..];
    return name is "text/html" or "application/xhtml+xml" or "application/javascript" or "text/javascript" or "application/x-javascript" or "image/svg+xml" or "text/xml" or "application/xml" || sub.EndsWith("+xml", StringComparison.Ordinal) || Regex.IsMatch(sub, "javascript|ecmascript|jscript|livescript");
  }
  public static UploadRefusedException? BlockedTypeRefusal(string type, bool allowActiveTypes = false) => !allowActiveTypes && IsBlockedUploadType(type) ? new UploadRefusedException(BaseUploadType(type)) : null;
  public static bool IsInlineUploadType(string type)
  {
    var name = BaseUploadType(type);
    return name is "image/png" or "image/jpeg" or "image/gif" or "image/webp" or "image/avif" or "text/plain" || Regex.IsMatch(name, @"\A(audio|video)/[a-z0-9_.+-]+\z");
  }
  public static async Task SendUpload(HttpResponse response, Stream stream, SendUploadOptions? options = null, CancellationToken cancel = default)
  {
    options ??= new();
    var inline = options.Inline && options.Type != null && IsInlineUploadType(options.Type);
    response.ContentType = inline ? BaseUploadType(options.Type!) : "application/octet-stream";
    var disposition = inline ? "inline" : "attachment";
    if (options.Filename is { Length: > 0 } name)
    {
      name = Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(name[..Math.Min(name.Length, 200)]));
      var ascii = Regex.Replace(name, "[^\\x20-\\x7e]|[\"\\\\%]", "_");
      disposition += $"; filename=\"{ascii}\"; filename*=UTF-8''{CookieParser.Encode(name)}";
    }
    response.Headers.ContentDisposition = disposition;
    response.Headers.XContentTypeOptions = "nosniff";
    response.Headers.ContentSecurityPolicy = "sandbox; default-src 'none'";
    if (options.Size != null) response.ContentLength = options.Size;
    await stream.CopyToAsync(response.Body, cancel);
  }
  public HttpMiddleware ReceiveUploads(ReceiveOptions options)
  {
    if (!options.AllowActiveTypes && options.Types?.FirstOrDefault(IsBlockedUploadType) is { } listed) throw new ArgumentException($"receiveUploads() lists {listed}, a type a browser runs. Pass allowActiveTypes: true to store it, and serve those files with sendUpload().");
    return parsers.CreateUploadParser(new UploadParserOptions(options, GetProvider));
  }
  public static IReadOnlyList<UploadedFile> GetUploads(HttpContext context, string? field = null) => HttpParsers.GetParsedUploads<UploadedFile>(context, field);
  public Task DiscardUploads(HttpContext context) => Discard(context, GetProvider(), GetUploads(context));
  internal static async Task Discard(HttpContext context, IUploads storage, IReadOnlyList<UploadedFile> files)
  {
    var removed = new HashSet<UploadedFile>(ReferenceEqualityComparer.Instance);
    await Task.WhenAll(files.Select(async file =>
    {
      try { await storage.DeleteFileAsync(file.Id); lock (removed) removed.Add(file); }
      catch (Exception) {/* Keep failed deletions in the request so callers can retry. */}
    }));
    foreach (var field in removed.Select(f => f.Fieldname).Distinct()) HttpParsers.SetParsedUploads(context, field, GetUploads(context, field).Where(f => !removed.Contains(f)).ToArray());
  }
}
