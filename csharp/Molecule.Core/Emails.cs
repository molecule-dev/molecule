using System.Text.Json;

namespace Molecule.Core;

public sealed record EmailAddress(string Address, string? Name = null)
{
  public static implicit operator EmailAddress(string address) => new(address);
}
public sealed record EmailAttachment(string Filename, object Content, string? ContentType = null, string? Encoding = null, string? Cid = null);
public sealed record EmailMessage(EmailAddress From, EmailAddress[] To, string Subject, string? Text = null,
    string? Html = null, EmailAddress[]? Cc = null, EmailAddress[]? Bcc = null, EmailAddress? ReplyTo = null,
    EmailAttachment[]? Attachments = null, string? SubjectKey = null, string? TextKey = null, string? HtmlKey = null);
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
  private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<Bonds, Dictionary<string, DateTimeOffset>> throttle = new();
  private readonly Dictionary<string, DateTimeOffset> failures = throttle.GetOrCreateValue(bonds);
  private async Task Track(string operation, string errorName)
  {
    try
    {
      if (bonds.Get<IAnalytics>("analytics") is not { } analytics) return;
      var now = (clock ?? TimeProvider.System).GetUtcNow();
      lock (failures)
      {
        if (failures.TryGetValue(operation, out var last) && now - last < TimeSpan.FromSeconds(30)) return;
        failures[operation] = now;
      }
      await analytics.TrackAsync("bond.failure", "", new Dictionary<string, object>
      {
        ["bond"] = "emails-capture",
        ["operation"] = operation,
        ["errorName"] = errorName,
        ["message"] = JsonSerializer.Serialize(new { name = errorName })
      });
    }
    catch (Exception) { /* Telemetry is best effort. Never forward transport exceptions or payloads. */ }
  }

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
