using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed record SmsConfig(string? User, string? Password, string? From);
public abstract class SmsClient(HttpClient client, SmsConfig config) : ISmsProvider
{
  protected readonly SmsConfig Config = config;
  protected abstract string SenderKey { get; }
  protected abstract void Validate();
  protected string From(JsonElement? options)
  {
    Validate();
    var from = options?.Deserialize<JsonObject>()?["from"]?.ToString() ?? Config.From;
    if (string.IsNullOrEmpty(from)) throw new InvalidOperationException($"SMS sender number is required. Set config.defaultFrom, {SenderKey}, or options.from.");
    return from;
  }
  protected async Task<JsonObject> Request(string url, HttpContent? content = null)
  {
    using var req = new HttpRequestMessage(content == null ? HttpMethod.Get : HttpMethod.Post, url) { Content = content };
    req.Headers.Authorization = new("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes(Config.User + ":" + Config.Password)));
    using var response = await client.SendAsync(req);
    var result = await response.Content.ReadFromJsonAsync<JsonObject>();
    if (!response.IsSuccessStatusCode) throw new HttpRequestException(result?["message"]?.ToString() ?? response.ReasonPhrase, null, response.StatusCode);
    return result ?? throw new InvalidDataException("Empty SMS service response.");
  }
  public abstract Task<JsonElement> Send(string to, string message, JsonElement? options = null);
  public abstract Task<JsonElement> GetStatus(string messageId);
  public async Task<JsonElement> SendBulk(JsonElement[] messages)
  {
    List<JsonElement> results = [];
    int failed = 0;
    foreach (var item in messages)
    {
      string to = item.GetProperty("to").GetString()!;
      try
      {
        var result = await Send(to, item.GetProperty("message").GetString()!, item.TryGetProperty("options", out var opts) ? opts : null);
        if (result.GetProperty("status").GetString() == "failed") failed++;
        results.Add(result);
      }
      catch (Exception)
      {
        results.Add(JsonSerializer.SerializeToElement(new { id = "", status = "failed", to }));
        failed++;
      }
    }
    return JsonSerializer.SerializeToElement(new { results, total = messages.Length, successful = messages.Length - failed, failed });
  }
}

public sealed class TwilioSms(HttpClient client, SmsConfig config) : SmsClient(client, config)
{
  protected override string SenderKey => "TWILIO_FROM_NUMBER";
  protected override void Validate()
  {
    if (string.IsNullOrEmpty(Config.User)) throw new InvalidOperationException("Twilio accountSid is required. Set config.accountSid or TWILIO_ACCOUNT_SID.");
    if (string.IsNullOrEmpty(Config.Password)) throw new InvalidOperationException("Twilio authToken is required. Set config.authToken or TWILIO_AUTH_TOKEN.");
  }
  string Endpoint => "https://api.twilio.com/2010-04-01/Accounts/" + Uri.EscapeDataString(Config.User!) + "/Messages";
  public static string Status(string? status) => status switch
  {
    "sending" or "sent" => "sent",
    "delivered" or "read" => "delivered",
    "failed" or "undelivered" or "canceled" => "failed",
    _ => "queued"
  };
  public override async Task<JsonElement> Send(string to, string message, JsonElement? options = null)
  {
    Dictionary<string, string> data = new() { { "To", to }, { "From", From(options) }, { "Body", message } };
    var opts = options?.Deserialize<JsonObject>();
    if (opts?["scheduledAt"]?.ToString() is { Length: > 0 } when)
    {
      data["SendAt"] = DateTimeOffset.Parse(when, System.Globalization.CultureInfo.InvariantCulture).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'");
      data["ScheduleType"] = "fixed";
    }
    if (opts?["callbackUrl"]?.ToString() is { Length: > 0 } callback) data["StatusCallback"] = callback;
    var result = await Request(Endpoint + ".json", new FormUrlEncodedContent(data));
    return JsonSerializer.SerializeToElement(new { id = result["sid"], status = Status(result["status"]?.ToString()), to = result["to"] });
  }
  public override async Task<JsonElement> GetStatus(string messageId)
  {
    Validate();
    var result = await Request(Endpoint + "/" + Uri.EscapeDataString(messageId) + ".json");
    var status = Status(result["status"]?.ToString());
    var data = new JsonObject { ["id"] = result["sid"]?.DeepClone(), ["status"] = status };
    if (status == "delivered" && result["date_updated"]?.ToString() is { Length: > 0 } date) data["deliveredAt"] = DateTimeOffset.Parse(date, System.Globalization.CultureInfo.InvariantCulture).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    if (result["error_message"]?.ToString() is { Length: > 0 } error) data["error"] = error;
    return JsonSerializer.SerializeToElement(data);
  }
}
public sealed class VonageSms(HttpClient client, SmsConfig config) : SmsClient(client, config)
{
  protected override string SenderKey => "VONAGE_FROM_NUMBER";
  protected override void Validate()
  {
    if (string.IsNullOrEmpty(Config.User)) throw new InvalidOperationException("Vonage apiKey is required. Set config.apiKey or VONAGE_API_KEY.");
    if (string.IsNullOrEmpty(Config.Password)) throw new InvalidOperationException("Vonage apiSecret is required. Set config.apiSecret or VONAGE_API_SECRET.");
  }
  public override async Task<JsonElement> Send(string to, string message, JsonElement? options = null)
  {
    var from = From(options);
    var opts = options?.Deserialize<JsonObject>();
    if (opts?["scheduledAt"]?.ToString() is { Length: > 0 }) throw new InvalidOperationException("Vonage SMS API does not support scheduled sending. Use a job scheduler to delay dispatch.");
    var data = new JsonObject { ["to"] = to, ["from"] = from, ["text"] = message };
    if (opts?["callbackUrl"]?.ToString() is { Length: > 0 } callback) { data["callback"] = callback; data["status-report-req"] = true; }
    var content = JsonContent.Create(data);
    content.Headers.ContentType = new("application/json");
    var response = await Request("https://rest.nexmo.com/sms/json", content);
    var messages = response["messages"]!.AsArray();
    var first = messages[0]!;
    if (messages.Any(msg => msg?["status"]?.ToString() != "0"))
    {
      if ((first["errorText"] ?? first["error-text"])?.ToString() is { Length: > 0 } reason) throw new InvalidOperationException($"Vonage rejected the SMS to {to}: {reason}");
      throw new InvalidOperationException("SMS request failed");
    }
    return JsonSerializer.SerializeToElement(new { id = (first["messageId"] ?? first["message-id"])?.ToString() ?? "", status = "queued", to = first["to"]?.ToString() ?? to });
  }
  public override Task<JsonElement> GetStatus(string messageId) => throw new InvalidOperationException("Vonage SMS API does not support message status polling. Use the callbackUrl option to receive delivery receipts via webhook.");
}
