using System.Text.Json;
namespace Molecule.Core;

public sealed record PushResult(JsonElement Subscription, JsonElement? Result = null, Exception? Error = null);
public sealed record DevicePushResult(JsonElement Target, string Platform, JsonElement? Result = null, Exception? Error = null);
public interface IWebPush
{
  void Configure(JsonElement? config = null);
  Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null);
  Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null);
  JsonElement GenerateVapidKeys();
  string? GetPublicKey();
  Task<string?> FetchPublicKey() => Task.FromResult(GetPublicKey());
}
public interface INativePush
{
  Task<JsonElement> Send(string token, JsonElement payload, JsonElement? options = null);
}
public sealed class PushCapture(Activity activity, IWebPush? real = null, Func<string?>? publicKey = null) : Capture(activity), IWebPush
{
  public void Configure(JsonElement? config = null) => real?.Configure(config);
  public Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null) =>
     Record("push", subscription.GetProperty("endpoint").GetString()!, payload.GetProperty("title").GetString()!, new { subscription, payload, options },
       _ => Json(new { statusCode = 201, headers = new { }, body = "" }), real == null ? null : () => real.Send(subscription, payload, options));
  public async Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null)
  {
    var results = new List<PushResult>();
    foreach (var subscription in subscriptions)
    {
      try { results.Add(new(subscription, await Send(subscription, payload, options))); }
      catch (Exception error) { results.Add(new(subscription, Error: error)); }
    }
    return [.. results];
  }
  public JsonElement GenerateVapidKeys() => real?.GenerateVapidKeys() ?? throw new InvalidOperationException("api-push-capture (intercept-only mode) cannot generate VAPID keys — there is no real push transport behind it. Wrap a real provider instead (createPushCaptureProvider(realProvider)), or generate keys once with web-push's generateVapidKeys() and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY.");
  public string? GetPublicKey() => real?.GetPublicKey() ?? (publicKey == null ? Environment.GetEnvironmentVariable("VAPID_PUBLIC_KEY") : publicKey());
  public Task<string?> FetchPublicKey() => real?.FetchPublicKey() ?? Task.FromResult(GetPublicKey());
}

public sealed class PushNotifications(Bonds bonds) : IWebPush
{
  private const string Category = "push-notifications";
  public void SetProvider(IWebPush provider) => bonds.Bond(Category, provider);
  public IWebPush? GetProvider() => bonds.Get<IWebPush>(Category);
  public bool HasProvider() => bonds.IsBonded(Category);
  public IWebPush RequireProvider() => GetProvider() ?? throw new InvalidOperationException("No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push).");
  public void SetNativeProvider(string platform, INativePush provider) => bonds.Bond(Category, provider, platform);
  public INativePush? GetNativeProvider(string platform) => bonds.Get<INativePush>(Category, platform);
  public bool HasNativeProvider(string platform) => bonds.IsBonded(Category, platform);
  public INativePush RequireNativeProvider(string platform) => GetNativeProvider(platform) ?? throw new InvalidOperationException($"No native push notification provider bonded for platform '{platform}'. Call setNativeProvider('{platform}', provider) (e.g. @molecule/api-push-notifications-fcm).");
  public void Configure(JsonElement? config = null) => RequireProvider().Configure(config);
  public Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null) => RequireProvider().Send(subscription, payload, options);
  public Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null) => RequireProvider().SendMany(subscriptions, payload, options);
  public JsonElement GenerateVapidKeys() => RequireProvider().GenerateVapidKeys();
  public string? GetPublicKey() => RequireProvider().GetPublicKey();
  public Task<string?> FetchPublicKey() => RequireProvider().FetchPublicKey();
  private static JsonElement Field(JsonElement obj, string key) => obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var value) ? value : default;
  private static string? Text(JsonElement obj, string key) => Field(obj, key) is { ValueKind: JsonValueKind.String } value ? value.GetString() : null;
  private static bool IsWeb(JsonElement s) => Text(s, "endpoint") is { Length: > 0 } && Text(Field(s, "keys"), "auth") != null && Text(Field(s, "keys"), "p256dh") != null;
  public static string? ExtractNativeToken(JsonElement s)
  {
    foreach (var token in new[] { s.ValueKind == JsonValueKind.String ? s.GetString() : null, Text(s, "registrationId"), Text(s, "token") })
      if (!string.IsNullOrWhiteSpace(token)) return token.Trim();
    return null;
  }
  public static string ResolveDevicePlatform(JsonElement target)
  {
    var platform = Text(target, "pushPlatform")?.ToLowerInvariant();
    if (platform is "web" or "fcm" or "apn") return platform;
    var s = Field(target, "pushSubscription");
    if (IsWeb(s)) return "web";
    if (Text(s, "registrationType")?.ToUpperInvariant() == "FCM") return "fcm";
    return Text(s, "registrationId") == null ? "web" : "apn";
  }
  public async Task<JsonElement> SendToDevice(JsonElement target, JsonElement payload, JsonElement? options = null)
  {
    var platform = ResolveDevicePlatform(target);
    var subscription = Field(target, "pushSubscription");
    if (platform == "web")
    {
      if (!IsWeb(subscription)) throw new InvalidOperationException("Invalid Web Push subscription: expected { endpoint, keys: { p256dh, auth } }.");
      return await Send(subscription, payload, options);
    }
    var token = ExtractNativeToken(subscription) ?? throw new InvalidOperationException($"Invalid {platform.ToUpperInvariant()} push subscription: expected a non-empty registrationId or token string.");
    return await RequireNativeProvider(platform).Send(token, payload, options);
  }
  public Task<DevicePushResult[]> SendToDevices(JsonElement[] targets, JsonElement payload, JsonElement? options = null) => Task.WhenAll(targets.Select(async target =>
  {
    var platform = ResolveDevicePlatform(target);
    try { return new DevicePushResult(target, platform, await SendToDevice(target, payload, options)); }
    catch (Exception e) { return new DevicePushResult(target, platform, Error: e); }
  }));
}
