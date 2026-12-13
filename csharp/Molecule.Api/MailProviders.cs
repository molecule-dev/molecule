using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Molecule.Core;

namespace Molecule.Api;

public abstract class HttpEmail : IEmailTransport
{
  private static readonly Secrets DefaultSecrets = new(new Bonds([]), new InstalledBonds(["@molecule/api-emails-mailgun", "@molecule/api-emails-sendgrid"]));

  public async Task SendAsync(Mail mail, CancellationToken cancel = default) =>
    await Deliver(new(mail.From, [mail.To], mail.Subject, mail.Text), cancel);
  public Task<EmailSendResult> SendMail(EmailMessage message) => Deliver(message, default);
  protected abstract Task<EmailSendResult> Deliver(EmailMessage message, CancellationToken cancel);

  protected static ConfigNotConfiguredException NotConfigured(Secrets? secrets, string key, string capability) =>
    secrets?.GetSecretDefinition(key) != null ? secrets.ConfigNotConfiguredError(key, capability) : DefaultSecrets.ConfigNotConfiguredError(key, capability);

  protected static void Validate(EmailMessage message, bool checkMissingAddress = false)
  {
    static bool Multi(string? value) => value?.IndexOfAny(['\r', '\n']) >= 0;
    if (Multi(message.Subject)) throw new ArgumentException("Email subjects must fit on one line");
    if (checkMissingAddress)
    {
      if (message.From is null || string.IsNullOrEmpty(message.From.Address)) throw new ArgumentException("Missing email address");
      if (message.To is null || message.To.Length == 0 || message.To.Any(a => a is null || string.IsNullOrEmpty(a.Address)))
        throw new ArgumentException("Missing email address");
      if (message.Cc?.Any(a => a is null || string.IsNullOrEmpty(a.Address)) == true) throw new ArgumentException("Missing email address");
      if (message.Bcc?.Any(a => a is null || string.IsNullOrEmpty(a.Address)) == true) throw new ArgumentException("Missing email address");
      if (message.ReplyTo is not null && string.IsNullOrEmpty(message.ReplyTo.Address)) throw new ArgumentException("Missing email address");
    }
    foreach (var item in (message.To ?? []).Concat(message.Cc ?? []).Concat(message.Bcc ?? []).Append(message.From).Append(message.ReplyTo))
      if (Multi(item?.Address) || Multi(item?.Name)) throw new ArgumentException("Email addresses must fit on one line");
  }
  protected static byte[] Bytes(EmailAttachment attachment) => attachment.Content switch
  {
    byte[] data => data,
    ReadOnlyMemory<byte> memory => memory.ToArray(),
    string text => attachment.Encoding?.ToLowerInvariant() switch
    {
      "base64" => Convert.FromBase64String(text),
      "hex" => Convert.FromHexString(text),
      "binary" or "latin1" => Encoding.Latin1.GetBytes(text),
      "utf16le" or "ucs2" => Encoding.Unicode.GetBytes(text),
      null or "" or "utf-8" or "utf8" => Encoding.UTF8.GetBytes(text),
      var name => Encoding.GetEncoding(name).GetBytes(text)
    },
    _ => throw new NotSupportedException("Stream attachments are not supported by the SendGrid provider")
  };
}

