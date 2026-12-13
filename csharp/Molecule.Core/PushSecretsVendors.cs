using System.Buffers.Binary;
using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

public sealed class VaultAccessDeniedException(string message) : Exception(message);

public sealed record MoleculeSecretsOptions(
  string? Token = null,
  string? AppId = null,
  string? VaultUrl = null,
  int? CacheTtl = null,
  bool? StaleWhileError = null);

public sealed class MoleculeSecrets : ISecrets
{
  public const string DefaultVaultUrl = "https://api.molecule.dev/v1/vault";
  private const int CacheLimit = 1024;
  private const int RequestTimeoutMs = 10_000;

  private sealed record CacheEntry(string? Value, long CachedAt);

  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly Action<string, string?> writeEnv;
  private readonly string? token;
  private readonly string? appId;
  private readonly string vaultUrl;
  private readonly int cacheTtl;
  private readonly bool staleWhileError;
  private readonly ILogSink? logger;
  private readonly AnalyticsApi? analytics;
  private readonly TimeProvider clock;
  private readonly Translation? translation;
  private readonly ITranslator? translator;
  private readonly Lock gate = new();

  private OrderedDictionary<string, CacheEntry> cache = new(StringComparer.Ordinal);
  private VaultAccessDeniedException? lastDenial;
  private bool accessDenied;

  public string Name => "molecule";

  public MoleculeSecrets(
    HttpClient http,
    IConfiguration? config = null,
    MoleculeSecretsOptions? options = null,
    ILogSink? logger = null,
    AnalyticsApi? analytics = null,
    TimeProvider? clock = null,
    Translation? translation = null,
    ITranslator? translator = null,
    Func<string, string?>? env = null,
    Action<string, string?>? setEnv = null)
  {
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    writeEnv = setEnv ?? ((k, v) => Environment.SetEnvironmentVariable(k, v));
    token = options?.Token ?? readEnv("MOLECULE_VAULT_TOKEN");
    appId = options?.AppId ?? readEnv("MOLECULE_APP_ID");
    vaultUrl = options?.VaultUrl ?? readEnv("MOLECULE_VAULT_URL") ?? DefaultVaultUrl;
    cacheTtl = options?.CacheTtl ?? 60_000;
    staleWhileError = options?.StaleWhileError ?? true;
    this.logger = logger;
    this.analytics = analytics;
    this.clock = clock ?? TimeProvider.System;
    this.translation = translation;
    this.translator = translator;
  }

  private long NowMs => clock.GetUtcNow().ToUnixTimeMilliseconds();

  private string Translate(string key, IReadOnlyDictionary<string, string>? values, string defaultValue)
  {
    if (translator != null) return translator.T(key, values, defaultValue);
    if (translation != null) return translation.T(key, values, defaultValue);
    return values == null ? defaultValue : SimpleTranslator.Interpolate(defaultValue, values);
  }

  private Exception Failure(string operation, string message)
  {
    var error = new InvalidOperationException(message);
    _ = analytics?.TrackBondFailure("secrets-molecule", operation, error);
    return error;
  }

  private static string UrlSearchParamEncode(string value) =>
    Uri.EscapeDataString(value).Replace("%20", "+").Replace("~", "%7E").Replace("%2A", "*");

  private async Task<HttpResponseMessage> RequestAsync(
    string operation,
    string endpoint,
    HttpMethod method,
    string? jsonBody,
    CancellationToken cancel)
  {
    VaultAccessDeniedException? observedDenial;
    lock (gate) observedDenial = lastDenial;

    if (string.IsNullOrEmpty(token))
    {
      throw Failure(
        operation,
        Translate(
          "secrets.molecule.error.tokenNotConfigured",
          null,
          "Molecule vault token not configured. Set MOLECULE_VAULT_TOKEN or pass token option."));
    }

    using var req = new HttpRequestMessage(method, endpoint);
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
    if (!string.IsNullOrEmpty(appId)) req.Headers.TryAddWithoutValidation("X-Molecule-App-Id", appId);
    if (jsonBody != null)
    {
      req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
    }

    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
    timeout.CancelAfter(RequestTimeoutMs);

    HttpResponseMessage response;
    try
    {
      response = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
    }
    catch (Exception) when (!cancel.IsCancellationRequested)
    {
      throw Failure(operation, "Molecule vault network request failed.");
    }

    var status = (int)response.StatusCode;
    if (status is >= 300 and < 400)
    {
      response.Dispose();
      throw Failure(operation, "Molecule vault network request failed.");
    }

    if (!response.IsSuccessStatusCode)
    {
      response.Dispose();
      var message = Translate(
        "secrets.molecule.error.vaultError",
        new Dictionary<string, string> { ["status"] = status.ToString(CultureInfo.InvariantCulture), ["error"] = "" },
        "Molecule vault error: {{status}}");
      if (status is 401 or 403)
      {
        var denial = new VaultAccessDeniedException(message);
        lock (gate)
        {
          lastDenial = denial;
          accessDenied = true;
          cache = new(StringComparer.Ordinal);
        }
        _ = analytics?.TrackBondFailure("secrets-molecule", operation, denial);
        throw denial;
      }
      throw Failure(operation, message);
    }

    lock (gate)
    {
      if (!ReferenceEquals(lastDenial, observedDenial))
      {
        response.Dispose();
        throw lastDenial!;
      }
      accessDenied = false;
    }
    return response;
  }

  private async Task<Dictionary<string, string?>> FetchSecretsAsync(string[] keys, string operation, CancellationToken cancel)
  {
    var result = new Dictionary<string, string?>(StringComparer.Ordinal);
    if (keys.Length == 0) return result;

    var now = NowMs;
    OrderedDictionary<string, CacheEntry> readCache;
    VaultAccessDeniedException? observedDenial;
    lock (gate)
    {
      readCache = cache;
      observedDenial = lastDenial;
      var allFresh = keys.All(k => readCache.TryGetValue(k, out var entry) && now - entry.CachedAt < cacheTtl);
      if (allFresh)
      {
        foreach (var key in keys) result[key] = readCache[key].Value;
        return result;
      }
    }

    try
    {
      var query = "keys=" + UrlSearchParamEncode(string.Join(",", keys));
      using var response = await RequestAsync(operation, $"{vaultUrl}/secrets?{query}", HttpMethod.Get, null, cancel);
      var text = await response.Content.ReadAsStringAsync(cancel);
      JsonNode? data;
      try
      {
        data = JsonNode.Parse(text);
      }
      catch (JsonException)
      {
        throw Failure(operation, "Molecule vault returned invalid JSON.");
      }

      if (data is not JsonObject obj)
        throw Failure(operation, "Molecule vault returned an invalid secret map.");

      foreach (var key in keys)
      {
        if (!obj.TryGetPropertyValue(key, out var node))
        {
          result[key] = null;
          continue;
        }
        if (node == null || node.GetValueKind() != JsonValueKind.String)
          throw Failure(operation, "Molecule vault returned an invalid secret value.");
        result[key] = node.GetValue<string>();
      }

      lock (gate)
      {
        foreach (var (key, value) in result)
        {
          readCache.Remove(key);
          readCache[key] = new CacheEntry(value, now);
          if (readCache.Count > CacheLimit) readCache.RemoveAt(0);
        }
        if (!ReferenceEquals(lastDenial, observedDenial)) throw lastDenial!;
      }
      return result;
    }
    catch (Exception error)
    {
      lock (gate)
      {
        if (!ReferenceEquals(lastDenial, observedDenial) || accessDenied)
          throw lastDenial!;
        if (staleWhileError && keys.Any(k => cache.ContainsKey(k)))
        {
          logger?.Write(Severity.Warn, "Molecule vault fetch failed, serving stale cache:", error.Message);
          foreach (var key in keys)
          {
            result[key] = cache.TryGetValue(key, out var entry) ? entry.Value : readEnv(key);
          }
          return result;
        }
      }
      throw;
    }
  }

