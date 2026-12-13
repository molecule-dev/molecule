using System.Globalization;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

internal static class ChannelHelpers
{
  internal static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
  {
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
  };

  internal static JsonElement ToElement(JsonNode node) => JsonSerializer.SerializeToElement(node, JsonOptions);

  internal static JsonElement ToElement(object value) => JsonSerializer.SerializeToElement(value, JsonOptions);

  internal static string ToJsonString(JsonNode node) => node.ToJsonString(JsonOptions);

  internal static string? LookupHeader(IReadOnlyDictionary<string, string> headers, string lowerName)
  {
    if (headers.TryGetValue(lowerName, out var direct)) return direct;
    foreach (var pair in headers)
    {
      if (string.Equals(pair.Key, lowerName, StringComparison.OrdinalIgnoreCase)) return pair.Value;
    }
    return null;
  }

  internal static bool FixedTimeEqualsUtf8(string a, string b)
  {
    var aBytes = Encoding.UTF8.GetBytes(a);
    var bBytes = Encoding.UTF8.GetBytes(b);
    if (aBytes.Length != bBytes.Length) return false;
    return CryptographicOperations.FixedTimeEquals(aBytes, bBytes);
  }

  internal static string HmacSha256Hex(string secret, ReadOnlySpan<byte> data)
  {
    var key = Encoding.UTF8.GetBytes(secret);
    var digest = HMACSHA256.HashData(key, data);
    return Convert.ToHexStringLower(digest);
  }

  internal static string RecipientString(JsonElement to) =>
    to.ValueKind == JsonValueKind.String ? to.GetString() ?? "" : "";

  internal static bool TryGetProp(JsonElement obj, string name, out JsonElement value)
  {
    if (obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out value) && value.ValueKind != JsonValueKind.Undefined)
    {
      return true;
    }
    value = default;
    return false;
  }

  internal static string? GetString(JsonElement obj, string name) =>
    TryGetProp(obj, name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

  internal static bool TryGetTruthyString(JsonElement obj, string name, out string value)
  {
    if (GetString(obj, name) is { Length: > 0 } s)
    {
      value = s;
      return true;
    }
    value = "";
    return false;
  }

  internal static bool TryGetDouble(JsonElement obj, string name, out double value)
  {
    if (TryGetProp(obj, name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out value) && double.IsFinite(value))
    {
      return true;
    }
    value = 0;
    return false;
  }

  internal static bool IsJsTruthy(JsonNode? node) => node switch
  {
    null => false,
    JsonValue v => v.GetValueKind() switch
    {
      JsonValueKind.Null or JsonValueKind.False => false,
      JsonValueKind.String => v.GetValue<string>().Length > 0,
      JsonValueKind.Number => v.Deserialize<double>() is var d && d != 0 && !double.IsNaN(d),
      _ => true
    },
    _ => true
  };

  internal static bool IsJsTruthy(JsonElement element) => element.ValueKind switch
  {
    JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.False => false,
    JsonValueKind.String => (element.GetString()?.Length ?? 0) > 0,
    JsonValueKind.Number => element.TryGetDouble(out var d) && d != 0 && !double.IsNaN(d),
    _ => true
  };

  internal static bool TryParseJsDate(string raw, out DateTimeOffset result)
  {
    if (string.IsNullOrWhiteSpace(raw))
    {
      result = default;
      return false;
    }
    if (Regex.IsMatch(raw, @"^\d{4}-\d{2}-\d{2}\z"))
    {
      return DateTimeOffset.TryParseExact(raw, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out result);
    }
    if (Regex.IsMatch(raw, @"(?:Z|[+-]\d{2}:?\d{2})\z", RegexOptions.IgnoreCase))
    {
      if (DateTimeOffset.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal, out result))
      {
        return true;
      }
    }
    if (DateTimeOffset.TryParse(raw, CultureInfo.InvariantCulture, DateTimeStyles.AssumeLocal, out var local))
    {
      result = local.ToUniversalTime();
      return true;
    }
    result = default;
    return false;
  }

  internal static string NowIso(TimeProvider? clock) => WireFormat.Iso((clock ?? TimeProvider.System).GetUtcNow());

  internal static string NumberToJsString(JsonElement element)
  {
    if (element.TryGetInt64(out var i)) return i.ToString(CultureInfo.InvariantCulture);
    return element.GetDouble().ToString("R", CultureInfo.InvariantCulture);
  }
}

internal static class Ed25519Verifier
{
  private readonly record struct ExtPoint(BigInteger X, BigInteger Y, BigInteger Z, BigInteger T);

  private static readonly BigInteger P;
  private static readonly BigInteger PMinus5Div8;
  private static readonly BigInteger L;
  private static readonly BigInteger D;
  private static readonly BigInteger TwoD;
  private static readonly BigInteger SqrtMinus1;
  private static readonly ExtPoint Neutral;
  private static readonly ExtPoint BasePoint;

  static Ed25519Verifier()
  {
    P = (BigInteger.One << 255) - 19;
    PMinus5Div8 = (P - 5) / 8;
    L = (BigInteger.One << 252) + BigInteger.Parse("27742317777372353535851937790883648493", CultureInfo.InvariantCulture);
    D = Mod(-121665 * BigInteger.ModPow(121666, P - 2, P), P);
    TwoD = Mod(2 * D, P);
    SqrtMinus1 = BigInteger.ModPow(2, (P - 1) / 4, P);
    Neutral = new ExtPoint(BigInteger.Zero, BigInteger.One, BigInteger.One, BigInteger.Zero);

    var yB = Mod(4 * BigInteger.ModPow(5, P - 2, P), P);
    var yBytes = new byte[32];
    var raw = yB.ToByteArray(isUnsigned: true, isBigEndian: false);
    Buffer.BlockCopy(raw, 0, yBytes, 0, Math.Min(raw.Length, 32));
    if (!TryDecodePoint(yBytes, out BasePoint))
    {
      throw new InvalidOperationException("Failed to initialize Ed25519 base point.");
    }
  }

  private static BigInteger Mod(BigInteger value, BigInteger modulus)
  {
    var r = value % modulus;
    return r < 0 ? r + modulus : r;
  }

  private static bool TryDecodePoint(ReadOnlySpan<byte> bytes, out ExtPoint point)
  {
    point = default;
    if (bytes.Length != 32) return false;
    var copy = bytes.ToArray();
    var sign = (copy[31] >> 7) & 1;
    copy[31] &= 0x7F;
    var y = new BigInteger(copy, isUnsigned: true, isBigEndian: false);
    if (y >= P) return false;

    var y2 = Mod(y * y, P);
    var u = Mod(y2 - 1, P);
    var v = Mod(D * y2 + 1, P);
    var v3 = Mod(Mod(v * v, P) * v, P);
    var v7 = Mod(Mod(v3 * v3, P) * v, P);
    var x = Mod(Mod(u * v3, P) * BigInteger.ModPow(Mod(u * v7, P), PMinus5Div8, P), P);

    var vx2 = Mod(Mod(v * x, P) * x, P);
    if (vx2 != u)
    {
      if (vx2 == Mod(-u, P)) x = Mod(x * SqrtMinus1, P);
      else return false;
    }
    if (x.IsZero && sign == 1) return false;
    if ((x.IsEven ? 0 : 1) != sign) x = P - x;

    point = new ExtPoint(x, y, BigInteger.One, Mod(x * y, P));
    return true;
  }

  private static ExtPoint Add(ExtPoint p1, ExtPoint p2)
  {
    var a = Mod((p1.Y - p1.X) * (p2.Y - p2.X), P);
    var b = Mod((p1.Y + p1.X) * (p2.Y + p2.X), P);
    var c = Mod(Mod(p1.T * TwoD, P) * p2.T, P);
    var d = Mod(2 * p1.Z * p2.Z, P);
    var e = Mod(b - a, P);
    var f = Mod(d - c, P);
    var g = Mod(d + c, P);
    var h = Mod(b + a, P);
    return new ExtPoint(Mod(e * f, P), Mod(g * h, P), Mod(f * g, P), Mod(e * h, P));
  }

  private static ExtPoint ScalarMult(BigInteger scalar, ExtPoint point)
  {
    var result = Neutral;
    var addend = point;
    var k = scalar;
    while (k > 0)
    {
      if (!k.IsEven) result = Add(result, addend);
      addend = Add(addend, addend);
      k >>= 1;
    }
    return result;
  }