public sealed class SendGrid(HttpClient http, IConfiguration config, Secrets? secrets = null, AnalyticsApi? analytics = null) : HttpEmail
{
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  protected override async Task<EmailSendResult> Deliver(EmailMessage mail, CancellationToken cancel)
  {
    try
    {
      var key = config["SENDGRID_API_KEY"];
      if (string.IsNullOrEmpty(key)) throw NotConfigured(secrets, "SENDGRID_API_KEY", "email sending");
      Validate(mail);
      List<object> content = [];
      if (!string.IsNullOrEmpty(mail.Text)) content.Add(new { type = "text/plain", value = mail.Text });
      if (!string.IsNullOrEmpty(mail.Html)) content.Add(new { type = "text/html", value = mail.Html });
      if (content.Count == 0) throw new ArgumentException("SendGrid messages require text or HTML content");
      static object Address(EmailAddress a) => new { email = a.Address, name = a.Name };
      var host = (config["SENDGRID_BASE_URL"] ?? "https://api.sendgrid.com").TrimEnd('/');
      var targetUri = new Uri(host + "/v3/mail/send", UriKind.Absolute);
      using var request = new HttpRequestMessage(HttpMethod.Post, targetUri);
      request.Headers.Authorization = new("Bearer", key);
      request.Content = JsonContent.Create(new
      {
        personalizations = new[] { new { to = mail.To.Select(Address), cc = mail.Cc?.Select(Address), bcc = mail.Bcc?.Select(Address) } },
        from = Address(mail.From),
        subject = mail.Subject,
        content,
        reply_to = mail.ReplyTo == null ? null : Address(mail.ReplyTo),
        attachments = mail.Attachments is { Length: > 0 } ? mail.Attachments.Select(a => new
        {
          content = Convert.ToBase64String(Bytes(a)),
          filename = a.Filename,
          type = a.ContentType,
          disposition = string.IsNullOrEmpty(a.Cid) ? "attachment" : "inline",
          contentId = a.Cid
        }).ToArray() : null,
        mail_settings = config["SENDGRID_TEST_MODE"] == "true" ? new { sandbox_mode = new { enable = true } } : null
      }, options: Options);
      using var response = await http.SendAsync(request, cancel);
      var status = (int)response.StatusCode;
      if (status is >= 300 and < 400)
        throw new HttpRequestException($"Request failed with status code {status}", null, response.StatusCode);
      if (response.RequestMessage?.RequestUri is { } finalUri && finalUri != targetUri)
        throw new HttpRequestException("SendGrid request was redirected.", null, HttpStatusCode.Found);
      response.EnsureSuccessStatusCode();
      return new(mail.To.Select(a => a.Address).ToArray(), [], response.Headers.TryGetValues("x-message-id", out var ids) ? ids.FirstOrDefault() : null,
        status.ToString(CultureInfo.InvariantCulture));
    }
    catch (Exception e) when (!cancel.IsCancellationRequested)
    {
      var status = e is HttpRequestException { StatusCode: { } code } ? (int)code : 0;
      var name = status is >= 400 and < 600 ? $"SendGridHttp{status}" : "SendGridError";
      if (analytics != null) await analytics.TrackBondFailure("emails-sendgrid", "send", new { name });
      throw;
    }
  }
}

public sealed class Mailgun(HttpClient http, IConfiguration config, Secrets? secrets = null, AnalyticsApi? analytics = null) : HttpEmail
{
  private sealed class MailgunHttpException(HttpStatusCode statusCode, string body)
    : HttpRequestException($"Response status code does not indicate success: {(int)statusCode} ({statusCode}).", null, statusCode)
  {
    public string Body => body;
  }

