using System.Collections.Concurrent;
using System.Globalization;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;

namespace Molecule.Core;

internal static class EmailVendorHelpers
{
  internal static readonly JsonSerializerOptions WireJson = new()
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };

  internal static string EncodeUriComponent(string value) =>
    Uri.EscapeDataString(value)
      .Replace("%21", "!")
      .Replace("%27", "'")
      .Replace("%28", "(")
      .Replace("%29", ")")
      .Replace("%2A", "*");

  internal static string? GetHeader(JsonElement headers, string name)
  {
    if (headers.ValueKind != JsonValueKind.Object) return null;
    foreach (var prop in headers.EnumerateObject())
    {
      if (!prop.Name.Equals(name, StringComparison.OrdinalIgnoreCase)) continue;
      return HeaderToString(prop.Value);
    }
    return null;
  }

  internal static string? HeaderToString(JsonElement value) => value.ValueKind switch
  {
    JsonValueKind.String => value.GetString(),
    JsonValueKind.Array => string.Join(", ", value.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString())),
    _ => null
  };

  internal static byte[] LenientBase64Decode(string input)
  {
    if (string.IsNullOrEmpty(input)) return [];
    var sb = new StringBuilder(input.Length);
    foreach (var c in input)
    {
      if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c is '+' or '/')
        sb.Append(c);
      else if (c == '-')
        sb.Append('+');
      else if (c == '_')
        sb.Append('/');
      else if (c == '=')
        break;
    }
    var rem = sb.Length % 4;
    if (rem == 1) sb.Length -= 1;
    else if (rem == 2) sb.Append("==");
    else if (rem == 3) sb.Append('=');
    if (sb.Length == 0) return [];
    try { return Convert.FromBase64String(sb.ToString()); }
    catch (FormatException) { return []; }
  }

  internal static string FormatIsoUtc(DateTimeOffset dt) =>
    dt.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  internal static long? ParseLeadingInt(string? raw)
  {
    if (string.IsNullOrEmpty(raw)) return null;
    var m = Regex.Match(raw, @"^\s*[+-]?[0-9]+");
    return m.Success && long.TryParse(m.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) ? n : null;
  }

  internal static JsonNode? ParseBodyToNode(object body) => body switch
  {
    byte[] bytes => JsonNode.Parse(Encoding.UTF8.GetString(bytes)),
    ReadOnlyMemory<byte> mem => JsonNode.Parse(Encoding.UTF8.GetString(mem.Span)),
    string raw => JsonNode.Parse(raw),
    JsonElement elem => JsonNode.Parse(elem.GetRawText()),
    JsonNode node => node.DeepClone(),
    _ => JsonSerializer.SerializeToNode(body, JsonSerializerOptions.Web)
  };
}

public sealed class ResendApiError : Exception
{
  public int Status { get; }
  public string? Code { get; }
  public JsonObject? Body { get; }

  public ResendApiError(int status, JsonObject? body, string rawBody)
    : base(FormatMessage(status, body, rawBody))
  {
    Status = status;
    Code = body?["name"]?.GetValueKind() == JsonValueKind.String ? body["name"]!.GetValue<string>() : null;
    Body = body;
  }

  private static string FormatMessage(int status, JsonObject? body, string rawBody)
  {
    var bodyMsg = body?["message"]?.GetValueKind() == JsonValueKind.String ? body["message"]!.GetValue<string>() : null;
    var bodyName = body?["name"]?.GetValueKind() == JsonValueKind.String ? body["name"]!.GetValue<string>() : null;
    var detail = bodyMsg ?? (rawBody.Trim() is { Length: > 0 } t ? t : "no response body");
    return $"Resend API error {status}{(string.IsNullOrEmpty(bodyName) ? "" : $" ({bodyName})")}: {detail}";
  }
}

public sealed class ResendEmailTransport : IEmailTransport
{
  public const string DefaultBaseUrl = "https://api.resend.com";

  private static readonly Regex UnquotedNameRegex = new(@"^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~.]*\z", RegexOptions.Compiled);
  private static readonly Secrets DefaultSecrets = new(new Bonds([]), new InstalledBonds(["@molecule/api-emails-resend"]));

  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly Secrets? secrets;
  private readonly AnalyticsApi? analytics;

  public ResendEmailTransport(
    HttpClient http,
    IConfiguration? config = null,
    Secrets? secrets = null,
    AnalyticsApi? analytics = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    this.secrets = secrets;
    this.analytics = analytics;
  }

  private ConfigNotConfiguredException NotConfigured(string key, string capability) =>
    secrets?.GetSecretDefinition(key) != null
      ? secrets.ConfigNotConfiguredError(key, capability)
      : DefaultSecrets.ConfigNotConfiguredError(key, capability);

  public static string FormatAddress(EmailAddress addr)
  {
    if (addr.Name == null) return addr.Address;
    var name = Regex.Replace(addr.Name, @"[\r\n]+", " ").Trim();
    if (name.Length == 0) return addr.Address;
    var display = UnquotedNameRegex.IsMatch(name)
      ? name
      : "\"" + name.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    return $"{display} <{addr.Address}>";
  }

  private string ResolveFrom(EmailAddress? from)
  {
    if (from != null && !string.IsNullOrWhiteSpace(from.Address))
      return FormatAddress(from);
    var fallback = readEnv("RESEND_FROM")?.Trim();
    if (!string.IsNullOrEmpty(fallback)) return fallback;
    throw NotConfigured("RESEND_FROM", "email sending");
  }

  private static byte[] AttachmentBytes(EmailAttachment att) => att.Content switch
  {
    byte[] bytes => bytes,
    ReadOnlyMemory<byte> mem => mem.ToArray(),
    string text => (att.Encoding?.ToLowerInvariant()) switch
    {
      "base64" => EmailVendorHelpers.LenientBase64Decode(text),
      "base64url" => EmailVendorHelpers.LenientBase64Decode(text),
      "hex" => Convert.FromHexString(text),
      "binary" or "latin1" => Encoding.Latin1.GetBytes(text),
      "ascii" => Encoding.ASCII.GetBytes(text),
      "utf16le" or "utf-16le" or "ucs2" or "ucs-2" => Encoding.Unicode.GetBytes(text),
      _ => Encoding.UTF8.GetBytes(text)
    },
    _ => throw new InvalidOperationException("Stream attachments are not supported by the Resend provider")
  };

  private static JsonArray ToResendAttachments(EmailAttachment[] attachments)
  {
    var arr = new JsonArray();
    foreach (var att in attachments)
    {
      var item = new JsonObject
      {
        ["content"] = Convert.ToBase64String(AttachmentBytes(att)),
        ["filename"] = att.Filename
      };
      if (!string.IsNullOrEmpty(att.ContentType)) item["content_type"] = att.ContentType;
      if (!string.IsNullOrEmpty(att.Cid)) item["content_id"] = att.Cid;
      arr.Add(item);
    }
    return arr;
  }

  private static JsonObject? ToErrorBody(JsonNode? parsed)
  {
    if (parsed is not JsonObject obj) return null;
    var res = new JsonObject
    {
      ["statusCode"] = obj["statusCode"]?.GetValueKind() == JsonValueKind.Number ? obj["statusCode"]!.DeepClone() : null
    };
    if (obj["message"]?.GetValueKind() == JsonValueKind.String) res["message"] = obj["message"]!.GetValue<string>();
    if (obj["name"]?.GetValueKind() == JsonValueKind.String) res["name"] = obj["name"]!.GetValue<string>();
    return res;
  }