  internal static bool Verify(ReadOnlySpan<byte> publicKey, ReadOnlySpan<byte> message, ReadOnlySpan<byte> signature)
  {
    if (publicKey.Length != 32 || signature.Length != 64) return false;
    if (!TryDecodePoint(publicKey, out var aPoint)) return false;
    if (!TryDecodePoint(signature[..32], out var rPoint)) return false;

    var s = new BigInteger(signature[32..64], isUnsigned: true, isBigEndian: false);
    if (s >= L) return false;

    var hashInput = new byte[64 + message.Length];
    signature[..32].CopyTo(hashInput);
    publicKey.CopyTo(hashInput.AsSpan(32));
    message.CopyTo(hashInput.AsSpan(64));
    var digest = SHA512.HashData(hashInput);
    var h = new BigInteger(digest, isUnsigned: true, isBigEndian: false) % L;

    var lhs = ScalarMult(s, BasePoint);
    var rhs = Add(rPoint, ScalarMult(h, aPoint));
    return Mod(lhs.X * rhs.Z - rhs.X * lhs.Z, P).IsZero && Mod(lhs.Y * rhs.Z - rhs.Y * lhs.Z, P).IsZero;
  }
}

public sealed record DiscordChannelOptions(
  string? BotToken = null,
  string? PublicKey = null,
  string? ApiBaseUrl = null,
  int TimeoutMs = 10000);

public sealed class DiscordChannelProvider(
  HttpClient client,
  DiscordChannelOptions? config = null,
  TimeProvider? clock = null,
  Func<string, string?>? env = null) : IChannelProvider
{
  private const string DefaultApiBase = "https://discord.com/api/v10";
  private const int InteractionApplicationCommand = 2;
  private const int InteractionMessageComponent = 3;

  private readonly string? botToken = config?.BotToken ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_DISCORD_BOT_TOKEN");
  private readonly string? publicKeyHex = config?.PublicKey ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_DISCORD_PUBLIC_KEY");
  private readonly string apiBaseUrl = config?.ApiBaseUrl ?? DefaultApiBase;
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;

  public string Name => "discord";

  public JsonElement ListSupportedFeatures() => ChannelHelpers.ToElement(new
  {
    text = true,
    buttons = true,
    attachments = true,
    threads = true,
    signedWebhooks = true
  });

  public Task<JsonElement> SendMessage(string to, JsonElement message) =>
    SendMessage(JsonSerializer.SerializeToElement(to), message);

  public async Task<JsonElement> SendMessage(JsonElement to, JsonElement message)
  {
    var recipient = ChannelHelpers.RecipientString(to);
    if (string.IsNullOrEmpty(recipient)) throw new InvalidOperationException("Discord channel ID is required.");
    if (string.IsNullOrEmpty(botToken))
      throw new InvalidOperationException("Discord bot token not configured. Set CHANNEL_DISCORD_BOT_TOKEN or provide a REST client.");

    var body = BuildOutboundBody(message);
    var route = $"/channels/{WireFormat.Encode(recipient)}/messages";
    var responseJson = await FetchPost(route, body);

    var messageId = responseJson["id"]?.GetValueKind() == JsonValueKind.String ? responseJson["id"]!.GetValue<string>() : "";
    var deliveredAt = responseJson["timestamp"]?.GetValueKind() == JsonValueKind.String &&
                      responseJson["timestamp"]!.GetValue<string>() is { Length: > 0 } ts &&
                      ChannelHelpers.TryParseJsDate(ts, out var parsedTs)
      ? WireFormat.Iso(parsedTs)
      : ChannelHelpers.NowIso(clock);

    return ChannelHelpers.ToElement(new { messageId, deliveredAt });
  }

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, string body) =>
    VerifyWebhookSignature(headers, Encoding.UTF8.GetBytes(body));

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body)
  {
    if (string.IsNullOrEmpty(publicKeyHex)) return false;

    var signatureHex = ChannelHelpers.LookupHeader(headers, "x-signature-ed25519")?.Trim();
    var timestamp = ChannelHelpers.LookupHeader(headers, "x-signature-timestamp");
    if (string.IsNullOrEmpty(signatureHex) || string.IsNullOrEmpty(timestamp)) return false;
    if (!Regex.IsMatch(signatureHex, @"^[0-9a-fA-F]{128}\z")) return false;
    if (!Regex.IsMatch(publicKeyHex, @"^[0-9a-fA-F]{64}\z")) return false;

    var signatureBytes = Convert.FromHexString(signatureHex);
    var publicKeyBytes = Convert.FromHexString(publicKeyHex);
    var timestampBytes = Encoding.UTF8.GetBytes(timestamp);
    var signedPayload = new byte[timestampBytes.Length + body.Length];
    Buffer.BlockCopy(timestampBytes, 0, signedPayload, 0, timestampBytes.Length);
    body.Span.CopyTo(signedPayload.AsSpan(timestampBytes.Length));

    try
    {
      return Ed25519Verifier.Verify(publicKeyBytes, signedPayload, signatureBytes);
    }
    catch (Exception)
    {
      return false;
    }
  }

  public JsonElement ParseInbound(JsonElement payload)
  {
    if (payload.ValueKind != JsonValueKind.Object)
      throw new InvalidOperationException("Discord inbound payload must be an object.");

    string channelId = "";
    if (ChannelHelpers.TryGetProp(payload, "channel", out var channelObj) &&
        ChannelHelpers.GetString(channelObj, "id") is { } nestedChannelId)
    {
      channelId = nestedChannelId;
    }
    else if (ChannelHelpers.GetString(payload, "channel_id") is { } flatChannelId)
    {
      channelId = flatChannelId;
    }

    string userId = "";
    if (ChannelHelpers.TryGetProp(payload, "member", out var memberObj) &&
        ChannelHelpers.TryGetProp(memberObj, "user", out var memberUser) &&
        ChannelHelpers.GetString(memberUser, "id") is { } memberUserId)
    {
      userId = memberUserId;
    }
    else if (ChannelHelpers.TryGetProp(payload, "user", out var userObj) &&
             ChannelHelpers.GetString(userObj, "id") is { } directUserId)
    {
      userId = directUserId;
    }
    else if (ChannelHelpers.TryGetProp(payload, "author", out var authorObj) &&
             ChannelHelpers.GetString(authorObj, "id") is { } authorId)
    {
      userId = authorId;
    }

    var attachments = new JsonArray();
    if (ChannelHelpers.TryGetProp(payload, "message", out var msgObj) &&
        ChannelHelpers.TryGetProp(msgObj, "attachments", out var rawAtts) &&
        rawAtts.ValueKind == JsonValueKind.Array)
    {
      foreach (var att in rawAtts.EnumerateArray())
      {
        var item = new JsonObject();
        if (ChannelHelpers.TryGetProp(att, "filename", out var fn))
          item["filename"] = JsonNode.Parse(fn.GetRawText());
        if (ChannelHelpers.TryGetProp(att, "content_type", out var ct))
          item["contentType"] = JsonNode.Parse(ct.GetRawText());
        if (ChannelHelpers.TryGetProp(att, "url", out var u))
          item["url"] = JsonNode.Parse(u.GetRawText());
        attachments.Add(item);
      }
    }

    string? text = null;
    var hasType = ChannelHelpers.TryGetDouble(payload, "type", out var interactionType);
    if (hasType && interactionType == InteractionApplicationCommand)
    {
      if (ChannelHelpers.TryGetProp(payload, "data", out var dataObj) &&
          ChannelHelpers.TryGetTruthyString(dataObj, "name", out var cmdName))
      {
        text = "/" + cmdName;
      }
    }
    else if (hasType && interactionType == InteractionMessageComponent)
    {
      if (ChannelHelpers.TryGetProp(payload, "data", out var dataObj) &&
          ChannelHelpers.GetString(dataObj, "custom_id") is { } customId)
      {
        text = customId;
      }
    }
    else if (ChannelHelpers.GetString(payload, "content") is { } content)
    {
      text = content;
    }

    var result = new JsonObject
    {
      ["from"] = userId,
      ["channel"] = "discord"
    };
    if (text != null) result["text"] = text;
    if (attachments.Count > 0) result["attachments"] = attachments;
    if (!string.IsNullOrEmpty(channelId)) result["thread_id"] = channelId;
    result["payload"] = JsonNode.Parse(payload.GetRawText());
    result["receivedAt"] = ChannelHelpers.NowIso(clock);
    return ChannelHelpers.ToElement(result);
  }

  private static JsonObject BuildOutboundBody(JsonElement message)
  {
    var body = new JsonObject();
    if (ChannelHelpers.TryGetTruthyString(message, "text", out var text)) body["content"] = text;

    if (ChannelHelpers.TryGetProp(message, "buttons", out var buttons) &&
        buttons.ValueKind == JsonValueKind.Array &&
        buttons.GetArrayLength() > 0)
    {
      var btnArray = new JsonArray();
      foreach (var button in buttons.EnumerateArray())
      {
        btnArray.Add(new JsonObject
        {
          ["type"] = 2,
          ["style"] = 1,
          ["label"] = ChannelHelpers.GetString(button, "label"),
          ["custom_id"] = ChannelHelpers.GetString(button, "value")
        });
      }
      body["components"] = new JsonArray
      {
        new JsonObject
        {
          ["type"] = 1,
          ["components"] = btnArray
        }
      };
    }

    if (ChannelHelpers.TryGetProp(message, "attachments", out var attachments) &&
        attachments.ValueKind == JsonValueKind.Array &&
        attachments.GetArrayLength() > 0)
    {
      var embeds = new JsonArray();
      foreach (var attachment in attachments.EnumerateArray())
      {
        if (!ChannelHelpers.TryGetTruthyString(attachment, "url", out var url)) continue;
        var embed = new JsonObject { ["url"] = url };
        if (ChannelHelpers.TryGetTruthyString(attachment, "caption", out var caption)) embed["description"] = caption;
        if (ChannelHelpers.GetString(attachment, "contentType")?.StartsWith("image/", StringComparison.Ordinal) == true)
        {
          embed["image"] = new JsonObject { ["url"] = url };
        }
        embeds.Add(embed);
      }
      if (embeds.Count > 0) body["embeds"] = embeds;
    }

    if (ChannelHelpers.TryGetTruthyString(message, "thread_id", out var threadId)) body["thread_id"] = threadId;
    return body;
  }

  private async Task<JsonObject> FetchPost(string route, JsonObject body)
  {
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Post, apiBaseUrl + route)
    {
      Content = new ByteArrayContent(Encoding.UTF8.GetBytes(ChannelHelpers.ToJsonString(body)))
    };
    req.Content.Headers.ContentType = new("application/json");
    req.Headers.TryAddWithoutValidation("Authorization", "Bot " + botToken);

    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException($"Discord channel request failed ({ex.GetType().Name}).");
    }

    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        throw new InvalidOperationException($"Discord channel request returned HTTP {(int)response.StatusCode}.");
      }

      JsonNode? parsed;
      try
      {
        var raw = await response.Content.ReadAsStringAsync(cts.Token);
        parsed = JsonNode.Parse(raw);
      }
      catch (Exception)
      {
        throw new InvalidOperationException("Discord channel returned invalid JSON.");
      }

      if (parsed is not JsonObject obj)
      {
        throw new InvalidOperationException("Discord channel returned an invalid response.");
      }
      return obj;
    }
  }
}

