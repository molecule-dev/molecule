namespace Molecule.Core;

public sealed record EmailAddress(string Address, string? Name = null)
{
  public static implicit operator EmailAddress(string address) => new(address);
}
public sealed record EmailAttachment(
  string Filename,
  object Content,
  string? ContentType = null,
  string? Encoding = null,
  string? Cid = null,
  [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? Path = null)
{
  public static EmailAttachment FromPath(string filename, string path, string? contentType = null, string? cid = null) =>
    new(filename, "", contentType, null, cid, path);
}
public sealed record EmailMessage(EmailAddress From, EmailAddress[] To, string Subject, string? Text = null,
    string? Html = null, EmailAddress[]? Cc = null, EmailAddress[]? Bcc = null, EmailAddress? ReplyTo = null,
    EmailAttachment[]? Attachments = null, string? SubjectKey = null, string? TextKey = null, string? HtmlKey = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] IReadOnlyDictionary<string, string>? Headers = null,
    [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] IReadOnlyDictionary<string, string[]>? MultiHeaders = null);
public sealed record EmailSendResult(string[] Accepted, string[] Rejected, string? MessageId = null, string? Response = null);
public sealed class Emails(Bonds bonds)
{
  private readonly ProviderAccess<IEmailTransport> access = new(bonds, "email", "Email transport not configured. Call setTransport() first.");
  public void SetTransport(IEmailTransport transport) => access.SetProvider(transport);
  public bool HasTransport() => access.HasProvider();
  public IEmailTransport GetTransport() => access.RequireProvider();
  public async Task<EmailSendResult> SendMail(EmailMessage message) => await GetTransport().SendMail(message);
}

public sealed class EmailCapture(Activity activity, Bonds bonds, IEmailTransport? transport = null, TimeProvider? clock = null) : IEmailTransport
{
  private readonly AnalyticsApi analytics = new(bonds, clock);
  private Task Track(string operation, string errorName) =>
    analytics.TrackBondFailure("emails-capture", operation, new { name = errorName });

  public async Task SendAsync(Mail mail, CancellationToken cancel = default)
  {
    cancel.ThrowIfCancellationRequested();
    await SendMail(new(mail.From, [mail.To], mail.Subject, mail.Text));
  }

  public async Task<EmailSendResult> SendMail(EmailMessage message)
  {
    var accepted = message.To.Select(a => a.Address).ToArray();
    var id = Guid.NewGuid().ToString();
    async Task Record(string status, object result)
    {
      try
      {
        if (activity.GetSink() is { } sink)
          await sink.RecordAsync(new(id, "email", status, (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture),
              accepted.FirstOrDefault(), message.Subject, message, result));
      }
      catch (Exception) { _ = Track("record", "ActivitySinkError"); }
    }
    if (transport == null)
    {
      var captured = new EmailSendResult(accepted, [], "captured-" + id);
      await Record("captured", captured);
      return captured;
    }
    try
    {
      var delivered = await transport.SendMail(message);
      await Record("sent", delivered);
      return delivered;
    }
    catch (Exception)
    {
      _ = Track("send", "EmailDeliveryError");
      await Record("failed", new { error = "Email delivery failed" });
      throw;
    }
  }
}
