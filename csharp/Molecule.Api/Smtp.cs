using MailKit;
using MailKit.Net.Smtp;
using MailKit.Security;
using MimeKit;
using MimeKit.Utils;
using Molecule.Core;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public sealed record SmtpAuth(string User, string? Pass = null, string? AccessToken = null)
{
  public override string ToString() => "SMTP authentication [REDACTED]";
}
public sealed record SmtpConfig(string Host, int Port, SmtpAuth? Auth = null, bool Secure = false, bool RequireTLS = false,
  int ConnectionTimeoutMs = 30000, int SocketTimeoutMs = 30000, int GreetingTimeoutMs = 30000);
public sealed class SmtpError(string code, string message, int? responseCode = null) : Exception(message)
{
  public string Code => code;
  public int? ResponseCode => responseCode;
}
public sealed class SmtpSession : IEmailTransport, IDisposable
{
  private readonly SmtpConfig config;
  private sealed class Delivery(MimeMessage message, MailboxAddress sender, IEnumerable<MailboxAddress> recipients) : SmtpSendRequest(message, sender, recipients)
  {
    internal readonly List<string> Accepted = [], Rejected = [];
    public override void OnRecipientAccepted(MailboxAddress mailbox, SmtpResponse response) => Accepted.Add(mailbox.Address);
    public override void OnRecipientNotAccepted(MailboxAddress mailbox, SmtpResponse response) => Rejected.Add(mailbox.Address);
  }
  private readonly string[] secrets;
  private volatile bool disconnected;
  private SmtpSession(SmtpConfig config)
  {
    this.config = config;
    var value = config.Auth?.AccessToken ?? config.Auth?.Pass;
    static string Base64(string s) => Convert.ToBase64String(Encoding.UTF8.GetBytes(s));
    if (string.IsNullOrEmpty(value)) secrets = [];
    else secrets = new[] { value, Base64(value), Base64($"\0{config.Auth!.User}\0{value}"), Base64($"user={config.Auth.User}\u0001auth=Bearer {value}\u0001\u0001") }.OrderByDescending(s => s.Length).ToArray();
  }
  public static SmtpSession ConnectSmtp(SmtpConfig? config)
  {
    if (config == null) throw new SmtpError("invalid-config", "SmtpConfig is required");
    if (string.IsNullOrEmpty(config.Host)) throw new SmtpError("invalid-config", "SmtpConfig.host must be a non-empty string");
    if (config.Port <= 0) throw new SmtpError("invalid-config", "SmtpConfig.port must be a positive number");
    if (config.Auth is { User: null }) throw new SmtpError("invalid-config", "SmtpConfig.auth.user must be a string");
    if (config.Auth is { Pass: null, AccessToken: null }) throw new SmtpError("invalid-config", "SmtpConfig.auth requires either `pass` or `accessToken`");
    return new(config);
  }
  public static JsonObject BuildTransportOptions(SmtpConfig config)
  {
    var options = new JsonObject
    {
      ["host"] = config.Host,
      ["port"] = config.Port,
      ["secure"] = config.Secure,
      ["requireTLS"] = config.RequireTLS,
      ["connectionTimeout"] = config.ConnectionTimeoutMs,
      ["socketTimeout"] = config.SocketTimeoutMs,
      ["greetingTimeout"] = config.GreetingTimeoutMs
    };
    if (config.Auth is { } auth) options["auth"] = auth.AccessToken != null ?
      new JsonObject { ["type"] = "OAuth2", ["user"] = auth.User, ["accessToken"] = auth.AccessToken } :
      new JsonObject { ["user"] = auth.User, ["pass"] = auth.Pass };
    return options;
  }
  private string Clean(string message)
  {
    var marker = secrets.Any(s => "[REDACTED]".Contains(s)) ? "" : "[REDACTED]";
    return secrets.Aggregate(message, (text, s) => text.Replace(s, marker, StringComparison.Ordinal));
  }
  public SmtpError NormalizeError(Exception error, string fallback)
  {
    var status = error is SmtpCommandException command ? (int?)command.StatusCode : (error as SmtpError)?.ResponseCode;
    var message = Clean(error.Message);
    if (error is SmtpError existing) return new(existing.Code, message, status);
    if (error is AuthenticationException || status is 530 or 535) return new("auth-failed", "SMTP authentication failed.", status);
    var code = error switch
    {
      SocketException => "connection-failed",
      OperationCanceledException or TimeoutException => "timeout",
      SslHandshakeException => "tls-required",
      _ when message.Contains("STARTTLS", StringComparison.OrdinalIgnoreCase) => "tls-required",
      _ => fallback
    };
    return new(code, message, status);
  }
  private async Task<T> Run<T>(Func<SmtpClient, Task<T>> action, CancellationToken cancel)
  {
    if (disconnected) throw new SmtpError("disconnected", "SMTP client is disconnected.");
    using var client = new SmtpClient();
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    var fallback = "connection-failed";
    try
    {
      if (config.ConnectionTimeoutMs > 0) timeout.CancelAfter(config.ConnectionTimeoutMs);
      if (config.GreetingTimeoutMs > 0) client.Timeout = config.GreetingTimeoutMs;
      var mode = config.Secure ? SecureSocketOptions.SslOnConnect : config.RequireTLS ? SecureSocketOptions.StartTls : SecureSocketOptions.StartTlsWhenAvailable;
      await client.ConnectAsync(config.Host, config.Port, mode, timeout.Token);
      timeout.CancelAfter(Timeout.Infinite);
      if (config.SocketTimeoutMs > 0) client.Timeout = config.SocketTimeoutMs;
      if (config.Auth is { } auth)
      {
        if (auth.AccessToken != null) await client.AuthenticateAsync(new SaslMechanismOAuth2(auth.User, auth.AccessToken), cancel);
        else await client.AuthenticateAsync(auth.User, auth.Pass!, cancel);
      }
      fallback = "send-failed";
      var result = await action(client);
      await client.DisconnectAsync(true, cancel);
      return result;
    }
    catch (Exception e) when (!cancel.IsCancellationRequested) { throw NormalizeError(e, fallback); }
  }
  public Task Verify(CancellationToken cancel = default) => Run(_ => Task.FromResult(true), cancel);
  public Task SendAsync(Mail mail, CancellationToken cancel = default) => SendMail(new(mail.From, [mail.To], mail.Subject, mail.Text), null, cancel);
  public Task<EmailSendResult> SendMail(EmailMessage message) => SendMail(message, message.Headers?.ToDictionary(p => p.Key, p => new[] { p.Value }));
  public Task<EmailSendResult> SendMail(EmailMessage message, IReadOnlyDictionary<string, string[]>? headers, CancellationToken cancel = default) => Run(async client =>
  {
    var (messageBody, recipients) = await Compose(message, headers, cancel);
    using var mime = messageBody;
    var delivery = new Delivery(mime, mime.From.Mailboxes.Single(), recipients);
    var response = await client.SendAsync(FormatOptions.Default, delivery, cancel);
    return new EmailSendResult(delivery.Accepted.ToArray(), delivery.Rejected.ToArray(), "<" + mime.MessageId + ">", Clean(response.ResponseText));
  }, cancel);
  internal static async Task<(MimeMessage Message, MailboxAddress[] Recipients)> Compose(EmailMessage message, IReadOnlyDictionary<string, string[]>? headers, CancellationToken cancel)
  {
    var mime = new MimeMessage { Subject = message.Subject, MessageId = MimeUtils.GenerateMessageId() };
    static MailboxAddress Box(EmailAddress a) => a.Name == null ? MailboxAddress.Parse(a.Address) : new MailboxAddress(a.Name, a.Address);
    mime.From.Add(Box(message.From));
    mime.To.AddRange(message.To.Select(Box));
    if (message.Cc != null) mime.Cc.AddRange(message.Cc.Select(Box));
    var recipients = mime.To.Concat(mime.Cc).OfType<MailboxAddress>().Concat((message.Bcc ?? []).Select(Box)).DistinctBy(a => a.Address).ToArray();
    if (message.ReplyTo != null) mime.ReplyTo.Add(Box(message.ReplyTo));
    if (headers != null) foreach (var pair in headers)
    {
      if (pair.Key.Equals("bcc", StringComparison.OrdinalIgnoreCase)) continue;
      foreach (var value in pair.Value) mime.Headers.Add(pair.Key, value);
    }
    var builder = new BodyBuilder { TextBody = message.Text, HtmlBody = message.Html };
    foreach (var item in message.Attachments ?? [])
    {
      var content = item.Content switch
      {
        byte[] bytes => bytes,
        string text when item.Encoding == "base64" => Convert.FromBase64String(text),
        string text => Encoding.UTF8.GetBytes(text),
        FileInfo file => await File.ReadAllBytesAsync(file.FullName, cancel),
        ReadOnlyMemory<byte> buffer => buffer.ToArray(),
        _ => throw new ArgumentException("Unsupported attachment content.")
      };
      builder.Attachments.Add(item.Filename, content, ContentType.Parse(item.ContentType ?? MimeTypes.GetMimeType(item.Filename)));
    }
    mime.Body = builder.ToMessageBody();
    return (mime, recipients);
  }
  public void Disconnect() => disconnected = true;
  public void Dispose() => Disconnect();
}
