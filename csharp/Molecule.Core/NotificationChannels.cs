using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Molecule.Core;

public abstract class NotificationChannel(HttpClient http, string? url, int timeoutMs) : INotificationsProvider
{
  protected static readonly JsonSerializerOptions Settings = new(JsonSerializerDefaults.Web)
  {
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };
  public abstract string Name { get; }
  protected abstract byte[] Payload(Notification notification);
  protected virtual void Sign(HttpRequestMessage request, byte[] payload) { }
  public async Task<NotificationResult> Send(Notification notification)
  {
    if (string.IsNullOrEmpty(url)) return new(false, Name == "slack" ? "Slack webhook URL not configured." : "Webhook URL not configured.");
    var bytes = Payload(notification);
    try
    {
      using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new ByteArrayContent(bytes) };
      request.Content.Headers.ContentType = new("application/json");
      Sign(request, bytes);
      using var timer = new CancellationTokenSource(Math.Max(timeoutMs, 0));
      using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timer.Token);
      var label = Name == "slack" ? "Slack" : "Webhook";
      return response.IsSuccessStatusCode ? new(true) : new(false, $"{label} returned HTTP {(int)response.StatusCode}");
    }
    catch (OperationCanceledException) { return new(false, "This operation was aborted"); }
    catch (Exception error) { return new(false, error.Message); }
  }
}
public sealed class SlackNotifications(HttpClient http, string? webhookUrl, int timeoutMs = 10000) : NotificationChannel(http, webhookUrl, timeoutMs)
{
  public override string Name => "slack";
  protected override byte[] Payload(Notification notification) => JsonSerializer.SerializeToUtf8Bytes(new { text = $"*{notification.Subject}*\n{notification.Body}" }, Settings);
}
public sealed class WebhookNotifications(HttpClient http, string? url, string? secret = null, int timeoutMs = 10000, TimeProvider? clock = null) : NotificationChannel(http, url, timeoutMs)
{
  public override string Name => "webhook";
  protected override byte[] Payload(Notification notification) => JsonSerializer.SerializeToUtf8Bytes(new
  {
    notification.Subject,
    notification.Body,
    timestamp = (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture),
    notification.Metadata
  }, Settings);
  protected override void Sign(HttpRequestMessage request, byte[] payload)
  {
    if (string.IsNullOrEmpty(secret)) return;
    var digest = HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), payload);
    request.Headers.Add("X-Signature-256", "sha256=" + Convert.ToHexStringLower(digest));
  }
}