public sealed record MessengerChannelOptions(
  string? PageAccessToken = null,
  string? AppSecret = null,
  string? ApiBaseUrl = null,
  string ApiVersion = "v22.0",
  int TimeoutMs = 10000,
  string DefaultMessagingType = "RESPONSE");

public sealed class MessengerChannelProvider(
  HttpClient client,
  MessengerChannelOptions? config = null,
  TimeProvider? clock = null,
  Func<string, string?>? env = null) : IChannelProvider
{
  private const string DefaultApiBase = "https://graph.facebook.com";
  private const int MaxTemplateButtons = 3;

  private readonly string? pageAccessToken = config?.PageAccessToken ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN");
  private readonly string? appSecret = config?.AppSecret ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_MESSENGER_APP_SECRET");
  private readonly string apiBaseUrl = (config?.ApiBaseUrl ?? DefaultApiBase).TrimEnd('/');
  private readonly string apiVersion = config?.ApiVersion ?? "v22.0";
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;
  private readonly string defaultMessagingType = config?.DefaultMessagingType ?? "RESPONSE";

  public string Name => "messenger";

  public JsonElement ListSupportedFeatures() => ChannelHelpers.ToElement(new
  {
    text = true,
    buttons = true,
    attachments = true,
    threads = false,
    signedWebhooks = true
  });

  public Task<JsonElement> SendMessage(string to, JsonElement message) =>
    SendMessage(JsonSerializer.SerializeToElement(to), message);

  public async Task<JsonElement> SendMessage(JsonElement to, JsonElement message)
  {
    var recipient = ChannelHelpers.RecipientString(to);
    if (string.IsNullOrEmpty(recipient)) throw new InvalidOperationException("Messenger recipient (PSID) is required.");
    if (string.IsNullOrEmpty(pageAccessToken)) throw new InvalidOperationException("Messenger page access token is not configured.");

    var body = new JsonObject
    {
      ["recipient"] = new JsonObject { ["id"] = recipient },
      ["messaging_type"] = defaultMessagingType,
      ["message"] = BuildMessagePart(message)
    };
    var result = await CallSendApi(body);
    var messageId = result["message_id"]?.GetValueKind() == JsonValueKind.String ? result["message_id"]!.GetValue<string>() : "";
    return ChannelHelpers.ToElement(new
    {
      messageId,
      deliveredAt = ChannelHelpers.NowIso(clock)
    });
  }

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, string body) =>
    VerifyWebhookSignature(headers, Encoding.UTF8.GetBytes(body));

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body)
  {
    if (string.IsNullOrEmpty(appSecret)) return false;

    var provided = ChannelHelpers.LookupHeader(headers, "x-hub-signature-256");
    if (string.IsNullOrEmpty(provided)) return false;

    var match = Regex.Match(provided.Trim(), @"^sha256=([0-9a-fA-F]+)\z");
    if (!match.Success) return false;

    var providedDigest = match.Groups[1].Value.ToLowerInvariant();
    var computed = ChannelHelpers.HmacSha256Hex(appSecret, body.Span);
    return ChannelHelpers.FixedTimeEqualsUtf8(computed, providedDigest);
  }

  public JsonElement ParseInbound(JsonElement payload)
  {
    if (payload.ValueKind != JsonValueKind.Object)
      throw new InvalidOperationException("Messenger inbound payload is not an object.");

    if (!ChannelHelpers.TryGetProp(payload, "entry", out var entries) ||
        entries.ValueKind != JsonValueKind.Array ||
        entries.GetArrayLength() == 0)
    {
      throw new InvalidOperationException("Messenger inbound payload has no messaging entries.");
    }

    var firstEntry = entries[0];
    if (!ChannelHelpers.TryGetProp(firstEntry, "messaging", out var messagingArray) ||
        messagingArray.ValueKind != JsonValueKind.Array ||
        messagingArray.GetArrayLength() == 0)
    {
      throw new InvalidOperationException("Messenger inbound payload has no messaging entries.");
    }

    var messaging = messagingArray[0];
    if (messaging.ValueKind != JsonValueKind.Object)
      throw new InvalidOperationException("Messenger inbound payload has no messaging entries.");

    return InboundFromMessaging(messaging, payload);
  }

  private JsonElement InboundFromMessaging(JsonElement messaging, JsonElement fullPayload)
  {
    var from = ChannelHelpers.TryGetProp(messaging, "sender", out var sender)
      ? ChannelHelpers.GetString(sender, "id") ?? ""
      : "";
    var receivedAt = ChannelHelpers.TryGetDouble(messaging, "timestamp", out var ts) && ts != 0
      ? WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)ts))
      : ChannelHelpers.NowIso(clock);

    var result = new JsonObject
    {
      ["from"] = from,
      ["channel"] = "messenger",
      ["payload"] = JsonNode.Parse(fullPayload.GetRawText()),
      ["receivedAt"] = receivedAt
    };

    if (ChannelHelpers.TryGetProp(messaging, "message", out var msg) && ChannelHelpers.IsJsTruthy(msg))
    {
      if (ChannelHelpers.TryGetProp(msg, "quick_reply", out var qr) &&
          ChannelHelpers.GetString(qr, "payload") is { } qrPayload)
      {
        result["text"] = qrPayload;
      }
      else if (ChannelHelpers.GetString(msg, "text") is { } text)
      {
        result["text"] = text;
      }

      if (ChannelHelpers.TryGetProp(msg, "attachments", out var rawAtts) &&
          rawAtts.ValueKind == JsonValueKind.Array &&
          rawAtts.GetArrayLength() > 0)
      {
        var normalized = new JsonArray();
        foreach (var att in rawAtts.EnumerateArray())
        {
          var norm = new JsonObject();
          if (ChannelHelpers.TryGetProp(att, "payload", out var attPayload) &&
              ChannelHelpers.TryGetTruthyString(attPayload, "url", out var url))
          {
            norm["url"] = url;
          }
          var ct = InferContentType(ChannelHelpers.GetString(att, "type"));
          if (ct != null) norm["contentType"] = ct;
          normalized.Add(norm);
        }
        result["attachments"] = normalized;
      }

      return ChannelHelpers.ToElement(result);
    }

    if (ChannelHelpers.TryGetProp(messaging, "postback", out var postback) && ChannelHelpers.IsJsTruthy(postback))
    {
      if (ChannelHelpers.GetString(postback, "payload") is { } pbPayload) result["text"] = pbPayload;
      else if (ChannelHelpers.GetString(postback, "title") is { } pbTitle) result["text"] = pbTitle;
      return ChannelHelpers.ToElement(result);
    }

    if ((ChannelHelpers.TryGetProp(messaging, "delivery", out var delivery) && ChannelHelpers.IsJsTruthy(delivery)) ||
        (ChannelHelpers.TryGetProp(messaging, "read", out var read) && ChannelHelpers.IsJsTruthy(read)))
    {
      return ChannelHelpers.ToElement(result);
    }

    throw new InvalidOperationException("Messenger inbound payload did not match a supported messaging variant.");
  }

  private static string? InferContentType(string? type) => type switch
  {
    "image" => "image/*",
    "video" => "video/*",
    "audio" => "audio/*",
    "file" => "application/octet-stream",
    _ => null
  };

  private static JsonObject BuildMessagePart(JsonElement message)
  {
    var kind = ChannelHelpers.GetString(message, "kind") ?? "text";
    var hasButtons = ChannelHelpers.TryGetProp(message, "buttons", out var buttons) &&
                     buttons.ValueKind == JsonValueKind.Array &&
                     buttons.GetArrayLength() > 0;
    var hasAttachments = ChannelHelpers.TryGetProp(message, "attachments", out var attachments) &&
                         attachments.ValueKind == JsonValueKind.Array &&
                         attachments.GetArrayLength() > 0;

    if (kind == "media" && hasAttachments)
    {
      var first = attachments[0];
      var payload = new JsonObject();
      if (ChannelHelpers.TryGetTruthyString(first, "url", out var url))
      {
        payload["url"] = url;
        payload["is_reusable"] = false;
      }
      return new JsonObject
      {
        ["attachment"] = new JsonObject
        {
          ["type"] = PickAttachmentType(first),
          ["payload"] = payload
        }
      };
    }

    if (kind == "rich" && hasButtons)
    {
      if (buttons.GetArrayLength() <= MaxTemplateButtons)
      {
        var btnArray = new JsonArray();
        foreach (var btn in buttons.EnumerateArray())
        {
          btnArray.Add(new JsonObject
          {
            ["type"] = "postback",
            ["title"] = ChannelHelpers.GetString(btn, "label"),
            ["payload"] = ChannelHelpers.GetString(btn, "value")
          });
        }
        return new JsonObject
        {
          ["attachment"] = new JsonObject
          {
            ["type"] = "template",
            ["payload"] = new JsonObject
            {
              ["template_type"] = "button",
              ["text"] = ChannelHelpers.GetString(message, "text") ?? "",
              ["buttons"] = btnArray
            }
          }
        };
      }

      var quickReplies = new JsonArray();
      foreach (var btn in buttons.EnumerateArray())
      {
        quickReplies.Add(new JsonObject
        {
          ["content_type"] = "text",
          ["title"] = ChannelHelpers.GetString(btn, "label"),
          ["payload"] = ChannelHelpers.GetString(btn, "value")
        });
      }
      var part = new JsonObject { ["quick_replies"] = quickReplies };
      if (ChannelHelpers.GetString(message, "text") is { } richText) part["text"] = richText;
      return part;
    }

    var textPart = new JsonObject();
    if (ChannelHelpers.GetString(message, "text") is { } plainText) textPart["text"] = plainText;
    return textPart;
  }

  private static string PickAttachmentType(JsonElement attachment)
  {
    var ct = ChannelHelpers.GetString(attachment, "contentType")?.ToLowerInvariant() ?? "";
    if (ct.StartsWith("image/", StringComparison.Ordinal)) return "image";
    if (ct.StartsWith("video/", StringComparison.Ordinal)) return "video";
    if (ct.StartsWith("audio/", StringComparison.Ordinal)) return "audio";

    var filename = ChannelHelpers.GetString(attachment, "filename")?.ToLowerInvariant() ?? "";
    if (Regex.IsMatch(filename, @"\.(?:png|jpg|jpeg|gif|webp|bmp)\z")) return "image";
    if (Regex.IsMatch(filename, @"\.(?:mp4|mov|webm|avi|mkv)\z")) return "video";
    if (Regex.IsMatch(filename, @"\.(?:mp3|wav|ogg|m4a|aac|flac)\z")) return "audio";

    return "file";
  }

  private async Task<JsonObject> CallSendApi(JsonObject body)
  {
    var url = $"{apiBaseUrl}/{apiVersion}/me/messages?access_token={WireFormat.Encode(pageAccessToken!)}";
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Post, url)
    {
      Content = new ByteArrayContent(Encoding.UTF8.GetBytes(ChannelHelpers.ToJsonString(body)))
    };
    req.Content.Headers.ContentType = new("application/json");

    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException($"Messenger channel request failed ({ex.GetType().Name}).");
    }

    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        throw new InvalidOperationException($"Messenger channel request returned HTTP {(int)response.StatusCode}.");
      }

      JsonNode? parsed;
      try
      {
        var raw = await response.Content.ReadAsStringAsync(cts.Token);
        parsed = JsonNode.Parse(raw);
      }
      catch (Exception)
      {
        throw new InvalidOperationException("Messenger channel returned invalid JSON.");
      }

      if (parsed is not JsonObject obj)
      {
        throw new InvalidOperationException("Messenger channel returned an invalid response.");
      }
      if (obj.TryGetPropertyValue("error", out var err) && ChannelHelpers.IsJsTruthy(err))
      {
        throw new InvalidOperationException("Messenger rejected the message.");
      }
      return obj;
    }
  }
}