  private async Task UpdateAsync(string operation, string key, HttpMethod method, string? jsonBody, CancellationToken cancel)
  {
    if (string.IsNullOrEmpty(key) || key is "." or "..")
      throw new ArgumentException("Invalid vault secret key.");
    using var response = await RequestAsync(operation, $"{vaultUrl}/secrets/{EmailVendorHelpers.EncodeUriComponent(key)}", method, jsonBody, cancel);
    lock (gate) cache = new(StringComparer.Ordinal);
  }

  public async Task<string?> GetAsync(string name, CancellationToken cancel = default)
  {
    try
    {
      var secrets = await FetchSecretsAsync([name], "get", cancel);
      return secrets.GetValueOrDefault(name);
    }
    catch (VaultAccessDeniedException)
    {
      throw;
    }
    catch (Exception error)
    {
      logger?.Write(Severity.Warn, "Molecule vault get() failed, falling back to process.env:", error.Message);
      return readEnv(name);
    }
  }

  public async Task<Dictionary<string, string?>> GetManyAsync(string[] keys, CancellationToken cancel = default)
  {
    try
    {
      return await FetchSecretsAsync(keys, "getMany", cancel);
    }
    catch (VaultAccessDeniedException)
    {
      throw;
    }
    catch (Exception error)
    {
      logger?.Write(Severity.Warn, "Molecule vault getMany() failed, falling back to process.env:", error.Message);
      var result = new Dictionary<string, string?>(StringComparer.Ordinal);
      foreach (var key in keys) result[key] = readEnv(key);
      return result;
    }
  }

  public Task SetAsync(string key, string value, CancellationToken cancel = default) =>
    UpdateAsync("set", key, HttpMethod.Put, JsonSerializer.Serialize(new { value }, EmailVendorHelpers.WireJson), cancel);

  public Task DeleteAsync(string key, CancellationToken cancel = default) =>
    UpdateAsync("delete", key, HttpMethod.Delete, null, cancel);

  public async Task<bool> IsAvailable(CancellationToken cancel = default)
  {
    try
    {
      using var response = await RequestAsync("isAvailable", $"{vaultUrl}/secrets", HttpMethod.Get, null, cancel);
      return true;
    }
    catch
    {
      return false;
    }
  }

  public async Task SyncToEnv(string[] keys, CancellationToken cancel = default)
  {
    try
    {
      var secrets = await FetchSecretsAsync(keys, "syncToEnv", cancel);
      foreach (var key in keys)
      {
        if (secrets.TryGetValue(key, out var value) && value != null)
          writeEnv(key, value);
      }
    }
    catch (Exception error)
    {
      logger?.Write(Severity.Warn, "Failed to sync secrets from Molecule vault:", error.Message);
    }
  }
}

public sealed record FcmConfig(
  string? ServiceAccountJson = null,
  string? ProjectId = null,
  string? ClientEmail = null,
  string? PrivateKey = null,
  string? TokenUri = null,
  string? EndpointBaseUrl = null);

public sealed class FcmPushError(string message, int statusCode, string body, string? fcmErrorCode = null)
  : Exception(message)
{
  public int StatusCode => statusCode;
  public string? FcmErrorCode => fcmErrorCode;
  public string Body => body;
}

public sealed record NativePushResult(string Token, JsonElement? Result = null, Exception? Error = null);

public sealed class FcmPushProvider : INativePush
{
  public const string DefaultTokenUri = "https://oauth2.googleapis.com/token";
  public const string DefaultFcmBaseUrl = "https://fcm.googleapis.com";
  private const string FcmScope = "https://www.googleapis.com/auth/firebase.messaging";
  private const long TokenRefreshSkewMs = 60_000;

  private sealed record ResolvedCredentials(
    string ProjectId,
    string ClientEmail,
    string PrivateKey,
    string TokenUri,
    string EndpointBaseUrl);

  private sealed record CachedToken(string AccessToken, long ExpiresAtMs);

  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly ILogSink? logger;
  private readonly AnalyticsApi? analytics;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();

  private ResolvedCredentials? creds;
  private CachedToken? tokenCache;
  private Task<string>? inFlightToken;

  public string Platform => "fcm";

  public FcmPushProvider(
    HttpClient http,
    IConfiguration? config = null,
    FcmConfig? initialConfig = null,
    ILogSink? logger = null,
    AnalyticsApi? analytics = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    this.logger = logger;
    this.analytics = analytics;
    this.clock = clock ?? TimeProvider.System;
    if (initialConfig != null) Configure(initialConfig);
  }