  public async Task<(int Status, string? Id)> SendRawAsync(JsonObject request, CancellationToken cancel = default)
  {
    try
    {
      var apiKey = readEnv("RESEND_API_KEY");
      if (string.IsNullOrEmpty(apiKey))
        throw NotConfigured("RESEND_API_KEY", "email sending");

      var headerValues = new List<string?>();
      if (request["from"]?.GetValueKind() == JsonValueKind.String) headerValues.Add(request["from"]!.GetValue<string>());
      foreach (var arrKey in new[] { "to", "cc", "bcc" })
      {
        if (request[arrKey] is JsonArray list)
          foreach (var item in list)
            if (item?.GetValueKind() == JsonValueKind.String) headerValues.Add(item.GetValue<string>());
      }
      if (request["reply_to"]?.GetValueKind() == JsonValueKind.String) headerValues.Add(request["reply_to"]!.GetValue<string>());
      if (request["subject"]?.GetValueKind() == JsonValueKind.String) headerValues.Add(request["subject"]!.GetValue<string>());

      if (headerValues.Any(v => v != null && v.IndexOfAny(['\r', '\n']) >= 0))
        throw new ArgumentException("Email addresses and subjects must fit on one line");

      var rawBase = readEnv("RESEND_BASE_URL");
      var baseUrl = (string.IsNullOrEmpty(rawBase) ? DefaultBaseUrl : rawBase).TrimEnd('/');
      var targetUri = new Uri($"{baseUrl}/emails", UriKind.Absolute);

      using var req = new HttpRequestMessage(HttpMethod.Post, targetUri);
      req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
      req.Content = new StringContent(request.ToJsonString(EmailVendorHelpers.WireJson), Encoding.UTF8, "application/json");

      using var response = await http.SendAsync(req, cancel);
      var status = (int)response.StatusCode;
      if (status is >= 300 and < 400 || (response.RequestMessage?.RequestUri is { } finalUri && finalUri != targetUri))
        throw new HttpRequestException("fetch failed", null, response.StatusCode);

      var text = await response.Content.ReadAsStringAsync(cancel);
      JsonNode? parsed = null;
      if (text.Length > 0)
      {
        try { parsed = JsonNode.Parse(text); }
        catch (JsonException) { parsed = null; }
      }

      if (!response.IsSuccessStatusCode)
        throw new ResendApiError(status, ToErrorBody(parsed), text);

      var id = parsed is JsonObject okObj && okObj["id"]?.GetValueKind() == JsonValueKind.String
        ? okObj["id"]!.GetValue<string>()
        : null;
      return (status, id);
    }
    catch (Exception e) when (!cancel.IsCancellationRequested)
    {
      var name = e is ResendApiError api ? $"ResendHttp{api.Status}" : "ResendError";
      if (analytics != null) await analytics.TrackBondFailure("emails-resend", "send", new { name });
      throw;
    }
  }

  public async Task SendAsync(Mail mail, CancellationToken cancel = default) =>
    await SendMailAsync(new EmailMessage(mail.From, [mail.To], mail.Subject, mail.Text), cancel);

  public Task<EmailSendResult> SendMail(EmailMessage message) => SendMailAsync(message, default);

  public async Task<EmailSendResult> SendMailAsync(EmailMessage message, CancellationToken cancel = default)
  {
    JsonObject request;
    try
    {
      var apiKey = readEnv("RESEND_API_KEY");
      if (string.IsNullOrEmpty(apiKey))
        throw NotConfigured("RESEND_API_KEY", "email sending");

      var from = ResolveFrom(message.From);
      request = new JsonObject
      {
        ["from"] = from,
        ["to"] = new JsonArray(message.To.Select(a => (JsonNode)JsonValue.Create(FormatAddress(a))!).ToArray()),
        ["subject"] = message.Subject
      };
      if (!string.IsNullOrEmpty(message.Text)) request["text"] = message.Text;
      if (!string.IsNullOrEmpty(message.Html)) request["html"] = message.Html;
      if (message.Cc is { Length: > 0 })
        request["cc"] = new JsonArray(message.Cc.Select(a => (JsonNode)JsonValue.Create(FormatAddress(a))!).ToArray());
      if (message.Bcc is { Length: > 0 })
        request["bcc"] = new JsonArray(message.Bcc.Select(a => (JsonNode)JsonValue.Create(FormatAddress(a))!).ToArray());
      if (message.ReplyTo != null)
        request["reply_to"] = FormatAddress(message.ReplyTo);
      if (message.Attachments is { Length: > 0 })
        request["attachments"] = ToResendAttachments(message.Attachments);
    }
    catch (Exception)
    {
      if (analytics != null)
        await analytics.TrackBondFailure("emails-resend", "prepare", new { name = "EmailConfigurationOrMessageError" });
      throw;
    }

    var (status, id) = await SendRawAsync(request, cancel);
    return new EmailSendResult(
      message.To.Select(a => a.Address).ToArray(),
      [],
      id,
      status.ToString(CultureInfo.InvariantCulture));
  }
}

public sealed class AgentMailApiError : Exception
{
  public int StatusCode { get; }
  public string? Code { get; }
  public string? ErrorName { get; }
  public string? Fix { get; }
  public int? RetryAfterSeconds { get; }

  public AgentMailApiError(
    string message,
    int statusCode,
    string? code = null,
    string? errorName = null,
    string? fix = null,
    int? retryAfterSeconds = null)
    : base(message)
  {
    StatusCode = statusCode;
    Code = code;
    ErrorName = errorName;
    Fix = fix;
    RetryAfterSeconds = retryAfterSeconds;
  }
}

public sealed class AgentMailInbound : IReplyEmail
{
  public const int DefaultReplayWindowSeconds = 300;
  public const string DefaultBaseUrl = "https://api.agentmail.to";
  public const string WebhookSecretPrefix = "whsec_";
  public const string SignatureVersion = "v1";
  public const int ApiRequestTimeoutMs = 15_000;
  public const int AttachmentDownloadTimeoutMs = 60_000;
  private const int InboxMemoLimit = 1000;
  private const string InboundEventPrefix = "message.received";

  private static readonly Secrets DefaultSecrets = new(new Bonds([]), new InstalledBonds(["@molecule/api-emails-inbound-agentmail"]));

  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly Secrets? secrets;
  private readonly TimeProvider clock;
  private readonly Lock memoGate = new();
  private readonly OrderedDictionary<string, string> inboxByEmailId = new(StringComparer.Ordinal);

  public AgentMailInbound(
    HttpClient http,
    IConfiguration? config = null,
    Secrets? secrets = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    this.secrets = secrets;
    this.clock = clock ?? TimeProvider.System;
  }

  public void ResetInboxMemo()
  {
    lock (memoGate) inboxByEmailId.Clear();
  }

  private void RememberInbox(string emailId, string inboxId)
  {
    lock (memoGate)
    {
      if (!inboxByEmailId.ContainsKey(emailId) && inboxByEmailId.Count >= InboxMemoLimit)
        inboxByEmailId.RemoveAt(0);
      inboxByEmailId[emailId] = inboxId;
    }
  }

  private string? LookupMemoizedInbox(string emailId)
  {
    lock (memoGate)
      return inboxByEmailId.TryGetValue(emailId, out var id) ? id : null;
  }

  private ConfigNotConfiguredException NotConfigured(string key, string capability) =>
    secrets?.GetSecretDefinition(key) != null
      ? secrets.ConfigNotConfiguredError(key, capability)
      : DefaultSecrets.ConfigNotConfiguredError(key, capability);

  private string GetApiKey()
  {
    var key = readEnv("AGENTMAIL_API_KEY");
    if (string.IsNullOrEmpty(key)) throw NotConfigured("AGENTMAIL_API_KEY", "inbound email");
    return key;
  }

  private string GetWebhookSecret()
  {
    var secret = readEnv("AGENTMAIL_WEBHOOK_SECRET");
    if (string.IsNullOrEmpty(secret)) throw NotConfigured("AGENTMAIL_WEBHOOK_SECRET", "inbound email");
    return secret;
  }

  private string GetBaseUrl()
  {
    var raw = readEnv("AGENTMAIL_BASE_URL")?.Trim();
    return (string.IsNullOrEmpty(raw) ? DefaultBaseUrl : raw).TrimEnd('/');
  }

  private long GetReplayWindowSeconds()
  {
    var parsed = EmailVendorHelpers.ParseLeadingInt(readEnv("AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS"));
    return parsed is > 0 ? parsed.Value : DefaultReplayWindowSeconds;
  }

  private string? GetConfiguredInboxId()
  {
    var raw = readEnv("AGENTMAIL_INBOX_ID")?.Trim();
    return string.IsNullOrEmpty(raw) ? null : raw;
  }

  public static string MessagePath(string inboxId, string messageId) =>
    $"/v0/inboxes/{EmailVendorHelpers.EncodeUriComponent(inboxId)}/messages/{EmailVendorHelpers.EncodeUriComponent(messageId)}";

  public static byte[] DecodeWebhookSecret(string secret)
  {
    var trimmed = secret.Trim();
    var encoded = trimmed.StartsWith(WebhookSecretPrefix, StringComparison.Ordinal)
      ? trimmed[WebhookSecretPrefix.Length..]
      : trimmed;
    return EmailVendorHelpers.LenientBase64Decode(encoded);
  }

  public static byte[] BuildSignedContent(string id, string timestamp, ReadOnlySpan<byte> body)
  {
    var prefix = Encoding.UTF8.GetBytes($"{id}.{timestamp}.");
    var combined = new byte[prefix.Length + body.Length];
    prefix.CopyTo(combined, 0);
    body.CopyTo(combined.AsSpan(prefix.Length));
    return combined;
  }

