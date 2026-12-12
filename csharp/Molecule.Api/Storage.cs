using MailKit;
using System.Text;
using System.Text.RegularExpressions;
using Amazon.S3;
using Amazon.S3.Model;
using MailKit.Net.Smtp;
using MailKit.Security;
using MimeKit;
using Molecule.Core;

namespace Molecule.Api;

public sealed class S3Uploads(IAmazonS3 client, string bucket, string prefix = "") : IUploads
{
  private static readonly Regex IdPattern = new(@"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z", RegexOptions.CultureInvariant);
  private bool Valid(string id) => id.StartsWith(prefix, StringComparison.Ordinal) && Encoding.UTF8.GetByteCount(id) <= 1024 && IdPattern.IsMatch(id[prefix.Length..]);

  public async Task<string> UploadAsync(Stream stream, string contentType, bool allowActiveTypes = false, CancellationToken cancel = default)
  {
    var type = contentType.Split(';')[0].Trim().ToLowerInvariant();
    var subtype = type[(type.IndexOf('/') + 1)..];
    if (!allowActiveTypes && (type is "text/html" or "text/xml" or "application/xml" || subtype.EndsWith("+xml", StringComparison.Ordinal) || Regex.IsMatch(subtype, "javascript|ecmascript|jscript|livescript")))
      throw new UploadRefusedException(type);
    var id = prefix + Guid.NewGuid();
    if (!Valid(id)) throw new InvalidOperationException("The upload prefix is too long.");
    await PutAsync(id, stream, contentType, cancel);
    return id;
  }
  public async Task<bool> GetFileAsync(string id, Stream destination, CancellationToken cancel = default)
  {
    if (!Valid(id)) return false;
    try { await DownloadAsync(id, destination, cancel); return true; }
    catch (AmazonS3Exception e) when (e.ErrorCode == "NoSuchKey") { return false; }
  }
  public Task DeleteFileAsync(string id, CancellationToken cancel = default) => Valid(id) ? DeleteAsync(id, cancel) : Task.CompletedTask;
  public async Task PutAsync(string key, Stream stream, string contentType, CancellationToken cancel = default)
  {
    await client.PutObjectAsync(new PutObjectRequest { BucketName = bucket, Key = key, InputStream = stream, ContentType = contentType, AutoCloseStream = false }, cancel);
  }
  public async Task DownloadAsync(string key, Stream destination, CancellationToken cancel = default)
  {
    using var response = await client.GetObjectAsync(bucket, key, cancel);
    await response.ResponseStream.CopyToAsync(destination, cancel);
  }
  public async Task DeleteAsync(string key, CancellationToken cancel = default) => await client.DeleteObjectAsync(bucket, key, cancel);
}

public sealed class SmtpTransport(string host, int port, bool secure = true) : IEmailTransport
{
  public async Task SendAsync(Mail mail, CancellationToken cancel = default)
  {
    using var message = new MimeMessage();
    message.From.Add(MailboxAddress.Parse(mail.From));
    message.To.Add(MailboxAddress.Parse(mail.To));
    message.Subject = mail.Subject;
    message.Body = new TextPart("plain") { Text = mail.Text };
    using var client = new SmtpClient();
    await client.ConnectAsync(host, port, secure ? SecureSocketOptions.StartTls : SecureSocketOptions.None, cancel);
    await client.SendAsync(message, cancel);
    await client.DisconnectAsync(true, cancel);
  }
}
