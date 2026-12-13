using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class HelloSignEsign : IEsignProvider
{
  const string DefaultApiBase = "https://api.hellosign.com/v3";
  readonly HttpClient http;
  readonly Func<string?> apiKeyResolver;
  readonly string apiBase;

  public HelloSignEsign(HttpClient http, IConfiguration? config = null, string? apiKey = null, string? apiBase = null)
  {
    this.http = http;
    apiKeyResolver = () => apiKey ?? config?["HELLOSIGN_API_KEY"];
    this.apiBase = (apiBase ?? DefaultApiBase).TrimEnd('/');
  }

  string RequireApiKey()
  {
    var key = apiKeyResolver();
    if (string.IsNullOrEmpty(key))
      throw new ConfigNotConfiguredException("HELLOSIGN_API_KEY is not configured for e-signature.");
    return key;
  }

  AuthenticationHeaderValue Auth() =>
    new("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes($"{RequireApiKey()}:")));

  static string MapSignerStatus(string? code) => code switch
  {
    "signed" => "signed",
    "declined" or "on_hold" => "declined",
    "expired" => "expired",
    _ => "pending",
  };

  static string MapAggregateStatus(JsonObject raw)
  {
    if (raw["is_declined"]?.GetValueKind() == JsonValueKind.True) return "declined";
    if (raw["is_complete"]?.GetValueKind() == JsonValueKind.True) return "signed";
    if (raw["has_error"]?.GetValueKind() == JsonValueKind.True) return "cancelled";
    return "awaiting_signatures";
  }

  static JsonObject NormalizeRequest(JsonObject raw)
  {
    var signers = new JsonArray();
    var signedTimes = new List<string>();
    foreach (var s in raw["signatures"] as JsonArray ?? [])
    {
      if (s is not JsonObject so) continue;
      var entry = new JsonObject
      {
        ["name"] = so["signer_name"]?.GetValue<string>() ?? "",
        ["email"] = so["signer_email_address"]?.GetValue<string>() ?? "",
        ["status"] = MapSignerStatus(so["status_code"]?.GetValue<string>()),
      };
      if (so["signer_role"]?.GetValue<string>() is { Length: > 0 } role) entry["role"] = role;
      if (so["signed_at"]?.GetValueKind() == JsonValueKind.Number)
      {
        var secs = so["signed_at"]!.GetValue<long>();
        var iso = DateTimeOffset.FromUnixTimeSeconds(secs).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        entry["signedAt"] = iso;
        signedTimes.Add(iso);
      }
      signers.Add(entry);
    }
    var status = MapAggregateStatus(raw);
    var result = new JsonObject
    {
      ["id"] = raw["signature_request_id"]?.GetValue<string>() ?? "",
      ["status"] = status,
      ["signers"] = signers,
    };
    if (status == "signed" && signedTimes.Count > 0)
    {
      signedTimes.Sort(StringComparer.Ordinal);
      result["signedAt"] = signedTimes[^1];
    }
    return result;
  }

  public static bool VerifyEventHash(string apiKey, string eventTime, string eventType, string providedHash)
  {
    var expected = Convert.ToHexStringLower(HMACSHA256.HashData(
      Encoding.UTF8.GetBytes(apiKey),
      Encoding.UTF8.GetBytes(eventTime + eventType)));
    if (expected.Length != providedHash.Length) return false;
    try
    {
      var a = Convert.FromHexString(expected);
      var b = Convert.FromHexString(providedHash);
      return a.Length == b.Length && CryptographicOperations.FixedTimeEquals(a, b);
    }
    catch (FormatException)
    {
      return false;
    }
  }

  static string MapEventType(string? eventType) => eventType switch
  {
    "signature_request_signed" => "signature_request_signed",
    "signature_request_all_signed" => "signature_request_all_signed",
    "signature_request_declined" => "signature_request_declined",
    "signature_request_canceled" or "signature_request_cancelled" => "signature_request_cancelled",
    "signature_request_expired" => "signature_request_expired",
    _ => "unknown",
  };

  public async Task<JsonElement> CreateSignatureRequest(JsonElement input)
  {
    var doc = input.GetProperty("document");
    var title = input.GetProperty("title").GetString()!;
    var message = input.TryGetProperty("message", out var mp) && mp.ValueKind == JsonValueKind.String ? mp.GetString() : null;
    var signersEl = input.GetProperty("signers");
    var ccs = input.TryGetProperty("ccs", out var ccProp) && ccProp.ValueKind == JsonValueKind.Array
      ? ccProp.EnumerateArray().Select(c => c.GetString()!).ToArray()
      : null;

    HttpRequestMessage req;
    if (doc.ValueKind == JsonValueKind.Object && doc.TryGetProperty("templateId", out var tid))
    {
      var signersArr = new JsonArray();
      var idx = 0;
      foreach (var s in signersEl.EnumerateArray())
      {
        idx++;
        signersArr.Add(new JsonObject
        {
          ["name"] = s.GetProperty("name").GetString()!,
          ["email_address"] = s.GetProperty("email").GetString()!,
          ["role"] = s.TryGetProperty("role", out var rp) && rp.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(rp.GetString()) ? rp.GetString()! : $"Signer {idx}",
        });
      }
      var body = new JsonObject
      {
        ["template_ids"] = new JsonArray(tid.GetString()!),
        ["title"] = title,
        ["subject"] = title,
        ["signers"] = signersArr,
      };
      if (message != null) body["message"] = message;
      if (ccs != null) body["cc_email_addresses"] = new JsonArray(ccs.Select(c => JsonValue.Create(c)).ToArray());
      if (doc.TryGetProperty("prefill", out var pf) && pf.ValueKind == JsonValueKind.Object)
      {
        var cf = new JsonArray();
        foreach (var prop in pf.EnumerateObject())
          cf.Add(new JsonObject { ["name"] = prop.Name, ["value"] = JsonNode.Parse(prop.Value.GetRawText()) });
        body["custom_fields"] = cf;
      }
      req = new HttpRequestMessage(HttpMethod.Post, $"{apiBase}/signature_request/send_with_template")
      {
        Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
      };
    }
    else if (doc.ValueKind == JsonValueKind.Object && doc.TryGetProperty("url", out var urlProp))
    {
      var signersArr = new JsonArray();
      foreach (var s in signersEl.EnumerateArray())
      {
        var so = new JsonObject
        {
          ["name"] = s.GetProperty("name").GetString()!,
          ["email_address"] = s.GetProperty("email").GetString()!,
        };
        if (s.TryGetProperty("role", out var rp) && rp.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(rp.GetString()))
          so["role"] = rp.GetString()!;
        signersArr.Add(so);
      }
      var body = new JsonObject
      {
        ["title"] = title,
        ["subject"] = title,
        ["signers"] = signersArr,
        ["file_url"] = new JsonArray(urlProp.GetString()!),
      };
      if (message != null) body["message"] = message;
      if (ccs != null) body["cc_email_addresses"] = new JsonArray(ccs.Select(c => JsonValue.Create(c)).ToArray());
      req = new HttpRequestMessage(HttpMethod.Post, $"{apiBase}/signature_request/send")
      {
        Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
      };
    }
    else
    {
      var bytes = doc.ValueKind == JsonValueKind.String
        ? Convert.FromBase64String(doc.GetString()!)
        : doc.TryGetProperty("data", out var dataProp) ? Convert.FromBase64String(dataProp.GetString()!) : [];
      var form = new MultipartFormDataContent
      {
        { new StringContent(title), "title" },
        { new StringContent(title), "subject" },
      };
      if (message != null) form.Add(new StringContent(message), "message");
      var idx = 0;
      foreach (var s in signersEl.EnumerateArray())
      {
        form.Add(new StringContent(s.GetProperty("name").GetString()!), $"signers[{idx}][name]");
        form.Add(new StringContent(s.GetProperty("email").GetString()!), $"signers[{idx}][email_address]");
        if (s.TryGetProperty("role", out var rp) && rp.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(rp.GetString()))
          form.Add(new StringContent(rp.GetString()!), $"signers[{idx}][role]");
        idx++;
      }
      if (ccs != null)
        for (int i = 0; i < ccs.Length; i++) form.Add(new StringContent(ccs[i]), $"cc_email_addresses[{i}]");
      var fileContent = new ByteArrayContent(bytes);
      fileContent.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
      form.Add(fileContent, "file[0]", "document.pdf");
      req = new HttpRequestMessage(HttpMethod.Post, $"{apiBase}/signature_request/send") { Content = form };
    }

    using (req)
    {
      req.Headers.Authorization = Auth();
      using var res = await http.SendAsync(req);
      var text = await res.Content.ReadAsStringAsync();
      if (!res.IsSuccessStatusCode) throw new InvalidOperationException($"HelloSign send failed: {(int)res.StatusCode}");
      var parsed = JsonNode.Parse(text)!.AsObject();
      return AmadeusClient.ToElement(NormalizeRequest(parsed["signature_request"]!.AsObject()));
    }
  }

  public async Task<JsonElement> GetSignatureRequest(string id)
  {
    using var req = new HttpRequestMessage(HttpMethod.Get, $"{apiBase}/signature_request/{Uri.EscapeDataString(id)}");
    req.Headers.Authorization = Auth();
    using var res = await http.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode) throw new InvalidOperationException($"HelloSign get signature_request failed: {(int)res.StatusCode}");
    var parsed = JsonNode.Parse(text)!.AsObject();
    return AmadeusClient.ToElement(NormalizeRequest(parsed["signature_request"]!.AsObject()));
  }

  public async Task CancelSignatureRequest(string id)
  {
    using var req = new HttpRequestMessage(HttpMethod.Post, $"{apiBase}/signature_request/cancel/{Uri.EscapeDataString(id)}");
    req.Headers.Authorization = Auth();
    using var res = await http.SendAsync(req);
    if (!res.IsSuccessStatusCode) throw new InvalidOperationException($"HelloSign cancel failed: {(int)res.StatusCode}");
  }

  public async Task<byte[]> GetSignedDocument(string id)
  {
    using var req = new HttpRequestMessage(HttpMethod.Get, $"{apiBase}/signature_request/files/{Uri.EscapeDataString(id)}?file_type=pdf");
    req.Headers.Authorization = Auth();
    using var res = await http.SendAsync(req);
    if (!res.IsSuccessStatusCode) throw new InvalidOperationException($"HelloSign download failed: {(int)res.StatusCode}");
    return await res.Content.ReadAsByteArrayAsync();
  }

  public Task<JsonElement> ProcessWebhook(JsonElement headers, JsonElement body)
  {
    var apiKey = RequireApiKey();
    JsonObject payload;
    if (body.ValueKind == JsonValueKind.Object && body.TryGetProperty("json", out var jsonProp) && jsonProp.ValueKind == JsonValueKind.String)
      payload = JsonNode.Parse(jsonProp.GetString()!)?.AsObject() ?? throw new ArgumentException("HelloSign webhook body is not an object.");
    else if (body.ValueKind == JsonValueKind.Object)
      payload = JsonNode.Parse(body.GetRawText())!.AsObject();
    else
      throw new ArgumentException("HelloSign webhook body is not an object.");

    var ev = payload["event"] as JsonObject ?? new JsonObject();
    var eventTime = ev["event_time"]?.ToString() ?? "";
    var eventType = ev["event_type"]?.ToString() ?? "";
    var eventHash = ev["event_hash"]?.ToString() ?? "";
    if (string.IsNullOrEmpty(eventTime) || string.IsNullOrEmpty(eventType) || string.IsNullOrEmpty(eventHash))
      throw new ArgumentException("HelloSign webhook missing event_time/event_type/event_hash.");
    if (!VerifyEventHash(apiKey, eventTime, eventType, eventHash))
      throw new InvalidOperationException("HelloSign webhook signature verification failed.");

    var sigReq = payload["signature_request"] as JsonObject ?? new JsonObject();
    var result = new JsonObject
    {
      ["type"] = MapEventType(eventType),
      ["signatureRequestId"] = sigReq["signature_request_id"]?.GetValue<string>() ?? "",
      ["raw"] = payload.DeepClone(),
    };
    var sigs = sigReq["signatures"] as JsonArray;
    string? signerEmail = ev["event_metadata"]?["related_signature_id"] != null
      ? sigs?.OfType<JsonObject>().FirstOrDefault(s => s["status_code"]?.GetValue<string>() is "signed" or "declined")?["signer_email_address"]?.GetValue<string>()
      : sigs?.OfType<JsonObject>().FirstOrDefault()?["signer_email_address"]?.GetValue<string>();
    if (!string.IsNullOrEmpty(signerEmail)) result["signerEmail"] = signerEmail;
    return Task.FromResult(AmadeusClient.ToElement(result));
  }
}