  public static string[] ParseSignatureHeader(string? value)
  {
    if (string.IsNullOrEmpty(value)) return [];
    var result = new List<string>();
    foreach (var entry in Regex.Split(value, @"\s+"))
    {
      var sep = entry.IndexOf(',');
      if (sep <= 0) continue;
      var version = entry[..sep];
      var sig = entry[(sep + 1)..];
      if (version == SignatureVersion && sig.Length > 0) result.Add(sig);
    }
    return result.ToArray();
  }

  public static bool SafeEqualBase64(string a, string b)
  {
    var left = EmailVendorHelpers.LenientBase64Decode(a);
    var right = EmailVendorHelpers.LenientBase64Decode(b);
    return left.Length > 0 && left.Length == right.Length && CryptographicOperations.FixedTimeEquals(left, right);
  }

  public static string[] NormalizeAddressList(JsonNode? value)
  {
    if (value == null) return [];
    var items = value is JsonArray arr ? arr : new JsonArray(value.DeepClone());
    var result = new List<string>();
    foreach (var item in items)
    {
      if (item?.GetValueKind() != JsonValueKind.String) continue;
      var trimmed = item.GetValue<string>().Trim();
      if (trimmed.Length > 0) result.Add(trimmed);
    }
    return result.ToArray();
  }

  public static JsonObject LowercaseHeaderMap(JsonNode? value)
  {
    var result = new JsonObject();
    if (value is not JsonObject map) return result;
    foreach (var (rawKey, rawVal) in map)
    {
      var values = new List<string>();
      if (rawVal is JsonArray arr)
      {
        foreach (var item in arr)
          if (item?.GetValueKind() == JsonValueKind.String) values.Add(item.GetValue<string>());
      }
      else if (rawVal?.GetValueKind() == JsonValueKind.String)
      {
        values.Add(rawVal.GetValue<string>());
      }
      var name = rawKey.ToLowerInvariant();
      foreach (var entry in values)
      {
        if (!result.ContainsKey(name)) result[name] = entry;
        else if (result[name] is JsonArray existing) existing.Add(entry);
        else result[name] = new JsonArray(result[name]!.DeepClone(), entry);
      }
    }
    return result;
  }

  public static string? UnwrapMessageId(JsonNode? value)
  {
    if (value?.GetValueKind() != JsonValueKind.String) return null;
    var trimmed = value.GetValue<string>().Trim();
    return trimmed.Length == 0 ? null : Regex.Replace(trimmed, @"^<|>$", "");
  }

