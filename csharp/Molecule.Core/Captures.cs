using System.Text.Json;
using System.Text.Json.Serialization;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public abstract class Capture(Activity activity)
{
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  protected static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, Options);
  protected static string Id() => "captured-" + Guid.NewGuid();
  protected static string Now() => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
  protected async Task<T> Record<T>(string type, object recipient, string summary, object payload, Func<string, T> intercept, Func<Task<T>>? deliver, Func<T, bool>? failed = null)
  {
    var id = Guid.NewGuid().ToString();
    try
    {
      var result = deliver == null ? intercept("captured-" + id) : await deliver();
      var status = deliver == null ? "captured" : failed?.Invoke(result) == true ? "failed" : "sent";
      await activity.RecordAsync(new(id, type, status, Now(), recipient, summary, Json(payload), result));
      return result;
    }
    catch (Exception e)
    {
      await activity.RecordAsync(new(id, type, "failed", Now(), recipient, summary, Json(payload), new { error = e.Message }));
      throw;
    }
  }
}
public sealed class SmsCapture(Activity activity, ISmsProvider? real = null) : Capture(activity), ISmsProvider
{
  private static bool Failed(JsonElement result) => result.GetProperty("status").GetString() == "failed";
  public Task<JsonElement> Send(string to, string message, JsonElement? options = null) => Record("sms", to, message, new { to, message, options },
    id => Json(new { id, status = "sent", to }), real == null ? null : () => real.Send(to, message, options), Failed);
  public async Task<JsonElement> SendBulk(JsonElement[] messages)
  {
    var results = new List<JsonElement>();
    foreach (var msg in messages)
    {
      var to = msg.GetProperty("to").GetString()!;
      try { results.Add(await Send(to, msg.GetProperty("message").GetString()!, msg.TryGetProperty("options", out var options) ? options : null)); }
      catch (Exception) { results.Add(Json(new { id = "", status = "failed", to })); }
    }
    var failed = results.Count(Failed);
    return Json(new { results, total = messages.Length, successful = messages.Length - failed, failed });
  }
  public Task<JsonElement> GetStatus(string messageId) => real?.GetStatus(messageId) ?? Task.FromResult(Json(new { id = messageId, status = "sent" }));
}
public sealed class WebhookCapture(Activity activity, IWebhookProvider? real = null) : Capture(activity), IWebhookProvider
{
  public Task<JsonElement> Register(string url, string[] events, JsonElement? options = null) => real?.Register(url, events, options) ?? Task.FromResult(Json(new { id = Id(), url, events, secret = options is { } o && o.TryGetProperty("secret", out var s) ? s.GetString() ?? "" : "", active = true, createdAt = Now() }));
  public Task Unregister(string webhookId) => real?.Unregister(webhookId) ?? Task.CompletedTask;
  private static JsonElement Delivered(string webhookId, string deliveryId) => Json(new { webhookId, deliveryId, status = 200, success = true, duration = 0 });
  public Task<JsonElement[]> Dispatch(string @event, JsonElement payload) => Record<JsonElement[]>("webhook", @event, "Webhook dispatch: " + @event, new { @event, payload }, id => [Delivered(id, Id())], real == null ? null : () => real.Dispatch(@event, payload));
  public Task<JsonElement[]> List() => real?.List() ?? Task.FromResult(Array.Empty<JsonElement>());
  public Task<JsonElement[]> GetDeliveryLog(string webhookId, JsonElement? options = null) => real?.GetDeliveryLog(webhookId, options) ?? Task.FromResult(Array.Empty<JsonElement>());
  public Task<JsonElement> Retry(string deliveryId) => real?.Retry(deliveryId) ?? Task.FromResult(Delivered(Id(), deliveryId));
}
public interface IChannelProvider
{
  string Name { get; }
  Task<JsonElement> SendMessage(JsonElement to, JsonElement message);
  bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body);
  JsonElement ParseInbound(JsonElement payload);
  JsonElement ListSupportedFeatures();
}
public sealed class ChannelCapture(Activity activity, IChannelProvider? real = null) : Capture(activity), IChannelProvider
{
  public string Name => real?.Name ?? "capture";
  public Task<JsonElement> SendMessage(JsonElement to, JsonElement message) => Record("channel", to, message.GetProperty("text").GetString()!, new { to, message }, id => Json(new { messageId = id, deliveredAt = Now() }), real == null ? null : () => real.SendMessage(to, message));
  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body) => real?.VerifyWebhookSignature(headers, body) ?? false;
  public JsonElement ParseInbound(JsonElement payload) => real?.ParseInbound(payload) ?? Json(new { from = "", channel = Name, payload, receivedAt = Now() });
  public JsonElement ListSupportedFeatures() => real?.ListSupportedFeatures() ?? Json(new { text = true, buttons = true, attachments = true, threads = true, signedWebhooks = false });
}

public sealed class ActivityCapture(Activity activity, Bonds bonds, MoleculeLogger logger, IHttpClientFactory clients)
{
  public void Setup(Func<string, string?>? settings = null)
  {
    settings ??= Environment.GetEnvironmentVariable;
    if (string.IsNullOrEmpty(settings("MOLECULE_ACTIVITY_URL"))) return;
    var tee = settings("MOLECULE_ACTIVITY_MODE") == "tee";
    activity.SetSink(new HttpActivity(clients.CreateClient("molecule-http-manual"), logger, settings));
    void Wrap<T>(string category, Func<T?, T> factory) where T : class
    {
      if (bonds.Get<T>(category) is { } existing) bonds.Bond(category, factory(tee ? existing : null));
    }
    Wrap<IEmailTransport>("email", real => new EmailCapture(activity, bonds, real));
    Wrap<ISmsProvider>("sms", real => new SmsCapture(activity, real));
    Wrap<IWebPush>("push-notifications", real => new PushCapture(activity, real));
    Wrap<IWebhookProvider>("webhook", real => new WebhookCapture(activity, real));
    Wrap<IChannelProvider>("channel", real => new ChannelCapture(activity, real));
  }
}