public sealed record SlackChannelOptions(
  string? BotToken = null,
  string? SigningSecret = null,
  int SignatureToleranceSeconds = 300,
  string? ApiBaseUrl = null,
  int TimeoutMs = 10000);

public sealed class SlackChannelProvider(
  HttpClient client,
  SlackChannelOptions? config = null,
  TimeProvider? clock = null,
  Func<string, string?>? env = null) : IChannelProvider
{
  private const string DefaultApiBase = "https://slack.com/api";

  private readonly string? botToken = config?.BotToken ?? (env ?? Environment.GetEnvironmentVariable)("SLACK_BOT_TOKEN");
  private readonly string? signingSecret = config?.SigningSecret ?? (env ?? Environment.GetEnvironmentVariable)("SLACK_SIGNING_SECRET");
  private readonly int toleranceSeconds = config?.SignatureToleranceSeconds ?? 300;
  private readonly string apiBaseUrl = (config?.ApiBaseUrl ?? DefaultApiBase).TrimEnd('/');
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;

  public string Name => "slack";

  public JsonElement ListSupportedFeatures() => ChannelHelpers.ToElement(new
  {
    text = true,
    buttons = true,
    attachments = true,
    threads = true,
    signedWebhooks = true
  });

  public Task<JsonElement> SendMessage(string to, JsonElement message) =>
    SendMessage(JsonSerializer.SerializeToElement(to), message);

  public async Task<JsonElement> SendMessage(JsonElement to, JsonElement message)
  {
    if (string.IsNullOrEmpty(botToken))
      throw new InvalidOperationException("Slack channel provider requires a bot token. Set config.botToken or SLACK_BOT_TOKEN.");

    var args = BuildPostMessageArgs(ChannelHelpers.RecipientString(to), message);
    var response = await PostMessage(args);

    if (response["ok"]?.GetValueKind() != JsonValueKind.True)
      throw new InvalidOperationException("Slack rejected chat.postMessage.");

    var ts = response["ts"]?.GetValueKind() == JsonValueKind.String ? response["ts"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(ts))
      throw new InvalidOperationException("Slack chat.postMessage response missing ts");

    var deliveredAt = double.TryParse(ts, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds) && double.IsFinite(seconds)
      ? WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(seconds * 1000)))
      : ChannelHelpers.NowIso(clock);

    return ChannelHelpers.ToElement(new
    {
      messageId = ts,
      deliveredAt
    });
  }

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, string body) =>
    VerifyWebhookSignature(headers, Encoding.UTF8.GetBytes(body));

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body)
  {
    if (string.IsNullOrEmpty(signingSecret)) return false;

    var signature = ChannelHelpers.LookupHeader(headers, "x-slack-signature");
    var timestamp = ChannelHelpers.LookupHeader(headers, "x-slack-request-timestamp");
    if (string.IsNullOrEmpty(signature) || string.IsNullOrEmpty(timestamp) || !Regex.IsMatch(timestamp, @"^\d{1,20}\z"))
      return false;

    if (!long.TryParse(timestamp, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ts))
      return false;

    var nowSeconds = (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeSeconds();
    if (Math.Abs(nowSeconds - ts) > toleranceSeconds) return false;

    var prefix = Encoding.UTF8.GetBytes($"v0:{timestamp}:");
    var payload = new byte[prefix.Length + body.Length];
    Buffer.BlockCopy(prefix, 0, payload, 0, prefix.Length);
    body.Span.CopyTo(payload.AsSpan(prefix.Length));

    var computed = "v0=" + ChannelHelpers.HmacSha256Hex(signingSecret, payload);
    return ChannelHelpers.FixedTimeEqualsUtf8(computed, signature);
  }

  public JsonElement ParseInbound(JsonElement payload)
  {
    if (payload.ValueKind == JsonValueKind.String)
    {
      var fields = ParseUrlEncoded(payload.GetString() ?? "");
      return ParseSlashCommand(fields, payload);
    }

    if (payload.ValueKind != JsonValueKind.Object)
      throw new InvalidOperationException("Slack parseInbound: payload is not an object");

    if (ChannelHelpers.GetString(payload, "command") is not null &&
        ChannelHelpers.GetString(payload, "user_id") is not null)
    {
      var fields = new Dictionary<string, string>(StringComparer.Ordinal);
      foreach (var prop in payload.EnumerateObject())
      {
        if (prop.Value.ValueKind == JsonValueKind.String) fields[prop.Name] = prop.Value.GetString() ?? "";
      }
      return ParseSlashCommand(fields, payload);
    }

    if (ChannelHelpers.GetString(payload, "type") == "event_callback" &&
        ChannelHelpers.TryGetProp(payload, "event", out var evt) &&
        evt.ValueKind == JsonValueKind.Object)
    {
      var text = ChannelHelpers.GetString(evt, "text");
      var user = ChannelHelpers.GetString(evt, "user") ?? "unknown";
      var threadTs = ChannelHelpers.GetString(evt, "thread_ts");
      var tsRaw = ChannelHelpers.GetString(evt, "ts");

      var receivedAt = !string.IsNullOrEmpty(tsRaw) &&
                       double.TryParse(tsRaw, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds) &&
                       double.IsFinite(seconds)
        ? WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(seconds * 1000)))
        : ChannelHelpers.NowIso(clock);

      var inbound = new JsonObject
      {
        ["from"] = user,
        ["channel"] = "slack",
        ["payload"] = JsonNode.Parse(payload.GetRawText()),
        ["receivedAt"] = receivedAt
      };
      if (text != null) inbound["text"] = text;
      if (!string.IsNullOrEmpty(threadTs)) inbound["thread_id"] = threadTs;
      return ChannelHelpers.ToElement(inbound);
    }

    throw new InvalidOperationException("Slack parseInbound: unrecognised payload shape");
  }

  private JsonElement ParseSlashCommand(Dictionary<string, string> fields, JsonElement payload)
  {
    var command = fields.GetValueOrDefault("command") ?? "/unknown";
    var userId = fields.GetValueOrDefault("user_id") ?? "unknown";
    var text = fields.GetValueOrDefault("text") ?? "";
    var result = new JsonObject
    {
      ["from"] = userId,
      ["channel"] = "slack",
      ["text"] = $"{command} {text}".Trim(),
      ["payload"] = JsonNode.Parse(payload.GetRawText()),
      ["receivedAt"] = ChannelHelpers.NowIso(clock)
    };
    return ChannelHelpers.ToElement(result);
  }

  private static Dictionary<string, string> ParseUrlEncoded(string body)
  {
    var result = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var pair in body.Split('&'))
    {
      if (pair.Length == 0) continue;
      var eq = pair.IndexOf('=');
      var key = eq == -1 ? pair : pair[..eq];
      var val = eq == -1 ? "" : pair[(eq + 1)..];
      result[Uri.UnescapeDataString(key.Replace('+', ' '))] = Uri.UnescapeDataString(val.Replace('+', ' '));
    }
    return result;
  }

  private static JsonObject BuildPostMessageArgs(string to, JsonElement message)
  {
    var args = new JsonObject { ["channel"] = to };

    if (ChannelHelpers.GetString(message, "text") is { } text) args["text"] = text;
    if (ChannelHelpers.TryGetTruthyString(message, "thread_id", out var threadId)) args["thread_ts"] = threadId;

    var kind = ChannelHelpers.GetString(message, "kind") ?? "text";
    if (kind == "rich" &&
        ChannelHelpers.TryGetProp(message, "buttons", out var buttons) &&
        buttons.ValueKind == JsonValueKind.Array &&
        buttons.GetArrayLength() > 0)
    {
      var blocks = new JsonArray();
      if (ChannelHelpers.TryGetTruthyString(message, "text", out var sectionText))
      {
        blocks.Add(new JsonObject
        {
          ["type"] = "section",
          ["text"] = new JsonObject { ["type"] = "mrkdwn", ["text"] = sectionText }
        });
      }
      var elements = new JsonArray();
      var index = 0;
      foreach (var button in buttons.EnumerateArray())
      {
        elements.Add(new JsonObject
        {
          ["type"] = "button",
          ["text"] = new JsonObject
          {
            ["type"] = "plain_text",
            ["text"] = ChannelHelpers.GetString(button, "label")
          },
          ["value"] = ChannelHelpers.GetString(button, "value"),
          ["action_id"] = $"mol_action_{index}"
        });
        index++;
      }
      blocks.Add(new JsonObject
      {
        ["type"] = "actions",
        ["elements"] = elements
      });
      args["blocks"] = blocks;
    }

    if (ChannelHelpers.TryGetProp(message, "attachments", out var attachments) &&
        attachments.ValueKind == JsonValueKind.Array &&
        attachments.GetArrayLength() > 0)
    {
      var slackAttachments = new JsonArray();
      foreach (var att in attachments.EnumerateArray())
      {
        var item = new JsonObject();
        if (ChannelHelpers.TryGetTruthyString(att, "filename", out var filename)) item["title"] = filename;
        if (ChannelHelpers.TryGetTruthyString(att, "caption", out var caption)) item["text"] = caption;
        if (ChannelHelpers.TryGetTruthyString(att, "url", out var url))
        {
          if (ChannelHelpers.GetString(att, "contentType")?.StartsWith("image/", StringComparison.Ordinal) == true)
            item["image_url"] = url;
          else
            item["title_link"] = url;
        }
        if (ChannelHelpers.TryGetTruthyString(att, "caption", out var fallback)) item["fallback"] = fallback;
        slackAttachments.Add(item);
      }
      args["attachments"] = slackAttachments;
    }

    return args;
  }

  private async Task<JsonObject> PostMessage(JsonObject args)
  {
    var pairs = new List<string>();
    foreach (var pair in args)
    {
      if (pair.Value is null) continue;
      var valueText = pair.Value is JsonValue val && val.GetValueKind() == JsonValueKind.String
        ? val.GetValue<string>()
        : ChannelHelpers.ToJsonString(pair.Value);
      pairs.Add($"{WireFormat.Encode(pair.Key)}={WireFormat.Encode(valueText)}");
    }
    var formBody = string.Join("&", pairs);

    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Post, apiBaseUrl + "/chat.postMessage")
    {
      Content = new ByteArrayContent(Encoding.UTF8.GetBytes(formBody))
    };
    req.Content.Headers.ContentType = new("application/x-www-form-urlencoded");
    req.Headers.TryAddWithoutValidation("Accept", "application/json");
    req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + botToken);

    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException($"Slack channel request failed ({ex.GetType().Name}).");
    }

    using (response)
    {
      var status = (int)response.StatusCode;
      if (status == 429)
        throw new InvalidOperationException("Slack channel request returned HTTP 429.");
      if (status is >= 400 and < 600)
        throw new InvalidOperationException($"Slack channel request returned HTTP {status}.");
      if (status != 200)
        throw new InvalidOperationException("Slack channel request failed (HttpRequestException).");

      var raw = await response.Content.ReadAsStringAsync(cts.Token);
      JsonNode? parsed;
      try
      {
        parsed = JsonNode.Parse(raw);
      }
      catch (Exception)
      {
        throw new InvalidOperationException("Slack rejected chat.postMessage.");
      }

      if (parsed is not JsonObject obj)
        throw new InvalidOperationException("Slack rejected chat.postMessage.");

      return obj;
    }
  }
}