  public static int? ParseRetryAfterSeconds(string? value, TimeProvider? clock = null)
  {
    if (string.IsNullOrEmpty(value)) return null;
    var trimmed = value.Trim();
    if (Regex.IsMatch(trimmed, @"^\d+\z") && int.TryParse(trimmed, NumberStyles.None, CultureInfo.InvariantCulture, out var delta))
      return delta;
    if (DateTimeOffset.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at))
    {
      var now = (clock ?? TimeProvider.System).GetUtcNow();
      return Math.Max(0, (int)Math.Ceiling((at - now).TotalSeconds));
    }
    return null;
  }

  private static DateTimeOffset? ParseTimestamp(JsonNode? value)
  {
    if (value?.GetValueKind() != JsonValueKind.String) return null;
    var str = value.GetValue<string>();
    if (str.Length == 0) return null;
    return DateTimeOffset.TryParse(str, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dt)
      ? dt.ToUniversalTime()
      : null;
  }

  private async Task<AgentMailApiError> ToApiErrorAsync(HttpResponseMessage response, string method, string path)
  {
    string text = "";
    try { text = await response.Content.ReadAsStringAsync(); }
    catch { text = ""; }

    JsonObject? envelope = null;
    if (text.Length > 0)
    {
      try { envelope = JsonNode.Parse(text) as JsonObject; }
      catch (JsonException) { envelope = null; }
    }

    var code = envelope?["code"]?.GetValueKind() == JsonValueKind.String ? envelope["code"]!.GetValue<string>() : null;
    var errorName = envelope?["name"]?.GetValueKind() == JsonValueKind.String ? envelope["name"]!.GetValue<string>() : null;
    var fix = envelope?["fix"]?.GetValueKind() == JsonValueKind.String ? envelope["fix"]!.GetValue<string>() : null;
    var envMsg = envelope?["message"]?.GetValueKind() == JsonValueKind.String ? envelope["message"]!.GetValue<string>() : null;
    var trimmed = text.Trim();
    var snippet = trimmed.Length > 200 ? trimmed[..200] : trimmed;
    var detail = !string.IsNullOrEmpty(envMsg)
      ? envMsg
      : !string.IsNullOrEmpty(snippet)
        ? snippet
        : !string.IsNullOrEmpty(response.ReasonPhrase)
          ? response.ReasonPhrase
          : "no response body";

    var status = (int)response.StatusCode;
    var message = $"AgentMail {method} {path} failed with HTTP {status}{(code != null ? $" ({code})" : "")}: {detail}{(fix != null ? $" {fix}" : "")}";
    var retryHeader = response.Headers.TryGetValues("Retry-After", out var vals) ? vals.FirstOrDefault() : null;
    return new AgentMailApiError(message, status, code, errorName, fix, ParseRetryAfterSeconds(retryHeader, clock));
  }

  private async Task<JsonObject> RequestJsonAsync(HttpMethod method, string path, JsonNode? body = null)
  {
    var apiKey = GetApiKey();
    using var req = new HttpRequestMessage(method, $"{GetBaseUrl()}{path}");
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
    req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    if (body != null)
      req.Content = new StringContent(body.ToJsonString(EmailVendorHelpers.WireJson), Encoding.UTF8, "application/json");

    using var cts = new CancellationTokenSource(ApiRequestTimeoutMs);
    using var res = await http.SendAsync(req, cts.Token);
    if (!res.IsSuccessStatusCode) throw await ToApiErrorAsync(res, method.Method, path);
    var json = await res.Content.ReadAsStringAsync(cts.Token);
    return JsonNode.Parse(json)?.AsObject() ?? new JsonObject();
  }

  private async Task<byte[]> DownloadAttachmentAsync(string inboxId, string messageId, string attachmentId)
  {
    var metaPath = $"{MessagePath(inboxId, messageId)}/attachments/{EmailVendorHelpers.EncodeUriComponent(attachmentId)}";
    var meta = await RequestJsonAsync(HttpMethod.Get, metaPath);
    var downloadUrl = meta["download_url"]?.GetValueKind() == JsonValueKind.String ? meta["download_url"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(downloadUrl))
      throw new InvalidOperationException($"AgentMail returned no download_url for attachment {attachmentId} of message {messageId}.");

    // Presigned URLs must NOT carry an Authorization header.
    using var req = new HttpRequestMessage(HttpMethod.Get, downloadUrl);
    using var cts = new CancellationTokenSource(AttachmentDownloadTimeoutMs);
    using var res = await http.SendAsync(req, cts.Token);
    if (!res.IsSuccessStatusCode)
    {
      var retryHeader = res.Headers.TryGetValues("Retry-After", out var vals) ? vals.FirstOrDefault() : null;
      throw new AgentMailApiError(
        $"AgentMail attachment download for {attachmentId} failed with HTTP {(int)res.StatusCode}.",
        (int)res.StatusCode,
        retryAfterSeconds: ParseRetryAfterSeconds(retryHeader, clock));
    }
    return await res.Content.ReadAsByteArrayAsync(cts.Token);
  }

  public Task<bool> VerifySignature(JsonElement headers, ReadOnlyMemory<byte> body)
  {
    var secret = GetWebhookSecret();
    var id = EmailVendorHelpers.GetHeader(headers, "svix-id") ?? EmailVendorHelpers.GetHeader(headers, "webhook-id");
    var timestamp = EmailVendorHelpers.GetHeader(headers, "svix-timestamp") ?? EmailVendorHelpers.GetHeader(headers, "webhook-timestamp");
    var signatureHeader = EmailVendorHelpers.GetHeader(headers, "svix-signature") ?? EmailVendorHelpers.GetHeader(headers, "webhook-signature");

    if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(timestamp) || string.IsNullOrEmpty(signatureHeader))
      return Task.FromResult(false);

    if (!Regex.IsMatch(timestamp, @"^\d+\z") || !long.TryParse(timestamp, NumberStyles.None, CultureInfo.InvariantCulture, out var ts))
      return Task.FromResult(false);

    var nowSeconds = clock.GetUtcNow().ToUnixTimeSeconds();
    if (Math.Abs(nowSeconds - ts) > GetReplayWindowSeconds())
      return Task.FromResult(false);

    var key = DecodeWebhookSecret(secret);
    if (key.Length == 0) return Task.FromResult(false);

    var expected = Convert.ToBase64String(HMACSHA256.HashData(key, BuildSignedContent(id, timestamp, body.Span)));
    var matched = ParseSignatureHeader(signatureHeader).Any(candidate => SafeEqualBase64(expected, candidate));
    return Task.FromResult(matched);
  }

  public async Task<JsonElement> ParseWebhookPayload(JsonElement headers, object body)
  {
    JsonNode? parsed;
    try
    {
      parsed = EmailVendorHelpers.ParseBodyToNode(body);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("AgentMail webhook body is not valid JSON.", ex);
    }

    if (parsed is not JsonObject evt)
      throw new InvalidOperationException("AgentMail webhook payload is not a JSON object.");

    var eventType = evt["event_type"]?.GetValueKind() == JsonValueKind.String ? evt["event_type"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(eventType))
      throw new InvalidOperationException("AgentMail webhook payload has no `event_type`.");

    if (!eventType.StartsWith(InboundEventPrefix, StringComparison.Ordinal))
      throw new InvalidOperationException(
        $"AgentMail event \"{eventType}\" is not an inbound message — register this webhook URL for `message.received` (and, if wanted, its .spam/.blocked/.unauthenticated variants) only.");

    if (evt["message"] is not JsonObject msgObj ||
        msgObj["inbox_id"]?.GetValueKind() != JsonValueKind.String ||
        msgObj["inbox_id"]!.GetValue<string>().Length == 0 ||
        msgObj["message_id"]?.GetValueKind() != JsonValueKind.String ||
        msgObj["message_id"]!.GetValue<string>().Length == 0)
    {
      throw new InvalidOperationException(
        "AgentMail webhook payload has no `message` with string `inbox_id` and `message_id`.");
    }

    var message = msgObj.DeepClone().AsObject();
    var inboxId = message["inbox_id"]!.GetValue<string>();
    var rawMessageId = message["message_id"]!.GetValue<string>();

    var configuredInboxId = GetConfiguredInboxId();
    if (configuredInboxId != null && inboxId != configuredInboxId)
    {
      throw new InvalidOperationException(
        $"AgentMail webhook is for inbox \"{inboxId}\", not the configured AGENTMAIL_INBOX_ID — scope the webhook to this inbox (inbox_ids on the webhook) or unset AGENTMAIL_INBOX_ID.");
    }

    if (message["text"]?.GetValueKind() != JsonValueKind.String && message["html"]?.GetValueKind() != JsonValueKind.String)
    {
      var full = await RequestJsonAsync(HttpMethod.Get, MessagePath(inboxId, rawMessageId));
      foreach (var (k, v) in full) message[k] = v?.DeepClone();
      message["inbox_id"] = inboxId;
      message["message_id"] = rawMessageId;
    }

    var fromNode = message["from"] ?? message["from_"];
    var from = NormalizeAddressList(fromNode).FirstOrDefault() ?? "";
    var subject = message["subject"]?.GetValueKind() == JsonValueKind.String ? message["subject"]!.GetValue<string>() : "";
    var unwrappedId = UnwrapMessageId(message["message_id"]);
    var receivedAt = ParseTimestamp(message["timestamp"]) ?? ParseTimestamp(message["created_at"]) ?? clock.GetUtcNow();

    var email = new JsonObject
    {
      ["id"] = rawMessageId,
      ["from"] = from,
      ["to"] = JsonSerializer.SerializeToNode(NormalizeAddressList(message["to"])),
      ["subject"] = subject,
      ["headers"] = LowercaseHeaderMap(message["headers"]),
      ["receivedAt"] = EmailVendorHelpers.FormatIsoUtc(receivedAt)
    };

    var cc = NormalizeAddressList(message["cc"]);
    if (cc.Length > 0) email["cc"] = JsonSerializer.SerializeToNode(cc);
    if (message["text"]?.GetValueKind() == JsonValueKind.String) email["textBody"] = message["text"]!.GetValue<string>();
    if (message["html"]?.GetValueKind() == JsonValueKind.String) email["htmlBody"] = message["html"]!.GetValue<string>();

    if (message["attachments"] is JsonArray metas && metas.Count > 0)
    {
      var attachments = new JsonArray();
      foreach (var item in metas)
      {
        if (item is not JsonObject meta) continue;
        var attId = meta["attachment_id"]?.GetValueKind() == JsonValueKind.String ? meta["attachment_id"]!.GetValue<string>() : null;
        if (string.IsNullOrEmpty(attId)) continue;

        var content = await DownloadAttachmentAsync(inboxId, rawMessageId, attId);
        var filename = meta["filename"]?.GetValueKind() == JsonValueKind.String && meta["filename"]!.GetValue<string>().Length > 0
          ? meta["filename"]!.GetValue<string>()
          : attId;
        var contentType = meta["content_type"]?.GetValueKind() == JsonValueKind.String && meta["content_type"]!.GetValue<string>().Length > 0
          ? meta["content_type"]!.GetValue<string>()
          : "application/octet-stream";

        var att = new JsonObject
        {
          ["name"] = filename,
          ["contentType"] = contentType,
          ["contentBase64"] = Convert.ToBase64String(content)
        };
        if (meta["size"]?.GetValueKind() == JsonValueKind.Number && double.IsFinite(meta["size"]!.GetValue<double>()))
          att["sizeBytes"] = meta["size"]!.DeepClone();
        if (meta["content_id"]?.GetValueKind() == JsonValueKind.String && meta["content_id"]!.GetValue<string>().Length > 0)
          att["contentId"] = meta["content_id"]!.GetValue<string>();
        attachments.Add(att);
      }
      if (attachments.Count > 0) email["attachments"] = attachments;
    }

    if (!string.IsNullOrEmpty(unwrappedId)) email["messageId"] = unwrappedId;
    var inReplyTo = UnwrapMessageId(message["in_reply_to"]);
    if (!string.IsNullOrEmpty(inReplyTo)) email["inReplyTo"] = inReplyTo;

    var refs = NormalizeAddressList(message["references"])
      .Select(r => UnwrapMessageId(JsonValue.Create(r)))
      .Where(r => !string.IsNullOrEmpty(r))
      .Cast<string>()
      .ToArray();
    if (refs.Length > 0) email["references"] = JsonSerializer.SerializeToNode(refs);

    RememberInbox(rawMessageId, inboxId);
    return JsonSerializer.SerializeToElement(email, EmailVendorHelpers.WireJson);
  }

  public bool SupportsReply() => true;

  public async Task<JsonElement> ReplyTo(JsonElement email, JsonElement reply)
  {
    var emailId = email.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String ? idEl.GetString()! : "";
    var inboxId = GetConfiguredInboxId() ?? LookupMemoizedInbox(emailId);
    if (string.IsNullOrEmpty(inboxId))
    {
      throw new InvalidOperationException(
        $"Cannot reply to AgentMail message {emailId}: its inbox is unknown in this process. Set AGENTMAIL_INBOX_ID to the inbox_id that receives mail (required for replies sent from a later request or after a restart).");
    }

    var reqBody = new JsonObject();
    if (email.TryGetProperty("from", out var fromEl) && fromEl.ValueKind == JsonValueKind.String && fromEl.GetString() is { Length: > 0 } fromAddr)
      reqBody["to"] = fromAddr;
    if (reply.TryGetProperty("textBody", out var textEl) && textEl.ValueKind == JsonValueKind.String)
      reqBody["text"] = textEl.GetString()!;
    if (reply.TryGetProperty("htmlBody", out var htmlEl) && htmlEl.ValueKind == JsonValueKind.String)
      reqBody["html"] = htmlEl.GetString()!;
    if (reply.TryGetProperty("headers", out var hdrEl) && hdrEl.ValueKind == JsonValueKind.Object)
    {
      var custom = new JsonObject();
      foreach (var prop in hdrEl.EnumerateObject())
        if (prop.Value.ValueKind == JsonValueKind.String) custom[prop.Name] = prop.Value.GetString()!;
      if (custom.Count > 0) reqBody["headers"] = custom;
    }
    if (reply.TryGetProperty("attachments", out var attEl) && attEl.ValueKind == JsonValueKind.Array && attEl.GetArrayLength() > 0)
    {
      var attachments = new JsonArray();
      foreach (var item in attEl.EnumerateArray())
      {
        if (item.ValueKind != JsonValueKind.Object) continue;
        var a = new JsonObject();
        if (item.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String) a["filename"] = n.GetString()!;
        if (item.TryGetProperty("contentType", out var ct) && ct.ValueKind == JsonValueKind.String) a["content_type"] = ct.GetString()!;
        if (item.TryGetProperty("contentBase64", out var b64) && b64.ValueKind == JsonValueKind.String) a["content"] = b64.GetString()!;
        if (item.TryGetProperty("contentId", out var cid) && cid.ValueKind == JsonValueKind.String)
        {
          a["content_id"] = cid.GetString()!;
          a["content_disposition"] = "inline";
        }
        attachments.Add(a);
      }
      if (attachments.Count > 0) reqBody["attachments"] = attachments;
    }

    var result = await RequestJsonAsync(HttpMethod.Post, $"{MessagePath(inboxId, emailId)}/reply", reqBody);
    var replyId = result["message_id"]?.GetValueKind() == JsonValueKind.String ? result["message_id"]!.GetValue<string>() : "";
    return JsonSerializer.SerializeToElement(new { id = replyId });
  }
}