  private static string Base64UrlEncode(ReadOnlySpan<byte> bytes) =>
    Convert.ToBase64String(bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=');

  private static string Base64UrlEncode(string text) =>
    Base64UrlEncode(Encoding.UTF8.GetBytes(text));

  private static string NormalizePrivateKey(string key) => key.Replace("\\n", "\n");

  private ResolvedCredentials? ResolveCredentials(FcmConfig? config)
  {
    JsonObject? parsed = null;
    var rawJson = config?.ServiceAccountJson ?? readEnv("FCM_SERVICE_ACCOUNT_JSON");
    if (!string.IsNullOrWhiteSpace(rawJson))
    {
      try
      {
        parsed = JsonNode.Parse(rawJson)?.AsObject();
      }
      catch (Exception ex)
      {
        throw new InvalidOperationException($"Invalid FCM_SERVICE_ACCOUNT_JSON: {ex.Message}", ex);
      }
    }

    static string? JsonStr(JsonObject? obj, string key) =>
      obj?[key]?.GetValueKind() == JsonValueKind.String ? obj[key]!.GetValue<string>() : null;

    var projectId = config?.ProjectId ?? JsonStr(parsed, "project_id") ?? readEnv("FCM_PROJECT_ID");
    var clientEmail = config?.ClientEmail ?? JsonStr(parsed, "client_email") ?? readEnv("FCM_CLIENT_EMAIL");
    var rawPrivateKey = config?.PrivateKey ?? JsonStr(parsed, "private_key") ?? readEnv("FCM_PRIVATE_KEY");

    if (string.IsNullOrEmpty(projectId) || string.IsNullOrEmpty(clientEmail) || string.IsNullOrEmpty(rawPrivateKey))
      return null;

    return new ResolvedCredentials(
      projectId,
      clientEmail,
      NormalizePrivateKey(rawPrivateKey),
      config?.TokenUri ?? JsonStr(parsed, "token_uri") ?? DefaultTokenUri,
      (config?.EndpointBaseUrl ?? DefaultFcmBaseUrl).TrimEnd('/'));
  }

  public void Configure(FcmConfig? config = null)
  {
    var resolved = ResolveCredentials(config);
    lock (gate)
    {
      tokenCache = null;
      inFlightToken = null;
      creds = resolved;
    }
    if (resolved == null)
    {
      logger?.Write(
        Severity.Warn,
        "FCM push notifications disabled: set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID + FCM_CLIENT_EMAIL + FCM_PRIVATE_KEY");
    }
  }

  public void ClearTokenCache()
  {
    lock (gate)
    {
      tokenCache = null;
      inFlightToken = null;
    }
  }

  private ResolvedCredentials RequireCredentials()
  {
    ResolvedCredentials? current;
    lock (gate) current = creds;
    if (current == null)
    {
      Configure();
      lock (gate) current = creds;
    }
    return current ?? throw new InvalidOperationException(
      "FCM push notifications not configured. Set FCM_SERVICE_ACCOUNT_JSON or FCM_PROJECT_ID, FCM_CLIENT_EMAIL, and FCM_PRIVATE_KEY.");
  }

  public static string BuildServiceAccountJwt(string clientEmail, string privateKeyPem, string tokenUri, long? nowSec = null)
  {
    var now = nowSec ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var header = Base64UrlEncode(JsonSerializer.Serialize(new { alg = "RS256", typ = "JWT" }));
    var claimSet = Base64UrlEncode(JsonSerializer.Serialize(new
    {
      iss = clientEmail,
      sub = clientEmail,
      scope = FcmScope,
      aud = tokenUri,
      iat = now,
      exp = now + 3600
    }, EmailVendorHelpers.WireJson));
    var unsigned = $"{header}.{claimSet}";
    using var rsa = RSA.Create();
    rsa.ImportFromPem(NormalizePrivateKey(privateKeyPem));
    var signature = rsa.SignData(Encoding.UTF8.GetBytes(unsigned), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    return $"{unsigned}.{Base64UrlEncode(signature)}";
  }

  public static JsonObject BuildFcmMessage(string token, JsonElement payload, JsonElement? options = null, long? nowSec = null)
  {
    var now = nowSec ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var message = new JsonObject { ["token"] = token };
    JsonElement opts = default;
    var hasOpts = payload.ValueKind == JsonValueKind.Object &&
      payload.TryGetProperty("options", out opts) &&
      opts.ValueKind == JsonValueKind.Object;
    var silent = hasOpts && opts.TryGetProperty("silent", out var silEl) && silEl.ValueKind == JsonValueKind.True;

    if (!silent)
    {
      var title = payload.ValueKind == JsonValueKind.Object &&
        payload.TryGetProperty("title", out var tEl) &&
        tEl.ValueKind == JsonValueKind.String
        ? tEl.GetString()!
        : "";
      var notification = new JsonObject { ["title"] = title };
      if (hasOpts && opts.TryGetProperty("body", out var bodyEl) && bodyEl.ValueKind == JsonValueKind.String)
        notification["body"] = bodyEl.GetString()!;
      if (hasOpts && opts.TryGetProperty("image", out var imgEl) && imgEl.ValueKind == JsonValueKind.String)
        notification["image"] = imgEl.GetString()!;
      message["notification"] = notification;
    }

    if (hasOpts && opts.TryGetProperty("data", out var dataEl) && dataEl.ValueKind == JsonValueKind.Object)
    {
      var dataObj = new JsonObject();
      foreach (var prop in dataEl.EnumerateObject())
      {
        if (prop.Value.ValueKind == JsonValueKind.Undefined) continue;
        dataObj[prop.Name] = prop.Value.ValueKind == JsonValueKind.String
          ? prop.Value.GetString()!
          : prop.Value.GetRawText();
      }
      if (dataObj.Count > 0) message["data"] = dataObj;
    }

    var hasSendOpts = options is { ValueKind: JsonValueKind.Object };
    var sendOpts = hasSendOpts ? options!.Value : default;
    JsonElement urgEl = default;
    var hasUrgency = hasSendOpts && sendOpts.TryGetProperty("urgency", out urgEl) && urgEl.ValueKind == JsonValueKind.String;
    var urgency = hasUrgency ? urgEl.GetString() : null;
    JsonElement ttlEl = default;
    var hasTtl = hasSendOpts && sendOpts.TryGetProperty("ttl", out ttlEl) && ttlEl.ValueKind == JsonValueKind.Number;
    var ttl = hasTtl ? Math.Max(0L, (long)Math.Floor(ttlEl.GetDouble())) : 0L;
    JsonElement topicEl = default;
    var hasTopic = hasSendOpts && sendOpts.TryGetProperty("topic", out topicEl) && topicEl.ValueKind == JsonValueKind.String;
    var topic = hasTopic ? topicEl.GetString() : null;

    var android = new JsonObject();
    if (hasUrgency) android["priority"] = urgency == "high" ? "high" : "normal";
    if (hasTtl) android["ttl"] = $"{ttl}s";
    if (hasTopic) android["collapse_key"] = topic!;

    var androidNotif = new JsonObject();
    if (hasOpts && opts.TryGetProperty("tag", out var tagEl) && tagEl.ValueKind == JsonValueKind.String)
      androidNotif["tag"] = tagEl.GetString()!;
    if (hasOpts && opts.TryGetProperty("icon", out var iconEl) && iconEl.ValueKind == JsonValueKind.String)
      androidNotif["icon"] = iconEl.GetString()!;
    if (androidNotif.Count > 0) android["notification"] = androidNotif;
    if (android.Count > 0) message["android"] = android;

    var apnsHeaders = new JsonObject();
    if (silent)
    {
      apnsHeaders["apns-push-type"] = "background";
      apnsHeaders["apns-priority"] = "5";
    }
    else if (hasUrgency)
    {
      apnsHeaders["apns-priority"] = urgency == "high" ? "10" : "5";
    }
    if (hasTtl) apnsHeaders["apns-expiration"] = (now + ttl).ToString(CultureInfo.InvariantCulture);
    if (hasTopic) apnsHeaders["apns-collapse-id"] = topic!;

    var aps = new JsonObject();
    if (silent) aps["content-available"] = 1;
    if (hasOpts && opts.TryGetProperty("badge", out var badgeEl) && badgeEl.ValueKind == JsonValueKind.String &&
        badgeEl.GetString() is { } badgeStr && Regex.IsMatch(badgeStr, @"^\d+\z"))
    {
      aps["badge"] = int.Parse(badgeStr, NumberStyles.None, CultureInfo.InvariantCulture);
    }

    var apns = new JsonObject();
    if (apnsHeaders.Count > 0) apns["headers"] = apnsHeaders;
    if (aps.Count > 0) apns["payload"] = new JsonObject { ["aps"] = aps };
    if (apns.Count > 0) message["apns"] = apns;

    return new JsonObject { ["message"] = message };
  }

  private static (string? Code, string? Status, string? Message) ParseFcmError(string body)
  {
    try
    {
      var parsed = JsonNode.Parse(body) as JsonObject;
      var err = parsed?["error"] as JsonObject;
      if (err == null) return (null, null, null);
      string? detailCode = null;
      if (err["details"] is JsonArray details)
      {
        foreach (var d in details)
        {
          if (d is JsonObject dObj && dObj["errorCode"]?.GetValueKind() == JsonValueKind.String)
          {
            detailCode = dObj["errorCode"]!.GetValue<string>();
            break;
          }
        }
      }
      var status = err["status"]?.GetValueKind() == JsonValueKind.String ? err["status"]!.GetValue<string>() : null;
      var msg = err["message"]?.GetValueKind() == JsonValueKind.String ? err["message"]!.GetValue<string>() : null;
      return (detailCode, status, msg);
    }
    catch
    {
      return (null, null, null);
    }
  }

  private Task<string> GetAccessTokenAsync(ResolvedCredentials resolved)
  {
    Task<string> task;
    lock (gate)
    {
      var nowMs = clock.GetUtcNow().ToUnixTimeMilliseconds();
      if (tokenCache != null && nowMs < tokenCache.ExpiresAtMs - TokenRefreshSkewMs)
        return Task.FromResult(tokenCache.AccessToken);
      if (inFlightToken != null)
        return inFlightToken;

      task = ExchangeTokenAsync(resolved);
      inFlightToken = task;
    }
    return ClearInFlightOnDoneAsync(task);
  }

  private async Task<string> ClearInFlightOnDoneAsync(Task<string> task)
  {
    try
    {
      return await task;
    }
    finally
    {
      lock (gate)
      {
        if (ReferenceEquals(inFlightToken, task)) inFlightToken = null;
      }
    }
  }

  private async Task<string> ExchangeTokenAsync(ResolvedCredentials resolved)
  {
    var assertion = BuildServiceAccountJwt(
      resolved.ClientEmail,
      resolved.PrivateKey,
      resolved.TokenUri,
      clock.GetUtcNow().ToUnixTimeSeconds());

    using var req = new HttpRequestMessage(HttpMethod.Post, resolved.TokenUri)
    {
      Content = new FormUrlEncodedContent(new Dictionary<string, string>
      {
        ["grant_type"] = "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ["assertion"] = assertion
      })
    };

    using var res = await http.SendAsync(req);
    var body = await res.Content.ReadAsStringAsync();
    var status = (int)res.StatusCode;
    if (!res.IsSuccessStatusCode)
      throw new FcmPushError($"FCM OAuth2 token exchange failed ({status}): {body}", status, body);

    var data = JsonNode.Parse(body)?.AsObject();
    var accessToken = data?["access_token"]?.GetValueKind() == JsonValueKind.String
      ? data["access_token"]!.GetValue<string>()
      : null;
    if (string.IsNullOrEmpty(accessToken))
      throw new FcmPushError("FCM OAuth2 token response missing access_token.", status, body);

    var expiresInSec = data?["expires_in"]?.GetValueKind() == JsonValueKind.Number
      ? data["expires_in"]!.GetValue<double>()
      : 3600d;

    lock (gate)
    {
      tokenCache = new CachedToken(accessToken, clock.GetUtcNow().ToUnixTimeMilliseconds() + (long)(expiresInSec * 1000));
    }
    return accessToken;
  }

  public async Task<JsonElement> Send(string token, JsonElement payload, JsonElement? options = null)
  {
    var resolved = RequireCredentials();
    try
    {
      var accessToken = await GetAccessTokenAsync(resolved);
      var url = $"{resolved.EndpointBaseUrl}/v1/projects/{EmailVendorHelpers.EncodeUriComponent(resolved.ProjectId)}/messages:send";
      var msgBody = BuildFcmMessage(token, payload, options, clock.GetUtcNow().ToUnixTimeSeconds());

      using var req = new HttpRequestMessage(HttpMethod.Post, url);
      req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
      req.Content = new StringContent(msgBody.ToJsonString(EmailVendorHelpers.WireJson), Encoding.UTF8, "application/json");

      using var res = await http.SendAsync(req);
      var body = await res.Content.ReadAsStringAsync();
      var headers = res.Headers.Concat(res.Content.Headers)
        .ToDictionary(p => p.Key.ToLowerInvariant(), p => string.Join(", ", p.Value), StringComparer.Ordinal);
      var status = (int)res.StatusCode;

      if (!res.IsSuccessStatusCode)
      {
        if (status == 401)
          lock (gate) tokenCache = null;

        var (code, errStatus, errMsg) = ParseFcmError(body);
        var isGone = code == "UNREGISTERED" || errStatus == "NOT_FOUND" || status is 404 or 410;
        var normalizedStatus = isGone ? 410 : status;
        var message = !string.IsNullOrEmpty(errMsg)
          ? $"FCM send failed ({code ?? status.ToString(CultureInfo.InvariantCulture)}): {errMsg}"
          : $"FCM send failed with status {status}";
        throw new FcmPushError(message, normalizedStatus, body, code ?? errStatus);
      }

      return JsonSerializer.SerializeToElement(new { statusCode = status, headers, body }, EmailVendorHelpers.WireJson);
    }
    catch (Exception error)
    {
      if (analytics != null) await analytics.TrackBondFailure("push-notifications-fcm", "send", error);
      logger?.Write(Severity.Error, "FCM push send error:", error.Message);
      throw;
    }
  }

  public Task<NativePushResult[]> SendMany(string[] tokens, JsonElement payload, JsonElement? options = null) =>
    Task.WhenAll(tokens.Select(async t =>
    {
      try { return new NativePushResult(t, Result: await Send(t, payload, options)); }
      catch (Exception ex) { return new NativePushResult(t, Error: ex); }
    }));
}

public sealed record MoleculePushConfig(string? ApiKey = null, string? ServicesUrl = null, int? TimeoutMs = null);

public sealed class MoleculeServiceError(string message, int status, string? errorKey = null, Exception? inner = null)
  : Exception(message, inner)
{
  public int Status => status;
  public string? ErrorKey => errorKey;
}

public sealed class PushServiceError : Exception
{
  public int StatusCode { get; }
  public IReadOnlyDictionary<string, string> Headers { get; }
  public string Body { get; }

  public PushServiceError(int statusCode, IReadOnlyDictionary<string, string>? headers = null, string? body = null)
    : base($"The push service answered {statusCode}{(statusCode is 404 or 410 ? ": the subscription is gone; delete it." : ".")}")
  {
    StatusCode = statusCode;
    Headers = headers ?? new Dictionary<string, string>();
    Body = body ?? "";
  }
}

public sealed class MoleculePushProvider : IWebPush
{
  public const string DefaultServicesUrl = "https://api.molecule.dev/api/v1/services";
  public const int MaxPayloadChars = 3072;
  public const int MaxKeyChars = 512;
  public const int MaxEndpointChars = 2048;

  private static readonly Dictionary<int, string> Hints = new()
  {
    [400] = "The subscription or payload was refused — check that `keys.p256dh`/`keys.auth` are the exact base64url values pushManager.subscribe() returned and that the endpoint URL is unchanged.",
    [401] = "Check MOLECULE_API_KEY: it must be a molecule project API key with the \"broker\" or \"broker:push-notifications\" scope, and not revoked.",
    [402] = "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another push provider.",
    [413] = "The serialized payload is too large (the limit is 3072 characters of JSON).",
    [429] = "Too many requests for this project right now. Slow down and retry.",
    [503] = "molecule.dev has paused this service briefly. Retry after the Retry-After delay."
  };

  private readonly HttpClient http;
  private readonly string apiKey;
  private readonly string servicesUrl;
  private readonly int timeoutMs;
  private readonly Lock keyGate = new();
  private string? cachedPublicKey;
  private Task<string?>? publicKeyRequest;

  public string Name => "molecule";

  public MoleculePushProvider(
    HttpClient http,
    IConfiguration? config = null,
    MoleculePushConfig? options = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    var readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    apiKey = options?.ApiKey ?? readEnv("MOLECULE_API_KEY") ?? "";
    servicesUrl = ResolveServicesUrl(options?.ServicesUrl ?? readEnv("MOLECULE_SERVICES_URL") ?? DefaultServicesUrl);
    timeoutMs = options?.TimeoutMs ?? 15_000;
  }

  public static string ResolveServicesUrl(string raw)
  {
    var trimmed = raw.TrimEnd('/');
    if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var parsed))
    {
      throw new ArgumentException(
        $"Invalid MOLECULE_SERVICES_URL \"{raw}\" — it must be an absolute https URL (default {DefaultServicesUrl}).");
    }
    var host = parsed.Host.ToLowerInvariant();
    if (parsed.Scheme == "https" || (parsed.Scheme == "http" && IsPrivateHttpHost(host)))
      return trimmed;
    throw new ArgumentException(
      $"MOLECULE_SERVICES_URL \"{raw}\" must use https: the project API key is sent as a Bearer token on every request and must not cross the public internet in cleartext. " +
      $"Point it at {DefaultServicesUrl} or a private https endpoint; only loopback and private-network (RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app reaching its own platform.");
  }