public sealed record TelegramChannelOptions(
  string? BotToken = null,
  string? WebhookSecret = null,
  string DefaultParseMode = "HTML",
  string? ApiBaseUrl = null,
  int TimeoutMs = 10000);

public sealed class TelegramChannelProvider(
  HttpClient client,
  TelegramChannelOptions? config = null,
  TimeProvider? clock = null,
  Func<string, string?>? env = null) : IChannelProvider
{
  private const string DefaultApiBase = "https://api.telegram.org";

  private readonly string? botToken = config?.BotToken ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_TELEGRAM_BOT_TOKEN");
  private readonly string? webhookSecret = config?.WebhookSecret ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_TELEGRAM_WEBHOOK_SECRET");
  private readonly string defaultParseMode = config?.DefaultParseMode ?? "HTML";
  private readonly string apiBaseUrl = (config?.ApiBaseUrl ?? DefaultApiBase).TrimEnd('/');
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;

  public string Name => "telegram";

  public JsonElement ListSupportedFeatures() => ChannelHelpers.ToElement(new
  {
    text = true,
    buttons = true,
    attachments = true,
    threads = true,
    signedWebhooks = false
  });

  public Task<JsonElement> SendMessage(string to, JsonElement message) =>
    SendMessage(JsonSerializer.SerializeToElement(to), message);

  public async Task<JsonElement> SendMessage(JsonElement to, JsonElement message)
  {
    if (string.IsNullOrEmpty(botToken))
      throw new InvalidOperationException("Telegram bot token is not configured.");

    var method = PickBotMethod(message);
    var body = BuildRequestBody(ChannelHelpers.RecipientString(to), message, defaultParseMode, method);
    var result = await CallBotApi(method, body);

    var deliveredAt = result["date"] is JsonValue dateVal &&
                      dateVal.GetValueKind() == JsonValueKind.Number &&
                      dateVal.Deserialize<double>() is var epochSec &&
                      epochSec != 0 &&
                      double.IsFinite(epochSec)
      ? WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(epochSec * 1000)))
      : ChannelHelpers.NowIso(clock);

    var messageId = result["message_id"] switch
    {
      null => "undefined",
      JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>(),
      JsonValue v when v.GetValueKind() == JsonValueKind.Number => v.ToJsonString(),
      var other => other.ToString()
    };

    return ChannelHelpers.ToElement(new { messageId, deliveredAt });
  }

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, string body) =>
    VerifyWebhookSignature(headers, Encoding.UTF8.GetBytes(body));

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body)
  {
    if (string.IsNullOrEmpty(webhookSecret)) return false;
    var provided = ChannelHelpers.LookupHeader(headers, "x-telegram-bot-api-secret-token");
    if (string.IsNullOrEmpty(provided)) return false;
    return ChannelHelpers.FixedTimeEqualsUtf8(provided, webhookSecret);
  }

  public JsonElement ParseInbound(JsonElement payload)
  {
    if (payload.ValueKind != JsonValueKind.Object)
      throw new InvalidOperationException("Telegram inbound payload is not an object.");

    if (TryPickMessage(payload, out var msg) && msg.ValueKind == JsonValueKind.Object)
      return InboundFromMessage(msg, payload);

    if (ChannelHelpers.TryGetProp(payload, "callback_query", out var cb) && cb.ValueKind == JsonValueKind.Object)
    {
      var cbFrom = ChannelHelpers.TryGetProp(cb, "from", out var f) ? f : default;
      var result = new JsonObject
      {
        ["from"] = SenderId(cbFrom),
        ["channel"] = "telegram"
      };
      if (ChannelHelpers.GetString(cb, "data") is { } data) result["text"] = data;
      result["payload"] = JsonNode.Parse(payload.GetRawText());
      result["receivedAt"] = ChannelHelpers.NowIso(clock);
      if (ChannelHelpers.TryGetProp(cb, "message", out var inner) &&
          inner.ValueKind == JsonValueKind.Object &&
          ChannelHelpers.TryGetProp(inner, "message_thread_id", out var tid) &&
          tid.ValueKind == JsonValueKind.Number)
      {
        result["thread_id"] = ChannelHelpers.NumberToJsString(tid);
      }
      return ChannelHelpers.ToElement(result);
    }

    if (ChannelHelpers.TryGetProp(payload, "inline_query", out var iq) &&
        iq.ValueKind == JsonValueKind.Object &&
        ChannelHelpers.GetString(iq, "query") is { } iqQuery)
    {
      var iqFrom = ChannelHelpers.TryGetProp(iq, "from", out var f) ? f : default;
      var result = new JsonObject
      {
        ["from"] = SenderId(iqFrom),
        ["channel"] = "telegram",
        ["text"] = iqQuery,
        ["payload"] = JsonNode.Parse(payload.GetRawText()),
        ["receivedAt"] = ChannelHelpers.NowIso(clock)
      };
      return ChannelHelpers.ToElement(result);
    }

    throw new InvalidOperationException("Telegram inbound payload did not match a supported update variant.");
  }

  private static bool TryPickMessage(JsonElement update, out JsonElement msg)
  {
    foreach (var key in new[] { "message", "edited_message", "channel_post", "edited_channel_post" })
    {
      if (ChannelHelpers.TryGetProp(update, key, out msg) && msg.ValueKind != JsonValueKind.Null)
        return true;
    }
    msg = default;
    return false;
  }

  private JsonElement InboundFromMessage(JsonElement msg, JsonElement fullUpdate)
  {
    var senderObj = ChannelHelpers.TryGetProp(msg, "from", out var fromElem) && fromElem.ValueKind != JsonValueKind.Null
      ? fromElem
      : ChannelHelpers.TryGetProp(msg, "chat", out var chatElem) ? chatElem : default;

    var receivedAt = ChannelHelpers.TryGetDouble(msg, "date", out var dateSec) && dateSec != 0
      ? WireFormat.Iso(DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Truncate(dateSec * 1000)))
      : ChannelHelpers.NowIso(clock);

    var result = new JsonObject
    {
      ["from"] = SenderId(senderObj),
      ["channel"] = "telegram",
      ["payload"] = JsonNode.Parse(fullUpdate.GetRawText()),
      ["receivedAt"] = receivedAt
    };

    var caption = ChannelHelpers.GetString(msg, "caption");
    var text = ChannelHelpers.GetString(msg, "text") ?? caption;
    if (text != null) result["text"] = text;

    var attachments = new JsonArray();
    if (ChannelHelpers.TryGetProp(msg, "photo", out var photos) &&
        photos.ValueKind == JsonValueKind.Array &&
        photos.GetArrayLength() > 0)
    {
      var largest = photos[photos.GetArrayLength() - 1];
      if (largest.ValueKind == JsonValueKind.Object &&
          ChannelHelpers.GetString(largest, "file_id") is { } fileId)
      {
        var photoAtt = new JsonObject
        {
          ["filename"] = ChannelHelpers.GetString(largest, "file_unique_id") ?? fileId,
          ["contentType"] = "image/jpeg"
        };
        if (!string.IsNullOrEmpty(caption)) photoAtt["caption"] = caption;
        attachments.Add(photoAtt);
      }
    }

    if (ChannelHelpers.TryGetProp(msg, "document", out var doc) && doc.ValueKind == JsonValueKind.Object)
    {
      var docAtt = new JsonObject();
      if (ChannelHelpers.TryGetTruthyString(doc, "file_name", out var fileName)) docAtt["filename"] = fileName;
      if (ChannelHelpers.TryGetTruthyString(doc, "mime_type", out var mimeType)) docAtt["contentType"] = mimeType;
      if (!string.IsNullOrEmpty(caption)) docAtt["caption"] = caption;
      attachments.Add(docAtt);
    }

    if (attachments.Count > 0) result["attachments"] = attachments;

    if (ChannelHelpers.TryGetProp(msg, "message_thread_id", out var threadId) && threadId.ValueKind == JsonValueKind.Number)
      result["thread_id"] = ChannelHelpers.NumberToJsString(threadId);

    return ChannelHelpers.ToElement(result);
  }

  private static string SenderId(JsonElement value)
  {
    if (value.ValueKind != JsonValueKind.Object ||
        !ChannelHelpers.TryGetProp(value, "id", out var idElem) ||
        idElem.ValueKind != JsonValueKind.Number)
    {
      throw new InvalidOperationException("Telegram inbound payload has no valid sender id.");
    }
    var num = idElem.GetDouble();
    if (!double.IsFinite(num) || !double.IsInteger(num) || Math.Abs(num) > 9007199254740991d)
      throw new InvalidOperationException("Telegram inbound payload has no valid sender id.");
    return ((long)num).ToString(CultureInfo.InvariantCulture);
  }

  private static string PickBotMethod(JsonElement message)
  {
    if (ChannelHelpers.GetString(message, "kind") == "media" &&
        ChannelHelpers.TryGetProp(message, "attachments", out var atts) &&
        atts.ValueKind == JsonValueKind.Array &&
        atts.GetArrayLength() > 0)
    {
      var first = atts[0];
      if (IsImageAttachment(first)) return "sendPhoto";
      return "sendDocument";
    }
    return "sendMessage";
  }

  private static bool IsImageAttachment(JsonElement attachment)
  {
    if (ChannelHelpers.TryGetTruthyString(attachment, "contentType", out var ct) &&
        ct.StartsWith("image/", StringComparison.Ordinal))
    {
      return true;
    }
    if (ChannelHelpers.TryGetTruthyString(attachment, "filename", out var filename) &&
        Regex.IsMatch(filename, @"\.(?:png|jpg|jpeg|gif|webp)\z", RegexOptions.IgnoreCase))
    {
      return true;
    }
    return false;
  }

  private static JsonObject BuildRequestBody(string to, JsonElement message, string defaultParseMode, string method)
  {
    var body = new JsonObject { ["chat_id"] = to };

    if (ChannelHelpers.TryGetTruthyString(message, "thread_id", out var threadId))
    {
      var trimmed = threadId.Trim();
      if (trimmed.Length == 0)
      {
        body["message_thread_id"] = 0;
      }
      else if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) && double.IsFinite(parsed))
      {
        body["message_thread_id"] = double.IsInteger(parsed) && Math.Abs(parsed) <= long.MaxValue
          ? JsonValue.Create((long)parsed)
          : JsonValue.Create(parsed);
      }
      else
      {
        body["message_thread_id"] = threadId;
      }
    }

    if (ChannelHelpers.TryGetTruthyString(message, "text", out _))
      body["parse_mode"] = defaultParseMode;

    if (method == "sendMessage")
    {
      if (ChannelHelpers.GetString(message, "text") is { } text) body["text"] = text;
    }
    else if (ChannelHelpers.TryGetProp(message, "attachments", out var atts) &&
             atts.ValueKind == JsonValueKind.Array &&
             atts.GetArrayLength() > 0)
    {
      var attachment = atts[0];
      if (ChannelHelpers.TryGetTruthyString(attachment, "url", out var fileUrl))
        body[method == "sendPhoto" ? "photo" : "document"] = fileUrl;
      var caption = ChannelHelpers.GetString(message, "text") ?? ChannelHelpers.GetString(attachment, "caption");
      if (caption != null) body["caption"] = caption;
    }

    if (ChannelHelpers.TryGetProp(message, "buttons", out var buttons) &&
        buttons.ValueKind == JsonValueKind.Array &&
        buttons.GetArrayLength() > 0)
    {
      var row = new JsonArray();
      foreach (var btn in buttons.EnumerateArray())
      {
        row.Add(new JsonObject
        {
          ["text"] = ChannelHelpers.GetString(btn, "label"),
          ["callback_data"] = ChannelHelpers.GetString(btn, "value")
        });
      }
      body["reply_markup"] = new JsonObject
      {
        ["inline_keyboard"] = new JsonArray { row }
      };
    }

    return body;
  }

  private async Task<JsonObject> CallBotApi(string method, JsonObject body)
  {
    var url = $"{apiBaseUrl}/bot{botToken}/{method}";
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Post, url)
    {
      Content = new ByteArrayContent(Encoding.UTF8.GetBytes(ChannelHelpers.ToJsonString(body)))
    };
    req.Content.Headers.ContentType = new("application/json");

    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException($"Telegram channel request failed ({ex.GetType().Name}).");
    }

    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        throw new InvalidOperationException($"Telegram channel request returned HTTP {(int)response.StatusCode}.");
      }

      JsonNode? parsed;
      try
      {
        var raw = await response.Content.ReadAsStringAsync(cts.Token);
        parsed = JsonNode.Parse(raw);
      }
      catch (Exception)
      {
        throw new InvalidOperationException("Telegram channel returned invalid JSON.");
      }

      if (parsed is not JsonObject envelope)
      {
        throw new InvalidOperationException("Telegram channel returned an invalid response.");
      }
      if (envelope["ok"]?.GetValueKind() != JsonValueKind.True || !envelope.TryGetPropertyValue("result", out var resNode) || resNode is not JsonObject resObj)
      {
        throw new InvalidOperationException($"Telegram rejected {method}.");
      }
      return resObj;
    }
  }
}