public sealed class SesInbound : IReplyEmail
{
  private const int CertFetchTimeoutMs = 5000;
  private static readonly Regex SnsSigningCertHostRegex =
    new(@"^sns\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com(?:\.cn)?\z", RegexOptions.Compiled);
  private static readonly Regex AccountIdRegex = new(@"^\d{12}\z", RegexOptions.Compiled);
  private static readonly Regex Rfc2047WordRegex =
    new(@"=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=", RegexOptions.Compiled);

  private static readonly string[] ConfirmationKeys =
    ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  private static readonly string[] NotificationKeys =
    ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"];

  private readonly Emails outbound;
  private readonly HttpClient http;
  private readonly Func<string, string?> readEnv;
  private readonly TimeProvider clock;
  private readonly ConcurrentDictionary<string, string> certCache = new(StringComparer.Ordinal);

  public SesInbound(
    Emails outbound,
    HttpClient http,
    IConfiguration? config = null,
    TimeProvider? clock = null,
    Func<string, string?>? env = null)
  {
    this.outbound = outbound;
    this.http = http;
    readEnv = env ?? (config != null ? k => config[k] : Environment.GetEnvironmentVariable);
    this.clock = clock ?? TimeProvider.System;
  }

  public void ResetSigningCertCache() => certCache.Clear();