  private static bool IsPrivateHttpHost(string host)
  {
    if (host is "localhost" or "[::1]" or "::1" || host.StartsWith("127.", StringComparison.Ordinal))
      return true;
    if (host == "host.docker.internal" || host.EndsWith(".docker.internal", StringComparison.Ordinal))
      return true;
    var parts = host.Split('.');
    if (parts.Length != 4) return false;
    var octets = new byte[4];
    for (int i = 0; i < 4; i++)
      if (!byte.TryParse(parts[i], NumberStyles.None, CultureInfo.InvariantCulture, out octets[i])) return false;
    return octets[0] == 10 || (octets[0] == 172 && octets[1] is >= 16 and <= 31) || (octets[0] == 192 && octets[1] == 168);
  }

  private static void AssertValidSubscription(JsonElement subscription)
  {
    if (subscription.ValueKind != JsonValueKind.Object ||
        !subscription.TryGetProperty("endpoint", out var epEl) ||
        epEl.ValueKind != JsonValueKind.String ||
        epEl.GetString() is not { Length: > 0 } endpoint)
    {
      throw new MoleculeServiceError(
        "The subscription needs an \"endpoint\" URL string (from pushManager.subscribe()).",
        400,
        "hostedServices.error.invalidInput");
    }
    if (endpoint.Length > MaxEndpointChars)
    {
      throw new MoleculeServiceError(
        $"The subscription endpoint is {endpoint.Length} characters; the limit is {MaxEndpointChars}.",
        413,
        "hostedServices.error.inputTooLarge");
    }
    if (!subscription.TryGetProperty("keys", out var keysEl) ||
        keysEl.ValueKind != JsonValueKind.Object ||
        !keysEl.TryGetProperty("p256dh", out var p256El) ||
        p256El.ValueKind != JsonValueKind.String ||
        p256El.GetString() is not { Length: > 0 } p256dh ||
        !keysEl.TryGetProperty("auth", out var authEl) ||
        authEl.ValueKind != JsonValueKind.String ||
        authEl.GetString() is not { Length: > 0 } auth)
    {
      throw new MoleculeServiceError(
        "The subscription needs \"keys.p256dh\" and \"keys.auth\" (the base64url values pushManager.subscribe() returned).",
        400,
        "hostedServices.error.invalidInput");
    }
    if (p256dh.Length > MaxKeyChars || auth.Length > MaxKeyChars)
    {
      throw new MoleculeServiceError(
        $"The subscription keys are too long; the limit is {MaxKeyChars} characters each.",
        413,
        "hostedServices.error.inputTooLarge");
    }
  }

