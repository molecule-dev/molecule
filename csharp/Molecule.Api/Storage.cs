using MailKit;
using Amazon.S3;
using Amazon.S3.Model;
using MailKit.Net.Smtp;
using MailKit.Security;
using MimeKit;
using Molecule.Core;

namespace Molecule.Api;

public sealed class S3Uploads(IAmazonS3 client, string bucket)
{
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