public sealed class StripeIdentityKyc : IKycProvider
{
  const string DefaultApiBase = "https://api.stripe.com";
  const string DefaultApiVersion = "2024-06-20";

  readonly HttpClient http;
  readonly Func<string?> secretKeyResolver;
  readonly Func<string?> webhookSecretResolver;
  readonly string apiBase;
  readonly string apiVersion;
  readonly int webhookToleranceSeconds;
  readonly TimeProvider clock;

  public StripeIdentityKyc(
    HttpClient http,
    IConfiguration? config = null,
    string? secretKey = null,
    string? webhookSecret = null,
    string? apiBaseUrl = null,
    string? apiVersion = null,
    int webhookToleranceSeconds = 300,
    TimeProvider? clock = null)
  {
    this.http = http;
    secretKeyResolver = () => secretKey ?? config?["STRIPE_SECRET_KEY"];
    webhookSecretResolver = () => webhookSecret ?? config?["STRIPE_IDENTITY_WEBHOOK_SECRET"];
    apiBase = (apiBaseUrl ?? DefaultApiBase).TrimEnd('/');
    this.apiVersion = apiVersion ?? DefaultApiVersion;
    this.webhookToleranceSeconds = webhookToleranceSeconds;
    this.clock = clock ?? TimeProvider.System;
  }