  protected override async Task<EmailSendResult> Deliver(EmailMessage mail, CancellationToken cancel)
  {
    var rawDomain = config["MAILGUN_DOMAIN"] ?? "";
    bool test = config["MAILGUN_TEST_MODE"] == "true" ||
      (rawDomain.StartsWith("sandbox", StringComparison.OrdinalIgnoreCase) && rawDomain.EndsWith(".mailgun.org", StringComparison.OrdinalIgnoreCase));
    Dictionary<string, string> fields;
    string[] accepted;
    try
    {
      Validate(mail, checkMissingAddress: true);
      static string Format(EmailAddress a)
      {
        if (string.IsNullOrEmpty(a.Name)) return a.Address;
        if (a.Name.All(c => char.IsAsciiLetterOrDigit(c) || c is ' ' or '-' or '_')) return $"{a.Name} <{a.Address}>";
        return new MimeKit.MailboxAddress(a.Name, a.Address).ToString(MimeKit.FormatOptions.Default, true);
      }
      static string List(EmailAddress[] items) => string.Join(",", items.Select(Format));
      fields = new Dictionary<string, string> { { "from", Format(mail.From) }, { "to", List(mail.To) }, { "subject", mail.Subject } };
      if (mail.Cc != null) fields["cc"] = List(mail.Cc);
      if (mail.Bcc != null) fields["bcc"] = List(mail.Bcc);
      if (mail.ReplyTo != null) fields["h:Reply-To"] = Format(mail.ReplyTo);
      if (mail.Text != null) fields["text"] = mail.Text;
      if (mail.Html != null) fields["html"] = mail.Html;
      if (test) fields["o:testmode"] = "yes";
      accepted = mail.To.Concat(mail.Cc ?? []).Concat(mail.Bcc ?? []).Select(a => a.Address).ToArray();
    }
    catch (Exception)
    {
      if (analytics != null) await analytics.TrackBondFailure("emails-mailgun", "prepare", new { name = "EmailMessageError" });
      throw;
    }

    string? domain = null;
    try
    {
      var apiKey = config["MAILGUN_API_KEY"];
      if (string.IsNullOrEmpty(apiKey)) throw NotConfigured(secrets, "MAILGUN_API_KEY", "email sending");
      domain = config["MAILGUN_DOMAIN"];
      if (string.IsNullOrEmpty(domain)) throw NotConfigured(secrets, "MAILGUN_DOMAIN", "email sending");
      var host = (config["MAILGUN_API_HOST"] ?? "https://api.mailgun.net").TrimEnd('/');
      if (!host.Contains("://")) host = "https://" + host;
      if (!Uri.TryCreate(host, UriKind.Absolute, out var endpoint) || endpoint.Scheme is not ("http" or "https"))
        throw new ArgumentException("MAILGUN_API_HOST must be an HTTP or HTTPS endpoint");
      using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(endpoint, $"/v3/{Uri.EscapeDataString(domain)}/messages"));
      request.Headers.Authorization = new("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes("api:" + apiKey)));
      var form = new MultipartFormDataContent();
      request.Content = form;
      foreach (var (name, value) in fields) form.Add(new StringContent(value), name);
      if (mail.Attachments is { Length: > 0 } attachments)
      {
        foreach (var a in attachments)
        {
          HttpContent file = a.Content is Stream stream ? new StreamContent(stream) : new ByteArrayContent(Bytes(a));
          if (a.ContentType != null) file.Headers.ContentType = new(a.ContentType);
          var inline = !string.IsNullOrEmpty(a.Cid);
          form.Add(file, inline ? "inline" : "attachment", inline ? a.Cid! : a.Filename);
        }
      }
      using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
      timeout.CancelAfter(int.TryParse(config["MAILGUN_TIMEOUT_MS"], out int ms) && ms > 0 ? ms : 10000);
      using var response = await http.SendAsync(request, timeout.Token);
      if (!response.IsSuccessStatusCode)
      {
        var errorBody = await response.Content.ReadAsStringAsync(timeout.Token);
        throw new MailgunHttpException(response.StatusCode, errorBody);
      }
      var result = await response.Content.ReadFromJsonAsync<JsonElement>(timeout.Token);
      string? Field(string key) => result.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
      return new(accepted, [], Field("messageId") ?? Field("id"), Field("response") ?? Field("message"));
    }
    catch (Exception e) when (!cancel.IsCancellationRequested)
    {
      var status = e is HttpRequestException { StatusCode: { } code } ? (int)code : 0;
      var name = status is >= 300 and < 600 ? $"MailgunHttp{status}" : "MailgunError";
      if (analytics != null) await analytics.TrackBondFailure("emails-mailgun", "send", new { name });
      if (test && e is MailgunHttpException { StatusCode: HttpStatusCode.Forbidden } mgErr && mgErr.Body.Contains("sandbox", StringComparison.OrdinalIgnoreCase))
        return new(accepted, [], $"<sandbox-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{Guid.NewGuid().ToString("N")[..8]}@{domain ?? "mailgun.test"}>", "sandbox-test-mode");
      throw;
    }
  }
}