  private static void AssertValidPayload(JsonElement payload)
  {
    if (payload.ValueKind != JsonValueKind.Object ||
        !payload.TryGetProperty("title", out var titleEl) ||
        titleEl.ValueKind != JsonValueKind.String ||
        titleEl.GetString() is not { Length: > 0 })
    {
      throw new MoleculeServiceError(
        "The payload needs a non-empty \"title\" string.",
        400,
        "hostedServices.error.invalidInput");
    }
    var serialized = JsonNode.Parse(payload.GetRawText())!.ToJsonString(EmailVendorHelpers.WireJson);
    if (serialized.Length > MaxPayloadChars)
    {
      throw new MoleculeServiceError(
        $"The payload is {serialized.Length} characters serialized; the limit is {MaxPayloadChars} (the Web Push protocol caps the encrypted payload at 4096 bytes).",
        413,
        "hostedServices.error.inputTooLarge");
    }
  }

  public void Configure(JsonElement? config = null) { }

  public string? GetPublicKey()
  {
    lock (keyGate) return cachedPublicKey;
  }

  public Task<string?> FetchPublicKey()
  {
    Task<string?> task;
    lock (keyGate)
    {
      if (!string.IsNullOrEmpty(cachedPublicKey)) return Task.FromResult<string?>(cachedPublicKey);
      if (publicKeyRequest != null) return publicKeyRequest;
      task = FetchKeyInternalAsync();
      publicKeyRequest = task;
    }
    return task;
  }

  private async Task<string?> FetchKeyInternalAsync()
  {
    try
    {
      var data = await RequestAsync("vapid-key", new JsonObject());
      var key = data["publicKey"]?.GetValueKind() == JsonValueKind.String ? data["publicKey"]!.GetValue<string>() : "";
      lock (keyGate) cachedPublicKey = key;
      return key;
    }
    catch
    {
      lock (keyGate) publicKeyRequest = null;
      throw;
    }
  }

  public JsonElement GenerateVapidKeys() =>
    throw new MoleculeServiceError(
      "generateVapidKeys() is a self-hosted concern: the hosted service signs sends with molecule.dev's VAPID identity. Use @molecule/api-push-notifications-web-push to serve your own keys.",
      400,
      "hostedServices.error.invalidInput");