  static string MapStatus(string? raw) => raw switch
  {
    "verified" => "verified",
    "canceled" => "canceled",
    "processing" => "processing",
    "requires_input" or "requires_action" => "requires_input",
    _ => "pending",
  };

  static string? MapType(string? raw) => raw is "document" or "id_number" or "address" ? raw : null;

  static string? MapWebhookEventType(string? raw) => raw switch
  {
    "identity.verification_session.verified" => "verification.verified",
    "identity.verification_session.requires_input" => "verification.requires_input",
    "identity.verification_session.canceled" => "verification.canceled",
    _ => null,
  };

  public static void VerifyStripeSignature(string payload, string? signatureHeader, string secret, int toleranceSeconds, long nowMs)
  {
    if (string.IsNullOrEmpty(signatureHeader))
      throw new InvalidOperationException("Stripe Identity webhook signature missing");
    long? timestamp = null;
    var signatures = new List<string>();
    foreach (var pair in signatureHeader.Split(','))
    {
      var eq = pair.IndexOf('=');
      if (eq < 0) continue;
      var k = pair[..eq].Trim();
      var v = pair[(eq + 1)..].Trim();
      if (k == "t" && long.TryParse(v, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed))
        timestamp = parsed;
      else if (k == "v1" && v.Length > 0)
        signatures.Add(v.ToLowerInvariant());
    }
    if (timestamp == null || signatures.Count == 0)
      throw new InvalidOperationException("Stripe Identity webhook signature malformed");
    var age = Math.Abs(nowMs / 1000 - timestamp.Value);
    if (age > toleranceSeconds)
      throw new InvalidOperationException("Stripe Identity webhook signature expired");

    var signed = Encoding.UTF8.GetBytes($"{timestamp.Value}.{payload}");
    var expected = Encoding.UTF8.GetBytes(Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), signed)));
    foreach (var candidate in signatures)
    {
      var candBytes = Encoding.UTF8.GetBytes(candidate);
      if (candBytes.Length == expected.Length && CryptographicOperations.FixedTimeEquals(candBytes, expected))
        return;
    }
    throw new InvalidOperationException("Stripe Identity webhook signature mismatch");
  }

  async Task<JsonObject> StripeSendAsync(HttpMethod method, string path, string scope, Dictionary<string, string>? form = null)
  {
    var key = secretKeyResolver();
    if (string.IsNullOrEmpty(key))
      throw new ConfigNotConfiguredException("STRIPE_SECRET_KEY is not configured for identity verification.");
    using var req = new HttpRequestMessage(method, $"{apiBase}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    req.Headers.TryAddWithoutValidation("Stripe-Version", apiVersion);
    if (form != null) req.Content = new FormUrlEncodedContent(form);

    using var res = await http.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    if (!res.IsSuccessStatusCode)
    {
      string? code = null;
      try { code = JsonNode.Parse(text)?["error"]?["code"]?.GetValue<string>(); } catch { }
      var msg = $"Stripe Identity {scope} failed status={(int)res.StatusCode}";
      if (!string.IsNullOrEmpty(code)) msg += $" code={code}";
      throw new InvalidOperationException(msg);
    }
    return JsonNode.Parse(text)!.AsObject();
  }

  static JsonObject ToStatus(JsonObject raw)
  {
    var id = raw["id"]?.GetValue<string>() ?? throw new InvalidOperationException("Stripe Identity getStatus failed: missing id in response");
    var outObj = new JsonObject
    {
      ["sessionId"] = id,
      ["status"] = MapStatus(raw["status"]?.GetValue<string>()),
    };
    if (MapType(raw["type"]?.GetValue<string>()) is { } t) outObj["type"] = t;
    if (raw["last_error"]?["code"]?.GetValue<string>() is { Length: > 0 } code) outObj["lastErrorCode"] = code;
    if (raw["last_error"]?["reason"]?.GetValue<string>() is { Length: > 0 } reason) outObj["lastErrorReason"] = reason;
    return outObj;
  }

  public async Task<JsonElement> CreateVerificationSession(JsonElement options)
  {
    var type = options.GetProperty("type").GetString()!;
    var userId = options.GetProperty("userId").GetString()!;
    var form = new Dictionary<string, string>
    {
      ["type"] = type,
      ["metadata[molecule_user_id]"] = userId,
      ["metadata[molecule_verification_type]"] = type,
    };
    if (options.TryGetProperty("returnUrl", out var ru) && ru.ValueKind == JsonValueKind.String)
      form["return_url"] = ru.GetString()!;
    if (options.TryGetProperty("metadata", out var meta) && meta.ValueKind == JsonValueKind.Object)
      foreach (var prop in meta.EnumerateObject()) form[$"metadata[{prop.Name}]"] = prop.Value.GetString() ?? prop.Value.ToString();

    var raw = await StripeSendAsync(HttpMethod.Post, "/v1/identity/verification_sessions", "createSession", form);
    var id = raw["id"]?.GetValue<string>() ?? throw new InvalidOperationException("Stripe Identity createSession failed: missing id in response");
    var outObj = new JsonObject
    {
      ["sessionId"] = id,
      ["url"] = raw["url"]?.DeepClone(),
    };
    if (raw["expires_at"]?.GetValueKind() == JsonValueKind.Number)
      outObj["expiresAt"] = raw["expires_at"]!.GetValue<long>() * 1000L;
    return AmadeusClient.ToElement(outObj);
  }

  public async Task<JsonElement> GetVerificationStatus(string sessionId)
  {
    var raw = await StripeSendAsync(HttpMethod.Get, $"/v1/identity/verification_sessions/{Uri.EscapeDataString(sessionId)}", "getStatus");
    return AmadeusClient.ToElement(ToStatus(raw));
  }

  public async Task<JsonElement> CancelVerificationSession(string sessionId)
  {
    var raw = await StripeSendAsync(HttpMethod.Post, $"/v1/identity/verification_sessions/{Uri.EscapeDataString(sessionId)}/cancel", "cancelSession");
    return AmadeusClient.ToElement(ToStatus(raw));
  }

  public Task<JsonElement> ProcessWebhook(JsonElement headers, JsonElement body)
  {
    var secret = webhookSecretResolver();
    if (string.IsNullOrEmpty(secret))
      throw new ConfigNotConfiguredException("STRIPE_IDENTITY_WEBHOOK_SECRET is not configured for identity verification webhooks.");

    string? sig = null;
    if (headers.ValueKind == JsonValueKind.Object)
    {
      foreach (var prop in headers.EnumerateObject())
      {
        if (string.Equals(prop.Name, "stripe-signature", StringComparison.OrdinalIgnoreCase))
        {
          sig = prop.Value.ValueKind == JsonValueKind.Array ? prop.Value[0].GetString() : prop.Value.GetString();
          break;
        }
      }
    }
    var rawBody = body.ValueKind == JsonValueKind.String ? body.GetString()! : body.GetRawText();
    VerifyStripeSignature(rawBody, sig, secret, webhookToleranceSeconds, clock.GetUtcNow().ToUnixTimeMilliseconds());

    var ev = JsonNode.Parse(rawBody)?.AsObject() ?? throw new ArgumentException("Stripe Identity webhook payload is not valid JSON");
    var rawType = ev["type"]?.GetValue<string>();
    var normalizedType = MapWebhookEventType(rawType)
      ?? throw new InvalidOperationException($"Stripe Identity webhook event type not supported: {rawType ?? ""}");
    var session = ev["data"]?["object"] as JsonObject ?? new JsonObject();
    var sessionId = session["id"]?.GetValue<string>()
      ?? throw new InvalidOperationException("Stripe Identity webhook payload missing session id");

    var result = new JsonObject
    {
      ["type"] = normalizedType,
      ["sessionId"] = sessionId,
      ["raw"] = ev.DeepClone(),
    };
    if (session["metadata"] is JsonObject meta)
    {
      if (meta["molecule_user_id"]?.GetValue<string>() is { Length: > 0 } uid) result["userId"] = uid;
      result["metadata"] = meta.DeepClone();
    }
    if (MapType(session["type"]?.GetValue<string>()) is { } vt) result["verificationType"] = vt;
    if (session["last_error"]?["code"]?.GetValue<string>() is { Length: > 0 } errCode) result["lastErrorCode"] = errCode;
    if (session["last_error"]?["reason"]?.GetValue<string>() is { Length: > 0 } errReason) result["lastErrorReason"] = errReason;
    return Task.FromResult(AmadeusClient.ToElement(result));
  }
}
