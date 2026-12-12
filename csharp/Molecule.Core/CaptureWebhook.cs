using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public static class CaptureWebhook
{
  public const string Header = "stripe-signature";
  private static string Digest(string payload, string secret, long seconds) => Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes($"{seconds}.{payload}")));
  public static string Sign(string payload, string secret, long seconds) => $"t={seconds},v1={Digest(payload, secret, seconds)}";
  public static bool Verify(string payload, string header, string secret, long nowSeconds, int tolerance = 300)
  {
    if (string.IsNullOrEmpty(header) || string.IsNullOrEmpty(secret) || string.IsNullOrEmpty(payload)) return false;
    long? time = null;
    var signatures = new List<string>();
    foreach (var field in header.Split(','))
    {
      var pair = field.Split('=', 2, StringSplitOptions.TrimEntries);
      if (pair.Length != 2) continue;
      if (pair[0] == "t") time = long.TryParse(pair[1], CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
      if (pair[0] == "v1") signatures.Add(pair[1]);
    }
    if (time == null || tolerance > 0 && Math.Abs((decimal)nowSeconds - time.Value) > tolerance) return false;
    var expected = Encoding.UTF8.GetBytes(Digest(payload, secret, time.Value));
    return signatures.Any(value => CryptographicOperations.FixedTimeEquals(expected, Encoding.UTF8.GetBytes(value)));
  }
  public static PaymentWebhook? Handle(string payload, string header, string secret, long nowSeconds, int tolerance = 300)
  {
    if (!Verify(payload, header, secret, nowSeconds, tolerance)) return null;
    try
    {
      if (JsonNode.Parse(payload) is not JsonObject node || node["type"]?.GetValueKind() != JsonValueKind.String) return null;
      return Parse(node["type"]!.ToString(), (node["data"] as JsonObject)?["object"] as JsonObject);
    }
    catch (JsonException) { return null; }
  }
  public static PaymentWebhook Parse(string type, JsonObject? data)
  {
    const string prefix = "customer.subscription.";
    if (!type.StartsWith(prefix, StringComparison.Ordinal)) return new(type);
    var action = type[prefix.Length..] switch
    {
      "created" => "created",
      "updated" or "resumed" or "pending_update_applied" => "renewed",
      "deleted" => "canceled",
      "paused" => "paused",
      "pending_update_expired" => "expired",
      "trial_will_end" => "trial_ending",
      _ => type
    };
    var items = (data?["items"] as JsonObject)?["data"] as JsonArray;
    var first = items?.FirstOrDefault() as JsonObject;
    var price = first?["price"] as JsonObject;
    var period = first?["current_period_end"] ?? data?["current_period_end"];
    var status = data?["status"]?.ToString() switch
    {
      "active" or "trialing" or "canceled" or "paused" or "past_due" => data["status"]!.ToString(),
      "incomplete" => "pending",
      "incomplete_expired" => "expired",
      "unpaid" => "past_due",
      _ => "unknown"
    };
    static bool Truthy(JsonNode? n) => n?.GetValueKind() switch
    {
      null or JsonValueKind.Null or JsonValueKind.False => false,
      JsonValueKind.String => n.ToString().Length > 0,
      JsonValueKind.Number => n.Deserialize<double>() != 0,
      _ => true
    };
    var sub = new JsonObject
    {
      ["autoRenews"] = type != prefix + "deleted" && !Truthy(data?["canceled_at"]) && !Truthy(data?["cancel_at_period_end"]),
      ["status"] = status,
      ["isActive"] = Payments.IsActiveStatus(status)
    };
    if (Truthy(data?["customer"])) sub["customerId"] = data!["customer"]!.ToString();
    if (Truthy(price?["product"])) sub["productId"] = price!["product"]!.ToString();
    if (Truthy(price?["id"])) sub["priceId"] = price!["id"]!.ToString();
    if (period?.GetValueKind() == JsonValueKind.Number && period.Deserialize<double>() * 1000 is var ms && ms != 0 && ms >= -62135596800000 && ms <= 253402300799999)
      sub["expiresAt"] = DateTimeOffset.FromUnixTimeMilliseconds((long)ms).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    return new(action, JsonSerializer.SerializeToElement(sub));
  }
}