  public async Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null)
  {
    AssertValidSubscription(subscription);
    AssertValidPayload(payload);

    var body = new JsonObject
    {
      ["subscription"] = JsonNode.Parse(subscription.GetRawText()),
      ["payload"] = JsonNode.Parse(payload.GetRawText())
    };
    if (options is { ValueKind: not (JsonValueKind.Undefined or JsonValueKind.Null) })
      body["options"] = JsonNode.Parse(options.Value.GetRawText());

    var result = await RequestAsync("send", body);
    var statusCode = result["statusCode"]?.GetValueKind() == JsonValueKind.Number
      ? result["statusCode"]!.GetValue<int>()
      : 0;
    if (statusCode is < 200 or > 299)
    {
      var headers = new Dictionary<string, string>(StringComparer.Ordinal);
      if (result["headers"] is JsonObject hdrs)
        foreach (var (k, v) in hdrs)
          if (v?.GetValueKind() == JsonValueKind.String) headers[k] = v.GetValue<string>();
      var respBody = result["body"]?.GetValueKind() == JsonValueKind.String ? result["body"]!.GetValue<string>() : "";
      throw new PushServiceError(statusCode, headers, respBody);
    }

    return JsonSerializer.SerializeToElement(result, EmailVendorHelpers.WireJson);
  }

  public Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null) =>
    Task.WhenAll((subscriptions ?? []).Select(async sub =>
    {
      try { return new PushResult(sub, Result: await Send(sub, payload, options)); }
      catch (Exception ex) { return new PushResult(sub, Error: ex); }
    }));

  private async Task<JsonObject> RequestAsync(string operation, JsonObject body)
  {
    if (string.IsNullOrEmpty(apiKey))
    {
      throw new MoleculeServiceError(
        "MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env.",
        401,
        "hostedServices.error.tokenInvalid");
    }

    using var req = new HttpRequestMessage(HttpMethod.Post, $"{servicesUrl}/push/{operation}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
    req.Content = new StringContent(body.ToJsonString(EmailVendorHelpers.WireJson), Encoding.UTF8, "application/json");

    using var cts = new CancellationTokenSource(timeoutMs);
    using var res = await http.SendAsync(req, cts.Token);
    var text = await res.Content.ReadAsStringAsync(cts.Token);
    var status = (int)res.StatusCode;

    JsonObject data;
    try
    {
      data = string.IsNullOrEmpty(text)
        ? new JsonObject()
        : (JsonNode.Parse(text) as JsonObject ?? new JsonObject());
    }
    catch (JsonException ex)
    {
      throw new MoleculeServiceError($"molecule.dev returned {status} with a non-JSON body.", status, null, ex);
    }

    if (!res.IsSuccessStatusCode)
    {
      var err = data["error"]?.GetValueKind() == JsonValueKind.String ? data["error"]!.GetValue<string>() : "error";
      var errKey = data["errorKey"]?.GetValueKind() == JsonValueKind.String ? data["errorKey"]!.GetValue<string>() : null;
      Hints.TryGetValue(status, out var hint);
      throw new MoleculeServiceError(
        $"molecule.dev push/{operation} failed ({status}): {err}{(hint != null ? " " + hint : "")}",
        status,
        errKey);
    }

    return data;
  }
}

public sealed class WebPushError(
  string message,
  int statusCode,
  IReadOnlyDictionary<string, string> headers,
  string body,
  string endpoint)
  : Exception(message)
{
  public int StatusCode => statusCode;
  public IReadOnlyDictionary<string, string> Headers => headers;
  public string Body => body;
  public string Endpoint => endpoint;
}

public sealed class WebPushProvider : IWebPush
{
  public const int DefaultTtlSeconds = 2_419_200; // 4 weeks
  private const long DefaultVapidExpirationSeconds = 12 * 60 * 60;
  private const int DefaultRecordSize = 4096;

  private static readonly Regex UrlSafeBase64Regex = new(@"^[A-Za-z0-9\-_]+\z", RegexOptions.Compiled);
  private static readonly HashSet<string> ValidUrgencies = new(StringComparer.Ordinal) { "very-low", "low", "normal", "high" };

  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly ILogSink? logger;
  private readonly TimeProvider clock;

  private bool configured;
  private string? subject;
  private string? publicKey;
  private string? privateKey;

  public WebPushProvider(
    HttpClient http,
    IConfiguration? config = null,
    ILogSink? logger = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    this.logger = logger;
    this.clock = clock ?? TimeProvider.System;
  }