  public static bool IsAllowedSigningCertUrl(string url)
  {
    if (string.IsNullOrEmpty(url)) return false;
    if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed)) return false;
    return parsed.Scheme == "https" &&
      SnsSigningCertHostRegex.IsMatch(parsed.Host.ToLowerInvariant()) &&
      parsed.AbsolutePath.EndsWith(".pem", StringComparison.OrdinalIgnoreCase);
  }

  public static string BuildSnsCanonicalString(JsonObject payload)
  {
    var type = payload["Type"]?.GetValueKind() == JsonValueKind.String ? payload["Type"]!.GetValue<string>() : null;
    var keys = type is "SubscriptionConfirmation" or "UnsubscribeConfirmation"
      ? ConfirmationKeys
      : NotificationKeys;
    var parts = new List<string>();
    foreach (var key in keys)
    {
      if (payload[key]?.GetValueKind() != JsonValueKind.String) continue;
      parts.Add(key);
      parts.Add(payload[key]!.GetValue<string>());
    }
    return string.Join("\n", parts) + "\n";
  }

  public static string[] SplitReferences(string? value)
  {
    if (string.IsNullOrEmpty(value)) return [];
    return Regex.Split(value, @"\s+")
      .Select(t => t.Trim())
      .Where(t => t.Length > 0)
      .ToArray();
  }

  public static string? UnwrapMessageId(string? value)
  {
    if (string.IsNullOrEmpty(value)) return null;
    var trimmed = value.Trim();
    return trimmed.Length == 0 ? null : Regex.Replace(trimmed, @"^<|>$", "");
  }

  private static string? TopicArnAccountId(string? arn)
  {
    if (string.IsNullOrEmpty(arn)) return null;
    var parts = arn.Split(':');
    if (parts.Length < 6) return null;
    return AccountIdRegex.IsMatch(parts[4]) ? parts[4] : null;
  }

  private static bool IsSnsPayload(JsonNode? node, out JsonObject payload)
  {
    if (node is JsonObject obj &&
        obj["Type"]?.GetValueKind() == JsonValueKind.String &&
        obj["MessageId"]?.GetValueKind() == JsonValueKind.String &&
        obj["Message"]?.GetValueKind() == JsonValueKind.String &&
        obj["Timestamp"]?.GetValueKind() == JsonValueKind.String &&
        obj["Signature"]?.GetValueKind() == JsonValueKind.String &&
        obj["SigningCertURL"]?.GetValueKind() == JsonValueKind.String &&
        obj["SignatureVersion"]?.GetValueKind() == JsonValueKind.String)
    {
      payload = obj;
      return true;
    }
    payload = null!;
    return false;
  }

  private async Task<string?> FetchSigningCertAsync(string url)
  {
    if (!IsAllowedSigningCertUrl(url)) return null;
    if (certCache.TryGetValue(url, out var cached)) return cached;
    try
    {
      using var cts = new CancellationTokenSource(CertFetchTimeoutMs);
      using var response = await http.GetAsync(url, cts.Token);
      if (!response.IsSuccessStatusCode) return null;
      var pem = await response.Content.ReadAsStringAsync(cts.Token);
      if (!pem.Contains("BEGIN CERTIFICATE", StringComparison.Ordinal)) return null;
      certCache[url] = pem;
      return pem;
    }
    catch
    {
      return null;
    }
  }

  public async Task<bool> VerifySignature(JsonElement headers, ReadOnlyMemory<byte> body)
  {
    JsonNode? parsed;
    try
    {
      parsed = JsonNode.Parse(Encoding.UTF8.GetString(body.Span));
    }
    catch
    {
      return false;
    }
    if (!IsSnsPayload(parsed, out var payload)) return false;

    var expectedTopic = readEnv("AWS_SES_INBOUND_TOPIC_ARN")?.Trim();
    if (string.IsNullOrEmpty(expectedTopic)) expectedTopic = null;
    var expectedAccount = readEnv("AWS_SES_INBOUND_ACCOUNT_ID")?.Trim();
    if (string.IsNullOrEmpty(expectedAccount)) expectedAccount = null;

    if (expectedTopic == null && expectedAccount == null)
    {
      throw new ConfigNotConfiguredException(
        "Neither AWS_SES_INBOUND_TOPIC_ARN nor AWS_SES_INBOUND_ACCOUNT_ID is set — " +
        "SES inbound webhook verification is fail-closed without an origin pin. " +
        "Set AWS_SES_INBOUND_TOPIC_ARN to the exact topic ARN your SES receipt rule publishes " +
        "to, or AWS_SES_INBOUND_ACCOUNT_ID to your 12-digit AWS account id, in api/.env.");
    }

    var topicArn = payload["TopicArn"]?.GetValueKind() == JsonValueKind.String ? payload["TopicArn"]!.GetValue<string>() : null;
    var topicMatches = expectedTopic != null && topicArn == expectedTopic;
    var accountMatches = expectedAccount != null && TopicArnAccountId(topicArn) == expectedAccount;
    if (!topicMatches && !accountMatches) return false;

    var certUrl = payload["SigningCertURL"]!.GetValue<string>();
    if (!IsAllowedSigningCertUrl(certUrl)) return false;

    var pem = await FetchSigningCertAsync(certUrl);
    if (pem == null) return false;

    var sigVersion = payload["SignatureVersion"]!.GetValue<string>();
    HashAlgorithmName hashAlg;
    if (sigVersion == "2") hashAlg = HashAlgorithmName.SHA256;
    else if (sigVersion == "1") hashAlg = HashAlgorithmName.SHA1;
    else return false;

    var canonical = BuildSnsCanonicalString(payload);
    var signatureBytes = EmailVendorHelpers.LenientBase64Decode(payload["Signature"]!.GetValue<string>());
    if (signatureBytes.Length == 0) return false;

    try
    {
      using var cert = X509Certificate2.CreateFromPem(pem);
      using var rsa = cert.GetRSAPublicKey();
      if (rsa == null) return false;
      return rsa.VerifyData(Encoding.UTF8.GetBytes(canonical), signatureBytes, hashAlg, RSASignaturePadding.Pkcs1);
    }
    catch
    {
      return false;
    }
  }

  private static JsonObject HeadersFromSesMail(JsonObject mail)
  {
    var result = new JsonObject();
    if (mail["headers"] is JsonArray headerList)
    {
      foreach (var item in headerList)
      {
        if (item is not JsonObject h) continue;
        if (h["name"]?.GetValueKind() != JsonValueKind.String || h["value"]?.GetValueKind() != JsonValueKind.String) continue;
        var lower = h["name"]!.GetValue<string>().ToLowerInvariant();
        var val = h["value"]!.GetValue<string>();
        if (!result.ContainsKey(lower)) result[lower] = val;
        else if (result[lower] is JsonArray existing) existing.Add(val);
        else result[lower] = new JsonArray(result[lower]!.DeepClone(), val);
      }
    }
    if (mail["commonHeaders"] is JsonObject ch)
    {
      if (ch["subject"]?.GetValueKind() == JsonValueKind.String && !result.ContainsKey("subject"))
        result["subject"] = ch["subject"]!.GetValue<string>();
      if (ch["messageId"]?.GetValueKind() == JsonValueKind.String && !result.ContainsKey("message-id"))
        result["message-id"] = ch["messageId"]!.GetValue<string>();
      if (ch["inReplyTo"]?.GetValueKind() == JsonValueKind.String && !result.ContainsKey("in-reply-to"))
        result["in-reply-to"] = ch["inReplyTo"]!.GetValue<string>();
      if (ch["references"]?.GetValueKind() == JsonValueKind.String && !result.ContainsKey("references"))
        result["references"] = ch["references"]!.GetValue<string>();
    }
    return result;
  }

  public Task<JsonElement> ParseWebhookPayload(JsonElement headers, object body)
  {
    JsonNode? parsed;
    try
    {
      parsed = EmailVendorHelpers.ParseBodyToNode(body);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("SES inbound webhook body is not valid JSON.", ex);
    }
    if (!IsSnsPayload(parsed, out var payload))
      throw new InvalidOperationException("SES inbound webhook body is not an SNS notification payload.");

    var type = payload["Type"]!.GetValue<string>();
    if (type is "SubscriptionConfirmation" or "UnsubscribeConfirmation")
    {
      var snsHeaders = new JsonObject();
      if (payload["SubscribeURL"]?.GetValueKind() == JsonValueKind.String)
        snsHeaders["x-sns-subscribe-url"] = payload["SubscribeURL"]!.GetValue<string>();
      var ts = ParseDateOrNow(payload["Timestamp"]!.GetValue<string>(), clock);
      var synthetic = new JsonObject
      {
        ["id"] = payload["MessageId"]!.GetValue<string>(),
        ["from"] = "",
        ["to"] = new JsonArray(),
        ["subject"] = $"__sns:{type}",
        ["headers"] = snsHeaders,
        ["receivedAt"] = EmailVendorHelpers.FormatIsoUtc(ts)
      };
      return Task.FromResult(JsonSerializer.SerializeToElement(synthetic, EmailVendorHelpers.WireJson));
    }

    JsonNode? sesNode;
    try
    {
      sesNode = JsonNode.Parse(payload["Message"]!.GetValue<string>());
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException("SES inbound notification `Message` is not valid JSON.", ex);
    }
    if (sesNode is not JsonObject sesMessage || sesMessage["mail"] is not JsonObject mail)
      throw new InvalidOperationException("SES inbound notification is missing the `mail` field.");

    var sesTimestamp = mail["timestamp"]?.GetValueKind() == JsonValueKind.String
      ? ParseDateOrNow(mail["timestamp"]!.GetValue<string>(), clock)
      : clock.GetUtcNow();
    var sesMessageId = mail["messageId"]?.GetValueKind() == JsonValueKind.String
      ? mail["messageId"]!.GetValue<string>()
      : "";

    if (sesMessage["content"]?.GetValueKind() == JsonValueKind.String && sesMessage["content"]!.GetValue<string>() is { Length: > 0 } contentB64)
    {
      var raw = EmailVendorHelpers.LenientBase64Decode(contentB64);
      var overrides = new JsonObject
      {
        ["id"] = sesMessageId,
        ["receivedAt"] = EmailVendorHelpers.FormatIsoUtc(sesTimestamp)
      };
      var emailObj = ParseRawMimeContent(raw, overrides, clock);
      if (emailObj["messageId"] == null || emailObj["messageId"]!.GetValue<string>().Length == 0)
        emailObj["messageId"] = sesMessageId;
      return Task.FromResult(JsonSerializer.SerializeToElement(emailObj, EmailVendorHelpers.WireJson));
    }

    var ch = mail["commonHeaders"] as JsonObject;
    var normalizedHeaders = HeadersFromSesMail(mail);
    var messageIdFromCommon = UnwrapMessageId(ch?["messageId"]?.GetValueKind() == JsonValueKind.String ? ch["messageId"]!.GetValue<string>() : null);
    var inReplyTo = UnwrapMessageId(ch?["inReplyTo"]?.GetValueKind() == JsonValueKind.String ? ch["inReplyTo"]!.GetValue<string>() : null);
    var references = SplitReferences(ch?["references"]?.GetValueKind() == JsonValueKind.String ? ch["references"]!.GetValue<string>() : null)
      .Select(r => UnwrapMessageId(r) ?? r)
      .ToArray();

    string from = "";
    if (ch?["from"] is JsonArray chFrom && chFrom.Count > 0 && chFrom[0]?.GetValueKind() == JsonValueKind.String)
      from = chFrom[0]!.GetValue<string>();
    else if (mail["source"]?.GetValueKind() == JsonValueKind.String)
      from = mail["source"]!.GetValue<string>();

    var toList = new List<string>();
    if (ch?["to"] is JsonArray chTo && chTo.Count > 0)
      toList.AddRange(chTo.Where(x => x?.GetValueKind() == JsonValueKind.String).Select(x => x!.GetValue<string>()));
    else if (mail["destination"] is JsonArray dest)
      toList.AddRange(dest.Where(x => x?.GetValueKind() == JsonValueKind.String).Select(x => x!.GetValue<string>()));

    var subject = ch?["subject"]?.GetValueKind() == JsonValueKind.String ? ch["subject"]!.GetValue<string>() : "";

    var headerOnly = new JsonObject
    {
      ["id"] = sesMessageId,
      ["from"] = from,
      ["to"] = JsonSerializer.SerializeToNode(toList.ToArray()),
      ["subject"] = subject,
      ["headers"] = normalizedHeaders,
      ["receivedAt"] = EmailVendorHelpers.FormatIsoUtc(sesTimestamp)
    };
    if (ch?["cc"] is JsonArray chCc && chCc.Count > 0)
      headerOnly["cc"] = JsonSerializer.SerializeToNode(chCc.Where(x => x?.GetValueKind() == JsonValueKind.String).Select(x => x!.GetValue<string>()).ToArray());
    headerOnly["messageId"] = !string.IsNullOrEmpty(messageIdFromCommon) ? messageIdFromCommon : sesMessageId;
    if (!string.IsNullOrEmpty(inReplyTo)) headerOnly["inReplyTo"] = inReplyTo;
    if (references.Length > 0) headerOnly["references"] = JsonSerializer.SerializeToNode(references);

    return Task.FromResult(JsonSerializer.SerializeToElement(headerOnly, EmailVendorHelpers.WireJson));
  }

  public bool SupportsReply() => true;

  public async Task<JsonElement> ReplyTo(JsonElement email, JsonElement reply)
  {
    static string? Text(JsonElement obj, string prop) =>
      obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
        ? v.GetString()
        : null;

    var from = Text(reply, "from");
    if (string.IsNullOrEmpty(from) && email.TryGetProperty("to", out var toArr) && toArr.ValueKind == JsonValueKind.Array && toArr.GetArrayLength() > 0)
      from = toArr[0].ValueKind == JsonValueKind.String ? toArr[0].GetString() : null;
    if (string.IsNullOrEmpty(from))
      throw new InvalidOperationException("Cannot dispatch inbound reply: no `from` address was supplied and the original email has no recipient to fall back to.");

    var origSubject = Text(email, "subject") ?? "";
    var subject = Text(reply, "subject") ?? $"Re: {origSubject}";
    var origFrom = Text(email, "from") ?? "";

    var headers = new Dictionary<string, string>(StringComparer.Ordinal);
    if (Text(email, "messageId") is { Length: > 0 } msgId)
    {
      headers["In-Reply-To"] = $"<{msgId}>";
      var refs = new List<string>();
      if (email.TryGetProperty("references", out var refsEl) && refsEl.ValueKind == JsonValueKind.Array)
        foreach (var item in refsEl.EnumerateArray())
          if (item.ValueKind == JsonValueKind.String && item.GetString() is { Length: > 0 } r) refs.Add(r);
      refs.Add(msgId);
      headers["References"] = string.Join(" ", refs.Select(r => $"<{r}>"));
    }
    if (reply.TryGetProperty("headers", out var customEl) && customEl.ValueKind == JsonValueKind.Object)
      foreach (var prop in customEl.EnumerateObject())
        if (prop.Value.ValueKind == JsonValueKind.String) headers[prop.Name] = prop.Value.GetString()!;

    EmailAttachment[]? attachments = null;
    if (reply.TryGetProperty("attachments", out var attEl) && attEl.ValueKind == JsonValueKind.Array && attEl.GetArrayLength() > 0)
    {
      var list = new List<EmailAttachment>();
      foreach (var item in attEl.EnumerateArray())
      {
        if (item.ValueKind != JsonValueKind.Object) continue;
        var name = Text(item, "name") ?? "attachment";
        var b64 = Text(item, "contentBase64") ?? "";
        var contentType = Text(item, "contentType");
        var cid = Text(item, "contentId");
        list.Add(new EmailAttachment(name, EmailVendorHelpers.LenientBase64Decode(b64), contentType, Cid: cid));
      }
      if (list.Count > 0) attachments = list.ToArray();
    }

    var result = await outbound.SendMail(new EmailMessage(
      from,
      [origFrom],
      subject,
      Text(reply, "textBody"),
      Text(reply, "htmlBody"),
      Attachments: attachments,
      Headers: headers.Count > 0 ? headers : null));
    return JsonSerializer.SerializeToElement(new { id = result.MessageId ?? "" });
  }

  public static JsonObject ParseRawMimeContent(string raw, JsonObject? overrides = null, TimeProvider? clock = null) =>
    ParseRawMimeContent(Encoding.UTF8.GetBytes(raw), overrides, clock);

  public static JsonObject ParseRawMimeContent(ReadOnlySpan<byte> raw, JsonObject? overrides = null, TimeProvider? clock = null)
  {
    var (rawHeaders, bodyBytes) = SplitHeadersAndBody(raw);
    var headerPairs = ParseHeaderPairs(rawHeaders);

    var headerMap = new JsonObject();
    foreach (var (name, val) in headerPairs)
    {
      var lower = name.ToLowerInvariant();
      var decoded = DecodeRfc2047(val);
      if (!headerMap.ContainsKey(lower)) headerMap[lower] = decoded;
      else if (headerMap[lower] is JsonArray arr) arr.Add(decoded);
      else headerMap[lower] = new JsonArray(headerMap[lower]!.DeepClone(), decoded);
    }

    string? FirstHeader(string name) =>
      headerPairs.FirstOrDefault(h => h.Name.Equals(name, StringComparison.OrdinalIgnoreCase)).Value;

    var fromText = FormatMailparserAddress(DecodeRfc2047(FirstHeader("from") ?? "").Trim());
    var toAddresses = ExtractAddresses(DecodeRfc2047(FirstHeader("to") ?? ""));
    var ccAddresses = ExtractAddresses(DecodeRfc2047(FirstHeader("cc") ?? ""));
    var subject = DecodeRfc2047(FirstHeader("subject") ?? "").Trim();
    var messageId = UnwrapMessageId(FirstHeader("message-id"));
    var inReplyTo = UnwrapMessageId(FirstHeader("in-reply-to"));
    var references = SplitReferences(FirstHeader("references"))
      .Select(r => UnwrapMessageId(r) ?? r)
      .ToArray();

    var dateHeader = FirstHeader("date");
    var receivedAt = !string.IsNullOrWhiteSpace(dateHeader)
      ? ParseDateOrNow(dateHeader, clock ?? TimeProvider.System)
      : (clock ?? TimeProvider.System).GetUtcNow();

    string? textBody = null;
    string? htmlBody = null;
    var attachments = new List<JsonObject>();

    ExtractMimeParts(headerPairs, bodyBytes, ref textBody, ref htmlBody, attachments);

    var id = messageId ?? $"ses-{(clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds()}";
    var email = new JsonObject
    {
      ["id"] = id,
      ["from"] = fromText,
      ["to"] = JsonSerializer.SerializeToNode(toAddresses),
      ["subject"] = subject,
      ["headers"] = headerMap,
      ["receivedAt"] = EmailVendorHelpers.FormatIsoUtc(receivedAt)
    };
    if (ccAddresses.Length > 0) email["cc"] = JsonSerializer.SerializeToNode(ccAddresses);
    if (textBody != null) email["textBody"] = textBody;
    if (htmlBody != null) email["htmlBody"] = htmlBody;
    if (attachments.Count > 0) email["attachments"] = new JsonArray(attachments.Select(a => (JsonNode)a).ToArray());
    if (!string.IsNullOrEmpty(messageId)) email["messageId"] = messageId;
    if (!string.IsNullOrEmpty(inReplyTo)) email["inReplyTo"] = inReplyTo;
    if (references.Length > 0) email["references"] = JsonSerializer.SerializeToNode(references);

    if (overrides != null)
      foreach (var (k, v) in overrides)
        email[k] = v?.DeepClone();

    return email;
  }

  private static DateTimeOffset ParseDateOrNow(string raw, TimeProvider clock)
  {
    var cleaned = Regex.Replace(raw.Trim(), @"\s*\([^)]*\)\s*", " ").Trim();
    cleaned = Regex.Replace(cleaned, @"\b(UT|GMT|UTC)\b", "+0000");
    cleaned = Regex.Replace(cleaned, @"\bEST\b", "-0500");
    cleaned = Regex.Replace(cleaned, @"\bEDT\b", "-0400");
    cleaned = Regex.Replace(cleaned, @"\bCST\b", "-0600");
    cleaned = Regex.Replace(cleaned, @"\bCDT\b", "-0500");
    cleaned = Regex.Replace(cleaned, @"\bMST\b", "-0700");
    cleaned = Regex.Replace(cleaned, @"\bMDT\b", "-0600");
    cleaned = Regex.Replace(cleaned, @"\bPST\b", "-0800");
    cleaned = Regex.Replace(cleaned, @"\bPDT\b", "-0700");
    if (DateTimeOffset.TryParse(cleaned, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces | DateTimeStyles.RoundtripKind, out var dt))
      return dt.ToUniversalTime();
    return clock.GetUtcNow();
  }

  private static (string HeaderBlock, ReadOnlyMemory<byte> Body) SplitHeadersAndBody(ReadOnlySpan<byte> raw)
  {
    for (var i = 0; i < raw.Length; i++)
    {
      if (i + 3 < raw.Length && raw[i] == '\r' && raw[i + 1] == '\n' && raw[i + 2] == '\r' && raw[i + 3] == '\n')
        return (Encoding.Latin1.GetString(raw[..i]), raw[(i + 4)..].ToArray());
      if (i + 1 < raw.Length && raw[i] == '\n' && raw[i + 1] == '\n')
        return (Encoding.Latin1.GetString(raw[..i]), raw[(i + 2)..].ToArray());
    }
    return (Encoding.Latin1.GetString(raw), ReadOnlyMemory<byte>.Empty);
  }

  private static List<(string Name, string Value)> ParseHeaderPairs(string block)
  {
    var list = new List<(string Name, string Value)>();
    if (string.IsNullOrEmpty(block)) return list;
    var unfolded = Regex.Replace(block, @"\r?\n[ \t]+", " ");
    foreach (var rawLine in unfolded.Split('\n'))
    {
      var line = rawLine.TrimEnd('\r');
      var colon = line.IndexOf(':');
      if (colon <= 0) continue;
      list.Add((line[..colon].Trim(), line[(colon + 1)..].Trim()));
    }
    return list;
  }

  private static string DecodeRfc2047(string value)
  {
    if (!value.Contains("=?", StringComparison.Ordinal)) return value;
    var collapsed = Regex.Replace(value, @"\?=\s+=\?", "?==?");
    return Rfc2047WordRegex.Replace(collapsed, m =>
    {
      var charset = m.Groups[1].Value;
      var enc = m.Groups[2].Value.ToUpperInvariant();
      var text = m.Groups[3].Value;
      byte[] bytes = enc == "B"
        ? EmailVendorHelpers.LenientBase64Decode(text)
        : DecodeQuotedPrintable(Encoding.ASCII.GetBytes(text.Replace('_', ' ')));
      return ResolveEncoding(charset).GetString(bytes);
    });
  }

  private static Encoding ResolveEncoding(string? charset)
  {
    if (string.IsNullOrWhiteSpace(charset)) return Encoding.UTF8;
    return charset.Trim().ToLowerInvariant() switch
    {
      "utf-8" or "utf8" => Encoding.UTF8,
      "us-ascii" or "ascii" => Encoding.ASCII,
      "iso-8859-1" or "latin1" or "latin-1" or "windows-1252" => Encoding.Latin1,
      "utf-16" or "utf-16le" => Encoding.Unicode,
      "utf-16be" => Encoding.BigEndianUnicode,
      var other => TryGetEncoding(other)
    };
  }

  private static Encoding TryGetEncoding(string name)
  {
    try { return Encoding.GetEncoding(name); }
    catch { return Encoding.UTF8; }
  }

  private static string FormatMailparserAddress(string raw)
  {
    if (string.IsNullOrWhiteSpace(raw)) return "";
    var lt = raw.LastIndexOf('<');
    var gt = raw.LastIndexOf('>');
    if (lt >= 0 && gt > lt)
    {
      var addr = raw[(lt + 1)..gt].Trim();
      var name = raw[..lt].Trim();
      if (name.Length >= 2 && name[0] == '"' && name[^1] == '"')
        name = name[1..^1].Replace("\\\"", "\"").Replace("\\\\", "\\");
      if (name.Length == 0) return addr;
      return $"\"{name.Replace("\\", "\\\\").Replace("\"", "\\\"")}\" <{addr}>";
    }
    return raw.Trim();
  }

  private static string[] ExtractAddresses(string input)
  {
    if (string.IsNullOrWhiteSpace(input)) return [];
    var entries = new List<string>();
    int depth = 0, start = 0;
    bool quoted = false;
    for (int i = 0; i < input.Length; i++)
    {
      var c = input[i];
      if (c == '"' && (i == 0 || input[i - 1] != '\\')) quoted = !quoted;
      if (quoted) continue;
      if (c == '<') depth++;
      else if (c == '>') depth = Math.Max(0, depth - 1);
      else if (c == ',' && depth == 0)
      {
        AddMailbox(input[start..i], entries);
        start = i + 1;
      }
    }
    AddMailbox(input[start..], entries);
    return entries.ToArray();
  }

  private static void AddMailbox(string raw, List<string> target)
  {
    var trimmed = raw.Trim();
    if (trimmed.Length == 0) return;
    var lt = trimmed.LastIndexOf('<');
    var gt = trimmed.LastIndexOf('>');
    var addr = lt >= 0 && gt > lt ? trimmed[(lt + 1)..gt].Trim() : trimmed;
    if (addr.Length > 0) target.Add(addr);
  }

  private static (string MediaType, Dictionary<string, string> Params) ParseParameterizedHeader(string? value, string defaultType)
  {
    var parms = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    if (string.IsNullOrWhiteSpace(value)) return (defaultType, parms);
    var parts = SplitHeaderParams(value);
    var mediaType = parts.Count > 0 && !string.IsNullOrWhiteSpace(parts[0])
      ? parts[0].Trim().ToLowerInvariant()
      : defaultType;
    for (int i = 1; i < parts.Count; i++)
    {
      var eq = parts[i].IndexOf('=');
      if (eq <= 0) continue;
      var k = parts[i][..eq].Trim();
      var v = parts[i][(eq + 1)..].Trim();
      if (v.Length >= 2 && v[0] == '"' && v[^1] == '"')
        v = v[1..^1].Replace("\\\"", "\"").Replace("\\\\", "\\");
      parms[k] = DecodeRfc2047(v);
    }
    return (mediaType, parms);
  }

  private static List<string> SplitHeaderParams(string input)
  {
    var result = new List<string>();
    int start = 0;
    bool quoted = false;
    for (int i = 0; i < input.Length; i++)
    {
      var c = input[i];
      if (c == '"' && (i == 0 || input[i - 1] != '\\')) quoted = !quoted;
      else if (c == ';' && !quoted)
      {
        result.Add(input[start..i]);
        start = i + 1;
      }
    }
    result.Add(input[start..]);
    return result;
  }

  private static byte[] DecodeTransferEncoding(ReadOnlySpan<byte> body, string? encoding) =>
    (encoding?.Trim().ToLowerInvariant()) switch
    {
      "base64" => EmailVendorHelpers.LenientBase64Decode(Encoding.ASCII.GetString(body)),
      "quoted-printable" => DecodeQuotedPrintable(body),
      _ => body.ToArray()
    };

  private static byte[] DecodeQuotedPrintable(ReadOnlySpan<byte> input)
  {
    using var ms = new MemoryStream(input.Length);
    for (int i = 0; i < input.Length; i++)
    {
      if (input[i] == '=')
      {
        if (i + 1 < input.Length && input[i + 1] == '\n') { i += 1; continue; }
        if (i + 2 < input.Length && input[i + 1] == '\r' && input[i + 2] == '\n') { i += 2; continue; }
        if (i + 2 < input.Length && TryHexVal(input[i + 1], out var hi) && TryHexVal(input[i + 2], out var lo))
        {
          ms.WriteByte((byte)((hi << 4) | lo));
          i += 2;
          continue;
        }
      }
      ms.WriteByte(input[i]);
    }
    return ms.ToArray();
  }

  private static bool TryHexVal(byte b, out int val)
  {
    if (b is >= (byte)'0' and <= (byte)'9') { val = b - '0'; return true; }
    if (b is >= (byte)'A' and <= (byte)'F') { val = b - 'A' + 10; return true; }
    if (b is >= (byte)'a' and <= (byte)'f') { val = b - 'a' + 10; return true; }
    val = 0;
    return false;
  }

  private static void ExtractMimeParts(
    List<(string Name, string Value)> headers,
    ReadOnlyMemory<byte> body,
    ref string? textBody,
    ref string? htmlBody,
    List<JsonObject> attachments)
  {
    string? Header(string name) =>
      headers.FirstOrDefault(h => h.Name.Equals(name, StringComparison.OrdinalIgnoreCase)).Value;

    var (mediaType, ctParams) = ParseParameterizedHeader(Header("content-type"), "text/plain");
    if (mediaType.StartsWith("multipart/", StringComparison.Ordinal) &&
        ctParams.TryGetValue("boundary", out var boundary) &&
        !string.IsNullOrEmpty(boundary))
    {
      foreach (var part in SplitMultipart(body.Span, boundary))
      {
        var (partHeaders, partBody) = SplitHeadersAndBody(part.Span);
        ExtractMimeParts(ParseHeaderPairs(partHeaders), partBody, ref textBody, ref htmlBody, attachments);
      }
      return;
    }

    var (dispType, dispParams) = ParseParameterizedHeader(Header("content-disposition"), "");
    var decoded = DecodeTransferEncoding(body.Span, Header("content-transfer-encoding"));
    var filename = dispParams.GetValueOrDefault("filename") ?? ctParams.GetValueOrDefault("name");
    var cid = UnwrapMessageId(Header("content-id"));
    var isAttachment = dispType == "attachment" ||
      !string.IsNullOrEmpty(filename) ||
      (mediaType != "text/plain" && mediaType != "text/html");

    if (isAttachment)
    {
      var entry = new JsonObject
      {
        ["name"] = string.IsNullOrEmpty(filename) ? "attachment" : filename,
        ["contentType"] = string.IsNullOrEmpty(mediaType) ? "application/octet-stream" : mediaType,
        ["contentBase64"] = Convert.ToBase64String(decoded),
        ["sizeBytes"] = decoded.Length
      };
      if (!string.IsNullOrEmpty(cid)) entry["contentId"] = cid;
      attachments.Add(entry);
      return;
    }

    var encoding = ResolveEncoding(ctParams.GetValueOrDefault("charset"));
    var content = encoding.GetString(decoded).Replace("\r\n", "\n");
    if (content.Length == 0) return;
    if (mediaType == "text/html")
    {
      if (htmlBody == null) htmlBody = content;
    }
    else if (textBody == null)
    {
      textBody = content;
    }
  }

  private static List<ReadOnlyMemory<byte>> SplitMultipart(ReadOnlySpan<byte> body, string boundary)
  {
    var parts = new List<ReadOnlyMemory<byte>>();
    var marker = Encoding.Latin1.GetBytes("--" + boundary);
    var closeMarker = Encoding.Latin1.GetBytes("--" + boundary + "--");

    var lines = new List<(int Start, int End, int LineEnd)>();
    int pos = 0;
    while (pos < body.Length)
    {
      var lf = body[pos..].IndexOf((byte)'\n');
      int lineEnd = lf >= 0 ? pos + lf + 1 : body.Length;
      int contentEnd = lf >= 0 ? pos + lf : body.Length;
      if (contentEnd > pos && body[contentEnd - 1] == '\r') contentEnd--;
      lines.Add((pos, contentEnd, lineEnd));
      pos = lineEnd;
    }

    int partStart = -1;
    foreach (var (start, end, lineEnd) in lines)
    {
      var lineSpan = body[start..end];
      if (lineSpan.SequenceEqual(closeMarker))
      {
        if (partStart >= 0) parts.Add(TrimTrailingLineBreak(body[partStart..start]).ToArray());
        break;
      }
      if (lineSpan.SequenceEqual(marker))
      {
        if (partStart >= 0) parts.Add(TrimTrailingLineBreak(body[partStart..start]).ToArray());
        partStart = lineEnd;
      }
    }
    return parts;
  }

  private static ReadOnlySpan<byte> TrimTrailingLineBreak(ReadOnlySpan<byte> slice)
  {
    if (slice.Length >= 2 && slice[^2] == '\r' && slice[^1] == '\n') return slice[..^2];
    if (slice.Length >= 1 && slice[^1] == '\n') return slice[..^1];
    return slice;
  }
}