public sealed record WhatsAppChannelOptions(
  string? AccessToken = null,
  string? PhoneNumberId = null,
  string? AppSecret = null,
  string? ApiBaseUrl = null,
  string ApiVersion = "v22.0",
  int TimeoutMs = 10000);

public sealed class WhatsAppChannelProvider(
  HttpClient client,
  WhatsAppChannelOptions? config = null,
  TimeProvider? clock = null,
  Func<string, string?>? env = null) : IChannelProvider
{
  private const string DefaultApiBase = "https://graph.facebook.com";
  private const string SignaturePrefix = "sha256=";

  private readonly string? accessToken = config?.AccessToken ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_WHATSAPP_ACCESS_TOKEN");
  private readonly string? phoneNumberId = config?.PhoneNumberId ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_WHATSAPP_PHONE_NUMBER_ID");
  private readonly string? appSecret = config?.AppSecret ?? (env ?? Environment.GetEnvironmentVariable)("CHANNEL_WHATSAPP_APP_SECRET");
  private readonly string apiBaseUrl = (config?.ApiBaseUrl ?? DefaultApiBase).TrimEnd('/');
  private readonly string apiVersion = config?.ApiVersion ?? "v22.0";
  private readonly int timeoutMs = config?.TimeoutMs ?? 10000;

  public string Name => "whatsapp";

  public JsonElement ListSupportedFeatures() => ChannelHelpers.ToElement(new
  {
    text = true,
    buttons = true,
    attachments = true,
    threads = false,
    signedWebhooks = true
  });

  public Task<JsonElement> SendMessage(string to, JsonElement message) =>
    SendMessage(JsonSerializer.SerializeToElement(to), message);

  public async Task<JsonElement> SendMessage(JsonElement to, JsonElement message)
  {
    if (string.IsNullOrEmpty(accessToken))
      throw new InvalidOperationException("WhatsApp access token is not configured.");
    if (string.IsNullOrEmpty(phoneNumberId))
      throw new InvalidOperationException("WhatsApp phone-number id is not configured.");

    var body = PickRequestBody(ChannelHelpers.RecipientString(to), message);
    var result = await CallCloudApi(body);

    var id = result["messages"] is JsonArray msgs &&
             msgs.Count > 0 &&
             msgs[0]?["id"] is JsonValue idVal &&
             idVal.GetValueKind() == JsonValueKind.String
      ? idVal.GetValue<string>()
      : null;

    if (string.IsNullOrEmpty(id))
      throw new InvalidOperationException("WhatsApp Cloud API response did not include a message id.");

    return ChannelHelpers.ToElement(new
    {
      messageId = id,
      deliveredAt = ChannelHelpers.NowIso(clock)
    });
  }

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, string body) =>
    VerifyWebhookSignature(headers, Encoding.UTF8.GetBytes(body));

  public bool VerifyWebhookSignature(IReadOnlyDictionary<string, string> headers, ReadOnlyMemory<byte> body)
  {
    if (string.IsNullOrEmpty(appSecret)) return false;

    var provided = ChannelHelpers.LookupHeader(headers, "x-hub-signature-256")?.Trim();
    if (string.IsNullOrEmpty(provided) || !provided.StartsWith(SignaturePrefix, StringComparison.Ordinal))
      return false;

    var givenHex = provided[SignaturePrefix.Length..].Trim().ToLowerInvariant();
    var expectedHex = ChannelHelpers.HmacSha256Hex(appSecret, body.Span);
    return ChannelHelpers.FixedTimeEqualsUtf8(givenHex, expectedHex);
  }

  public JsonElement ParseInbound(JsonElement payload)
  {
    if (payload.ValueKind != JsonValueKind.Object)
      throw new InvalidOperationException("WhatsApp inbound payload is not an object.");

    if (!ChannelHelpers.TryGetProp(payload, "entry", out var entries) ||
        entries.ValueKind != JsonValueKind.Array ||
        entries.GetArrayLength() == 0 ||
        !ChannelHelpers.TryGetProp(entries[0], "changes", out var changes) ||
        changes.ValueKind != JsonValueKind.Array ||
        changes.GetArrayLength() == 0 ||
        !ChannelHelpers.TryGetProp(changes[0], "value", out var value) ||
        value.ValueKind != JsonValueKind.Object)
    {
      throw new InvalidOperationException("WhatsApp inbound payload did not match a supported webhook variant.");
    }

    if (ChannelHelpers.TryGetProp(value, "messages", out var messages) &&
        messages.ValueKind == JsonValueKind.Array &&
        messages.GetArrayLength() > 0 &&
        messages[0].ValueKind == JsonValueKind.Object)
    {
      return InboundFromMessage(messages[0], payload);
    }

    var displayPhone = ChannelHelpers.TryGetProp(value, "metadata", out var meta)
      ? ChannelHelpers.GetString(meta, "display_phone_number") ?? ""
      : "";

    return ChannelHelpers.ToElement(new JsonObject
    {
      ["from"] = displayPhone,
      ["channel"] = "whatsapp",
      ["payload"] = JsonNode.Parse(payload.GetRawText()),
      ["receivedAt"] = ChannelHelpers.NowIso(clock)
    });
  }

  private JsonElement InboundFromMessage(JsonElement msg, JsonElement fullPayload)
  {
    var tsRaw = ChannelHelpers.GetString(msg, "timestamp");
    var receivedAt = !string.IsNullOrEmpty(tsRaw) &&
                     long.TryParse(tsRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var tsSec)
      ? WireFormat.Iso(DateTimeOffset.FromUnixTimeSeconds(tsSec))
      : ChannelHelpers.NowIso(clock);

    var result = new JsonObject
    {
      ["from"] = ChannelHelpers.GetString(msg, "from") ?? "",
      ["channel"] = "whatsapp",
      ["payload"] = JsonNode.Parse(fullPayload.GetRawText()),
      ["receivedAt"] = receivedAt
    };

    var type = ChannelHelpers.GetString(msg, "type");
    switch (type)
    {
      case "text":
        if (ChannelHelpers.TryGetProp(msg, "text", out var textObj) &&
            ChannelHelpers.GetString(textObj, "body") is { } bodyText)
        {
          result["text"] = bodyText;
        }
        break;
      case "button":
        if (ChannelHelpers.TryGetProp(msg, "button", out var buttonObj))
        {
          var buttonText = ChannelHelpers.GetString(buttonObj, "payload") ?? ChannelHelpers.GetString(buttonObj, "text");
          if (buttonText != null) result["text"] = buttonText;
        }
        break;
      case "interactive":
        if (ChannelHelpers.TryGetProp(msg, "interactive", out var interactiveObj))
        {
          var btnReply = ChannelHelpers.TryGetProp(interactiveObj, "button_reply", out var br) ? br : default;
          var listReply = ChannelHelpers.TryGetProp(interactiveObj, "list_reply", out var lr) ? lr : default;
          var id = ChannelHelpers.GetString(btnReply, "id") ??
                   ChannelHelpers.GetString(listReply, "id") ??
                   ChannelHelpers.GetString(btnReply, "title") ??
                   ChannelHelpers.GetString(listReply, "title");
          if (id != null) result["text"] = id;
        }
        break;
      case "location":
        if (ChannelHelpers.TryGetProp(msg, "location", out var loc) && loc.ValueKind == JsonValueKind.Object)
        {
          var lat = ChannelHelpers.TryGetProp(loc, "latitude", out var latEl) ? ChannelHelpers.NumberToJsString(latEl) : "";
          var lon = ChannelHelpers.TryGetProp(loc, "longitude", out var lonEl) ? ChannelHelpers.NumberToJsString(lonEl) : "";
          var parts = new List<string> { $"{lat},{lon}" };
          if (ChannelHelpers.TryGetTruthyString(loc, "name", out var locName)) parts.Add(locName);
          if (ChannelHelpers.TryGetTruthyString(loc, "address", out var locAddr)) parts.Add(locAddr);
          result["text"] = string.Join(" ", parts);
        }
        break;
      case "image":
      case "audio":
      case "video":
      case "document":
      case "sticker":
        if (ChannelHelpers.TryGetProp(msg, type, out var media) && media.ValueKind == JsonValueKind.Object)
        {
          var att = new JsonObject();
          if (ChannelHelpers.TryGetTruthyString(media, "filename", out var fn)) att["filename"] = fn;
          if (ChannelHelpers.TryGetTruthyString(media, "mime_type", out var mt)) att["contentType"] = mt;
          if (ChannelHelpers.TryGetTruthyString(media, "caption", out var cap)) att["caption"] = cap;
          result["attachments"] = new JsonArray { att };
          if (ChannelHelpers.GetString(media, "caption") is { } rawCap) result["text"] = rawCap;
        }
        break;
    }

    return ChannelHelpers.ToElement(result);
  }

  private static JsonObject PickRequestBody(string to, JsonElement message)
  {
    if (ChannelHelpers.TryGetProp(message, "payload", out var ext) &&
        ChannelHelpers.TryGetProp(ext, "template", out var template) &&
        template.ValueKind == JsonValueKind.Object)
    {
      return BuildTemplateBody(to, template);
    }

    var kind = ChannelHelpers.GetString(message, "kind") ?? "text";
    if (kind == "rich" &&
        ChannelHelpers.TryGetProp(message, "buttons", out var buttons) &&
        buttons.ValueKind == JsonValueKind.Array &&
        buttons.GetArrayLength() > 0)
    {
      return BuildInteractiveBody(to, ChannelHelpers.GetString(message, "text"), buttons);
    }

    if (kind == "media" &&
        ChannelHelpers.TryGetProp(message, "attachments", out var attachments) &&
        attachments.ValueKind == JsonValueKind.Array &&
        attachments.GetArrayLength() > 0)
    {
      var first = attachments[0];
      var media = BuildMediaBody(to, first, ChannelHelpers.GetString(message, "text"));
      if (media != null) return media;
    }

    return new JsonObject
    {
      ["messaging_product"] = "whatsapp",
      ["recipient_type"] = "individual",
      ["to"] = to,
      ["type"] = "text",
      ["text"] = new JsonObject { ["body"] = ChannelHelpers.GetString(message, "text") ?? "" }
    };
  }

  private static JsonObject BuildTemplateBody(string to, JsonElement template)
  {
    var tplObj = new JsonObject
    {
      ["name"] = ChannelHelpers.GetString(template, "name"),
      ["language"] = new JsonObject { ["code"] = ChannelHelpers.GetString(template, "language") }
    };

    if (ChannelHelpers.TryGetProp(template, "bodyParameters", out var bodyParams) &&
        bodyParams.ValueKind == JsonValueKind.Array &&
        bodyParams.GetArrayLength() > 0)
    {
      var parameters = new JsonArray();
      foreach (var p in bodyParams.EnumerateArray())
      {
        parameters.Add(new JsonObject
        {
          ["type"] = "text",
          ["text"] = p.GetString()
        });
      }
      tplObj["components"] = new JsonArray
      {
        new JsonObject
        {
          ["type"] = "body",
          ["parameters"] = parameters
        }
      };
    }

    return new JsonObject
    {
      ["messaging_product"] = "whatsapp",
      ["recipient_type"] = "individual",
      ["to"] = to,
      ["type"] = "template",
      ["template"] = tplObj
    };
  }

  private static JsonObject BuildInteractiveBody(string to, string? text, JsonElement buttons)
  {
    var trimmed = new JsonArray();
    var count = 0;
    foreach (var btn in buttons.EnumerateArray())
    {
      if (count >= 3) break;
      trimmed.Add(new JsonObject
      {
        ["type"] = "reply",
        ["reply"] = new JsonObject
        {
          ["id"] = ChannelHelpers.GetString(btn, "value"),
          ["title"] = ChannelHelpers.GetString(btn, "label")
        }
      });
      count++;
    }

    var interactive = new JsonObject { ["type"] = "button" };
    if (!string.IsNullOrEmpty(text)) interactive["body"] = new JsonObject { ["text"] = text };
    interactive["action"] = new JsonObject { ["buttons"] = trimmed };

    return new JsonObject
    {
      ["messaging_product"] = "whatsapp",
      ["recipient_type"] = "individual",
      ["to"] = to,
      ["type"] = "interactive",
      ["interactive"] = interactive
    };
  }

  private static JsonObject? BuildMediaBody(string to, JsonElement attachment, string? messageText)
  {
    if (!ChannelHelpers.TryGetTruthyString(attachment, "url", out var url)) return null;

    var type = PickMediaType(attachment);
    var caption = ChannelHelpers.GetString(attachment, "caption") ?? messageText;
    var inner = new JsonObject { ["link"] = url };
    if (caption != null && type is not ("audio" or "sticker")) inner["caption"] = caption;
    if (type == "document" && ChannelHelpers.TryGetTruthyString(attachment, "filename", out var filename))
      inner["filename"] = filename;

    return new JsonObject
    {
      ["messaging_product"] = "whatsapp",
      ["recipient_type"] = "individual",
      ["to"] = to,
      ["type"] = type,
      [type] = inner
    };
  }

  private static string PickMediaType(JsonElement attachment)
  {
    var ct = ChannelHelpers.GetString(attachment, "contentType") ?? "";
    if (ct.StartsWith("image/", StringComparison.Ordinal)) return ct == "image/webp" ? "sticker" : "image";
    if (ct.StartsWith("audio/", StringComparison.Ordinal)) return "audio";
    if (ct.StartsWith("video/", StringComparison.Ordinal)) return "video";

    if (ChannelHelpers.TryGetTruthyString(attachment, "filename", out var filename))
    {
      if (Regex.IsMatch(filename, @"\.(?:png|jpe?g|gif)\z", RegexOptions.IgnoreCase)) return "image";
      if (Regex.IsMatch(filename, @"\.webp\z", RegexOptions.IgnoreCase)) return "sticker";
      if (Regex.IsMatch(filename, @"\.(?:mp3|ogg|amr|aac|m4a)\z", RegexOptions.IgnoreCase)) return "audio";
      if (Regex.IsMatch(filename, @"\.(?:mp4|3gp|mov)\z", RegexOptions.IgnoreCase)) return "video";
    }

    return "document";
  }

  private async Task<JsonObject> CallCloudApi(JsonObject body)
  {
    var url = $"{apiBaseUrl}/{apiVersion}/{phoneNumberId}/messages";
    using var cts = new CancellationTokenSource(Math.Max(0, timeoutMs));
    using var req = new HttpRequestMessage(HttpMethod.Post, url)
    {
      Content = new ByteArrayContent(Encoding.UTF8.GetBytes(ChannelHelpers.ToJsonString(body)))
    };
    req.Content.Headers.ContentType = new("application/json");
    req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + accessToken);

    HttpResponseMessage response;
    try
    {
      response = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
    }
    catch (Exception ex)
    {
      throw new InvalidOperationException($"WhatsApp channel request failed ({ex.GetType().Name}).");
    }

    using (response)
    {
      if (!response.IsSuccessStatusCode)
      {
        throw new InvalidOperationException($"WhatsApp channel request returned HTTP {(int)response.StatusCode}.");
      }

      JsonNode? parsed;
      try
      {
        var raw = await response.Content.ReadAsStringAsync(cts.Token);
        parsed = JsonNode.Parse(raw);
      }
      catch (Exception)
      {
        throw new InvalidOperationException("WhatsApp channel returned invalid JSON.");
      }

      if (parsed is not JsonObject obj)
      {
        throw new InvalidOperationException("WhatsApp channel returned an invalid response.");
      }
      return obj;
    }
  }
}