  private static string Base64UrlEncode(ReadOnlySpan<byte> bytes) =>
    Convert.ToBase64String(bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=');

  private static byte[] Base64UrlDecode(string value)
  {
    var padded = value.Replace('-', '+').Replace('_', '/');
    var mod = padded.Length % 4;
    if (mod == 2) padded += "==";
    else if (mod == 3) padded += "=";
    return Convert.FromBase64String(padded);
  }

  private static byte[] PadLeft32(byte[] source)
  {
    if (source.Length == 32) return source;
    var dest = new byte[32];
    Buffer.BlockCopy(source, Math.Max(0, source.Length - 32), dest, Math.Max(0, 32 - source.Length), Math.Min(32, source.Length));
    return dest;
  }

  private static void ValidateSubject(string subj)
  {
    if (string.IsNullOrEmpty(subj))
      throw new ArgumentException("No subject set in vapidDetails.subject.");
    if (!Uri.TryCreate(subj, UriKind.Absolute, out var parsed))
      throw new ArgumentException($"Vapid subject is not a valid URL. {subj}");
    if (parsed.Scheme is not ("https" or "mailto"))
      throw new ArgumentException($"Vapid subject is not an https: or mailto: URL. {subj}");
  }

  private static void ValidateVapidPublicKey(string key)
  {
    if (string.IsNullOrEmpty(key))
      throw new ArgumentException("No key set vapidDetails.publicKey");
    if (!UrlSafeBase64Regex.IsMatch(key))
      throw new ArgumentException("Vapid public key must be a URL safe Base 64 (without \"=\")");
    if (Base64UrlDecode(key).Length != 65)
      throw new ArgumentException("Vapid public key should be 65 bytes long when decoded.");
  }

  private static void ValidateVapidPrivateKey(string key)
  {
    if (string.IsNullOrEmpty(key))
      throw new ArgumentException("No key set in vapidDetails.privateKey");
    if (!UrlSafeBase64Regex.IsMatch(key))
      throw new ArgumentException("Vapid private key must be a URL safe Base 64 (without \"=\")");
    if (Base64UrlDecode(key).Length != 32)
      throw new ArgumentException("Vapid private key should be 32 bytes long when decoded.");
  }

  public void Configure(JsonElement? config = null)
  {
    static string? Field(JsonElement? el, string key) =>
      el is { ValueKind: JsonValueKind.Object } obj && obj.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String
        ? v.GetString()
        : null;

    var email = Field(config, "email") ?? readEnv("VAPID_EMAIL");
    var pub = Field(config, "publicKey") ?? readEnv("VAPID_PUBLIC_KEY");
    var priv = Field(config, "privateKey") ?? readEnv("VAPID_PRIVATE_KEY");

    if (!string.IsNullOrEmpty(email) && !string.IsNullOrEmpty(pub) && !string.IsNullOrEmpty(priv))
    {
      var normalizedSubject = email.StartsWith("mailto:", StringComparison.Ordinal) || email.StartsWith("https:", StringComparison.Ordinal)
        ? email
        : $"mailto:{email}";
      ValidateSubject(normalizedSubject);
      ValidateVapidPublicKey(pub);
      ValidateVapidPrivateKey(priv);
      subject = normalizedSubject;
      publicKey = pub;
      privateKey = priv;
      configured = true;
    }
    else
    {
      var missing = new List<string>();
      if (string.IsNullOrEmpty(email)) missing.Add("VAPID_EMAIL");
      if (string.IsNullOrEmpty(pub)) missing.Add("VAPID_PUBLIC_KEY");
      if (string.IsNullOrEmpty(priv)) missing.Add("VAPID_PRIVATE_KEY");
      logger?.Write(Severity.Warn, $"Push notifications disabled: missing {string.Join(", ", missing)}");
    }
  }

  public JsonElement GenerateVapidKeys()
  {
    using var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    var p = ecdsa.ExportParameters(true);
    var pub = new byte[65];
    pub[0] = 0x04;
    PadLeft32(p.Q.X!).CopyTo(pub, 1);
    PadLeft32(p.Q.Y!).CopyTo(pub, 33);
    var priv = PadLeft32(p.D!);
    return JsonSerializer.SerializeToElement(new
    {
      publicKey = Base64UrlEncode(pub),
      privateKey = Base64UrlEncode(priv)
    });
  }

  public string? GetPublicKey() => publicKey ?? readEnv("VAPID_PUBLIC_KEY");

  public static string CreateVapidAuthorizationHeader(
    string audience,
    string subject,
    string vapidPublicKey,
    string vapidPrivateKey,
    long? expiration = null)
  {
    var exp = expiration ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds() + DefaultVapidExpirationSeconds;
    var pubBytes = Base64UrlDecode(vapidPublicKey);
    var privBytes = Base64UrlDecode(vapidPrivateKey);

    var headerB64 = Base64UrlEncode(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { typ = "JWT", alg = "ES256" })));
    var payloadB64 = Base64UrlEncode(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
    {
      aud = audience,
      exp,
      sub = subject
    }, EmailVendorHelpers.WireJson)));
    var unsigned = $"{headerB64}.{payloadB64}";

    var ecParams = new ECParameters
    {
      Curve = ECCurve.NamedCurves.nistP256,
      D = privBytes,
      Q = new ECPoint { X = pubBytes[1..33], Y = pubBytes[33..65] }
    };
    using var ecdsa = ECDsa.Create(ecParams);
    var sig = ecdsa.SignData(Encoding.UTF8.GetBytes(unsigned), HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
    return $"vapid t={unsigned}.{Base64UrlEncode(sig)}, k={vapidPublicKey}";
  }

  private static byte[] GenerateNonce(byte[] baseNonce, long counter)
  {
    var nonce = (byte[])baseNonce.Clone();
    for (int i = 0; i < 6; i++)
      nonce[11 - i] ^= (byte)((counter >> (i * 8)) & 0xFF);
    return nonce;
  }

  public static byte[] EncryptAes128Gcm(string userPublicKeyB64Url, string userAuthB64Url, ReadOnlySpan<byte> plaintext, byte[]? saltOverride = null)
  {
    if (string.IsNullOrEmpty(userPublicKeyB64Url))
      throw new ArgumentException("No user public key provided for encryption.");
    var receiverPub = Base64UrlDecode(userPublicKeyB64Url);
    if (receiverPub.Length != 65 || receiverPub[0] != 0x04)
      throw new ArgumentException("The subscription p256dh value should be 65 bytes long.");
    if (string.IsNullOrEmpty(userAuthB64Url))
      throw new ArgumentException("No user auth provided for encryption.");
    var authSecret = Base64UrlDecode(userAuthB64Url);
    if (authSecret.Length < 16)
      throw new ArgumentException("The subscription auth key should be at least 16 bytes long");

    var remoteParams = new ECParameters
    {
      Curve = ECCurve.NamedCurves.nistP256,
      Q = new ECPoint { X = receiverPub[1..33], Y = receiverPub[33..65] }
    };
    using var remoteEcdh = ECDiffieHellman.Create(remoteParams);
    using var localEcdh = ECDiffieHellman.Create(ECCurve.NamedCurves.nistP256);
    var localParams = localEcdh.ExportParameters(false);
    var senderPub = new byte[65];
    senderPub[0] = 0x04;
    PadLeft32(localParams.Q.X!).CopyTo(senderPub, 1);
    PadLeft32(localParams.Q.Y!).CopyTo(senderPub, 33);

    var sharedSecret = localEcdh.DeriveRawSecretAgreement(remoteEcdh.PublicKey);

    var keyInfoPrefix = "WebPush: info\0"u8;
    var keyInfo = new byte[keyInfoPrefix.Length + 65 + 65];
    keyInfoPrefix.CopyTo(keyInfo);
    receiverPub.CopyTo(keyInfo, keyInfoPrefix.Length);
    senderPub.CopyTo(keyInfo, keyInfoPrefix.Length + 65);

    var prkKey = HKDF.Extract(HashAlgorithmName.SHA256, sharedSecret, authSecret);
    var ikm = HKDF.Expand(HashAlgorithmName.SHA256, prkKey, 32, keyInfo);

    var salt = saltOverride ?? RandomNumberGenerator.GetBytes(16);
    var prk = HKDF.Extract(HashAlgorithmName.SHA256, ikm, salt);
    var cek = HKDF.Expand(HashAlgorithmName.SHA256, prk, 16, Encoding.ASCII.GetBytes("Content-Encoding: aes128gcm\0"));
    var nonceBase = HKDF.Expand(HashAlgorithmName.SHA256, prk, 12, Encoding.ASCII.GetBytes("Content-Encoding: nonce\0"));

    using var output = new MemoryStream();
    output.Write(salt);
    Span<byte> rsBytes = stackalloc byte[4];
    BinaryPrimitives.WriteUInt32BigEndian(rsBytes, DefaultRecordSize);
    output.Write(rsBytes);
    output.WriteByte(65);
    output.Write(senderPub);

    using var aes = new AesGcm(cek, 16);
    const int overhead = 1 + 16;
    const int maxChunk = DefaultRecordSize - overhead;
    int start = 0;
    long counter = 0;
    while (true)
    {
      int end = Math.Min(start + maxChunk, plaintext.Length);
      bool last = end >= plaintext.Length;
      int chunkLen = end - start;
      var recordPlain = new byte[chunkLen + 1];
      plaintext[start..end].CopyTo(recordPlain);
      recordPlain[chunkLen] = last ? (byte)2 : (byte)1;

      var cipher = new byte[recordPlain.Length];
      var tag = new byte[16];
      aes.Encrypt(GenerateNonce(nonceBase, counter), recordPlain, cipher, tag);
      output.Write(cipher);
      output.Write(tag);

      if (last) break;
      start = end;
      counter++;
    }
    return output.ToArray();
  }

  public static byte[] DecryptAes128Gcm(string receiverPrivateKeyB64Url, string receiverPublicKeyB64Url, string userAuthB64Url, ReadOnlySpan<byte> payload)
  {
    if (payload.Length < 21) throw new ArgumentException("Truncated aes128gcm header.");
    var salt = payload[..16].ToArray();
    var rs = (int)BinaryPrimitives.ReadUInt32BigEndian(payload[16..20]);
    var idLen = payload[20];
    if (payload.Length < 21 + idLen) throw new ArgumentException("Truncated aes128gcm key id.");
    var senderPub = payload[21..(21 + idLen)].ToArray();
    var body = payload[(21 + idLen)..];

    var receiverPub = Base64UrlDecode(receiverPublicKeyB64Url);
    var receiverPriv = Base64UrlDecode(receiverPrivateKeyB64Url);
    var authSecret = Base64UrlDecode(userAuthB64Url);

    using var localEcdh = ECDiffieHellman.Create(new ECParameters
    {
      Curve = ECCurve.NamedCurves.nistP256,
      D = receiverPriv,
      Q = new ECPoint { X = receiverPub[1..33], Y = receiverPub[33..65] }
    });
    using var remoteEcdh = ECDiffieHellman.Create(new ECParameters
    {
      Curve = ECCurve.NamedCurves.nistP256,
      Q = new ECPoint { X = senderPub[1..33], Y = senderPub[33..65] }
    });
    var sharedSecret = localEcdh.DeriveRawSecretAgreement(remoteEcdh.PublicKey);

    var keyInfoPrefix = "WebPush: info\0"u8;
    var keyInfo = new byte[keyInfoPrefix.Length + 65 + 65];
    keyInfoPrefix.CopyTo(keyInfo);
    receiverPub.CopyTo(keyInfo, keyInfoPrefix.Length);
    senderPub.CopyTo(keyInfo, keyInfoPrefix.Length + 65);

    var prkKey = HKDF.Extract(HashAlgorithmName.SHA256, sharedSecret, authSecret);
    var ikm = HKDF.Expand(HashAlgorithmName.SHA256, prkKey, 32, keyInfo);
    var prk = HKDF.Extract(HashAlgorithmName.SHA256, ikm, salt);
    var cek = HKDF.Expand(HashAlgorithmName.SHA256, prk, 16, Encoding.ASCII.GetBytes("Content-Encoding: aes128gcm\0"));
    var nonceBase = HKDF.Expand(HashAlgorithmName.SHA256, prk, 12, Encoding.ASCII.GetBytes("Content-Encoding: nonce\0"));

    using var aes = new AesGcm(cek, 16);
    using var output = new MemoryStream();
    int offset = 0;
    long counter = 0;
    while (offset < body.Length)
    {
      int end = Math.Min(offset + rs, body.Length);
      bool last = end >= body.Length;
      var block = body[offset..end];
      if (block.Length <= 16) throw new InvalidOperationException("Invalid encrypted record.");
      var cipher = block[..^16];
      var tag = block[^16..];
      var plain = new byte[cipher.Length];
      aes.Decrypt(GenerateNonce(nonceBase, counter), cipher, tag, plain);

      int i = plain.Length - 1;
      while (i >= 0 && plain[i] == 0) i--;
      if (i < 0 || plain[i] != (last ? 2 : 1)) throw new InvalidOperationException("Invalid aes128gcm padding delimiter.");
      output.Write(plain, 0, i);

      offset = end;
      counter++;
    }
    return output.ToArray();
  }

  public async Task<JsonElement> Send(JsonElement subscription, JsonElement payload, JsonElement? options = null)
  {
    if (!configured) Configure();
    if (!configured)
    {
      throw new InvalidOperationException(
        "Push notifications not configured. Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY.");
    }

    try
    {
      if (subscription.ValueKind != JsonValueKind.Object ||
          !subscription.TryGetProperty("endpoint", out var epEl) ||
          epEl.ValueKind != JsonValueKind.String ||
          epEl.GetString() is not { Length: > 0 } endpoint)
      {
        throw new ArgumentException("You must pass in a subscription with at least an endpoint.");
      }

      if (!subscription.TryGetProperty("keys", out var keysEl) ||
          keysEl.ValueKind != JsonValueKind.Object ||
          !keysEl.TryGetProperty("p256dh", out var p256El) ||
          p256El.ValueKind != JsonValueKind.String ||
          p256El.GetString() is not { Length: > 0 } p256dh ||
          !keysEl.TryGetProperty("auth", out var authEl) ||
          authEl.ValueKind != JsonValueKind.String ||
          authEl.GetString() is not { Length: > 0 } auth)
      {
        throw new ArgumentException("To send a message with a payload, the subscription must have 'auth' and 'p256dh' keys.");
      }

      int ttl = DefaultTtlSeconds;
      string urgency = "normal";
      string? topic = null;

      if (options is { ValueKind: JsonValueKind.Object } opts)
      {
        if (opts.TryGetProperty("ttl", out var ttlEl) && ttlEl.ValueKind == JsonValueKind.Number)
        {
          var val = ttlEl.GetDouble();
          if (val < 0) throw new ArgumentException("TTL should be a number and should be at least 0");
          ttl = (int)val;
        }
        if (opts.TryGetProperty("urgency", out var urgEl) && urgEl.ValueKind == JsonValueKind.String)
        {
          var u = urgEl.GetString()!;
          if (!ValidUrgencies.Contains(u)) throw new ArgumentException("Unsupported urgency specified.");
          urgency = u;
        }
        if (opts.TryGetProperty("topic", out var topicEl) && topicEl.ValueKind == JsonValueKind.String && topicEl.GetString() is { Length: > 0 } t)
        {
          if (!UrlSafeBase64Regex.IsMatch(t))
            throw new ArgumentException("Unsupported characters set use the URL or filename-safe Base64 characters set");
          if (t.Length > 32)
            throw new ArgumentException("use maximum of 32 characters from the URL or filename-safe Base64 characters set");
          topic = t;
        }
      }

      var payloadJson = JsonNode.Parse(payload.GetRawText())!.ToJsonString(EmailVendorHelpers.WireJson);
      var encrypted = EncryptAes128Gcm(p256dh, auth, Encoding.UTF8.GetBytes(payloadJson));

      var endpointUri = new Uri(endpoint, UriKind.Absolute);
      var audience = $"{endpointUri.Scheme}://{endpointUri.Authority}";
      var vapidAuth = CreateVapidAuthorizationHeader(
        audience,
        subject!,
        publicKey!,
        privateKey!,
        clock.GetUtcNow().ToUnixTimeSeconds() + DefaultVapidExpirationSeconds);

      using var req = new HttpRequestMessage(HttpMethod.Post, endpointUri);
      req.Headers.TryAddWithoutValidation("TTL", ttl.ToString(CultureInfo.InvariantCulture));
      req.Headers.TryAddWithoutValidation("Urgency", urgency);
      if (topic != null) req.Headers.TryAddWithoutValidation("Topic", topic);
      req.Headers.TryAddWithoutValidation("Authorization", vapidAuth);
      req.Content = new ByteArrayContent(encrypted);
      req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
      req.Content.Headers.ContentEncoding.Add("aes128gcm");
      req.Content.Headers.ContentLength = encrypted.Length;

      using var res = await http.SendAsync(req);
      var body = await res.Content.ReadAsStringAsync();
      var headers = res.Headers.Concat(res.Content.Headers)
        .ToDictionary(p => p.Key.ToLowerInvariant(), p => string.Join(", ", p.Value), StringComparer.Ordinal);
      var status = (int)res.StatusCode;

      if (status is < 200 or > 299)
        throw new WebPushError("Received unexpected response code", status, headers, body, endpoint);

      return JsonSerializer.SerializeToElement(new { statusCode = status, headers, body }, EmailVendorHelpers.WireJson);
    }
    catch (Exception error)
    {
      logger?.Write(Severity.Error, "WebPush send error:", error.Message);
      throw;
    }
  }

  public Task<PushResult[]> SendMany(JsonElement[] subscriptions, JsonElement payload, JsonElement? options = null) =>
    Task.WhenAll(subscriptions.Select(async sub =>
    {
      try { return new PushResult(sub, Result: await Send(sub, payload, options)); }
      catch (Exception ex) { return new PushResult(sub, Error: ex); }
    }));
}
