using Microsoft.Extensions.Configuration;
using Microsoft.AspNetCore.WebUtilities;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class MailgunInbound(Emails outbound, Secrets secrets, IConfiguration config, TimeProvider clock) : IReplyEmail
{
  private static Dictionary<string, string> Fields(object body)
  {
    Dictionary<string, string> result = new(StringComparer.Ordinal);
    if (body is byte[] bytes) body = Encoding.UTF8.GetString(bytes);
    if (body is string raw)
    {
      foreach (var item in new QueryStringEnumerable(raw)) result.TryAdd(item.DecodeName().ToString(), item.DecodeValue().ToString());
    }
    else
    {
      foreach (var entry in JsonSerializer.SerializeToElement(body).EnumerateObject())
        if (entry.Value.ValueKind != JsonValueKind.Null) result[entry.Name] = entry.Value.ValueKind == JsonValueKind.String ? entry.Value.GetString()! : entry.Value.GetRawText();
    }
    return result;
  }
  private static long? Integer(string? raw) => long.TryParse(Regex.Match(raw ?? "", @"^\s*[+-]?[0-9]+").Value, out var n) ? n : null;
  public Task<bool> VerifySignature(JsonElement headers, ReadOnlyMemory<byte> body)
  {
    var key = config["MAILGUN_WEBHOOK_SIGNING_KEY"] is { Length: > 0 } signing ? signing : config["MAILGUN_API_KEY"];
    if (string.IsNullOrEmpty(key)) throw secrets.ConfigNotConfiguredError("MAILGUN_API_KEY", "inbound email");
    var input = Fields(Encoding.UTF8.GetString(body.Span));
    var window = Integer(config["MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS"]);
    var timestamp = input.GetValueOrDefault("timestamp");
    if (Integer(timestamp) is not { } ts || Math.Abs((double)clock.GetUtcNow().ToUnixTimeSeconds() - ts) > (window > 0 ? window : 300) || input.GetValueOrDefault("token") is not { Length: > 0 } token || input.GetValueOrDefault("signature") is not { Length: 64 } signature || !signature.All(char.IsAsciiHexDigit)) return Task.FromResult(false);
    var expected = HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes(timestamp + token));
    return Task.FromResult(CryptographicOperations.FixedTimeEquals(expected, Convert.FromHexString(signature)));
  }
  private static string[] Addresses(string input)
  {
    List<string> result = [];
    int depth = 0, start = 0; bool quoted = false;
    for (int i = 0; i < input.Length; i++)
    {
      var c = input[i];
      if (c == '"' && (i == 0 || input[i - 1] != '\\')) quoted = !quoted;
      if (quoted) continue;
      if (c == '<') depth++;
      if (c == '>') depth = Math.Max(0, depth - 1);
      if (c == ',' && depth == 0) { if (input[start..i].Trim() is { Length: > 0 } address) result.Add(address); start = i + 1; }
    }
    if (input[start..].Trim() is { Length: > 0 } last) result.Add(last);
    return result.ToArray();
  }
  private static string? Unwrap(string? value) => string.IsNullOrWhiteSpace(value) ? null : Regex.Replace(value.Trim(), "^<|>$", "");
  private static JsonNode? Parse(string? raw)
  {
    try { return raw == null ? null : JsonNode.Parse(raw); } catch (JsonException) { return null; }
  }
  private static string? Text(JsonNode? n) => n?.GetValueKind() == JsonValueKind.String ? n.ToString() : null;
  public Task<JsonElement> ParseWebhookPayload(JsonElement headers, object body)
  {
    var f = Fields(body);
    string? First(params string[] keys) => keys.Select(f.GetValueOrDefault).FirstOrDefault(v => v != null);
    var messageHeaders = new JsonObject();
    if (Parse(First("message-headers")) is JsonArray pairs) foreach (var row in pairs)
    {
      if (row is not JsonArray { Count: >= 2 } pair || Text(pair[0]) is not { } field || Text(pair[1]) is not { } value) continue;
      var k = field.ToLowerInvariant();
      if (messageHeaders[k] is JsonArray list) list.Add(value);
      else if (messageHeaders[k] is { } previous) messageHeaders[k] = new JsonArray(previous.DeepClone(), value);
      else messageHeaders[k] = value;
    }
    var date = messageHeaders["date"] is JsonArray dates ? dates[0]?.ToString() : messageHeaders["date"]?.ToString();
    var subject = First("Subject", "subject") ?? "";
    var from = First("From", "from", "sender") ?? "";
    var messageId = Unwrap(First("Message-Id", "message-id"));
    var id = messageId ?? "mailgun-" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes($"{from}\0{date}\0{subject}")))[..32];
    var received = Integer(First("timestamp")) is { } seconds ? DateTimeOffset.FromUnixTimeSeconds(seconds) : clock.GetUtcNow();
    var email = new JsonObject { ["from"] = from, ["subject"] = subject, ["id"] = id, ["headers"] = messageHeaders, ["to"] = JsonSerializer.SerializeToNode(Addresses(First("To", "to", "recipient") ?? "")), ["receivedAt"] = received.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture) };
    if (Addresses(First("Cc", "cc") ?? "") is { Length: > 0 } cc) email["cc"] = JsonSerializer.SerializeToNode(cc);
    if (First("body-plain") is { } text) email["textBody"] = text;
    if (First("body-html") is { } html) email["htmlBody"] = html;
    if (!string.IsNullOrEmpty(messageId)) email["messageId"] = messageId;
    if (Unwrap(First("In-Reply-To", "in-reply-to")) is { Length: > 0 } parent) email["inReplyTo"] = parent;
    var references = Regex.Split(First("References", "references") ?? "", @"\s+").Where(r => r != "").Select(Unwrap).ToArray();
    if (references.Length > 0) email["references"] = JsonSerializer.SerializeToNode(references);
    var attachments = new JsonArray();
    var count = Integer(First("attachment-count")) ?? 0;
    // Iterate submitted fields so a forged count cannot allocate an unbounded array.
    foreach (var key in f.Keys.Where(k => Regex.IsMatch(k, @"^attachment-[1-9][0-9]*\z") && Integer(k[11..]) <= count).OrderBy(k => Integer(k[11..])))
    {
      if (Parse(f[key]) is not JsonObject source) continue;
      var item = new JsonObject { ["name"] = Text(source["name"]) ?? key, ["contentType"] = Text(source["content-type"]) ?? "application/octet-stream", ["contentBase64"] = Text(source["content"]) ?? "" };
      if (source["size"]?.GetValueKind() == JsonValueKind.Number) item["sizeBytes"] = source["size"]!.DeepClone();
      if (Text(source["content-id"]) is { } cid) item["contentId"] = cid;
      attachments.Add(item);
    }
    if (attachments.Count > 0) email["attachments"] = attachments;
    return Task.FromResult(JsonSerializer.SerializeToElement(email));
  }
  public bool SupportsReply() => true;
  public async Task<JsonElement> ReplyTo(JsonElement email, JsonElement reply)
  {
    var original = email.Deserialize<JsonObject>()!;
    var data = reply.Deserialize<JsonObject>()!;
    var from = Text(data["from"]) ?? (original["to"] as JsonArray)?.FirstOrDefault()?.ToString();
    if (string.IsNullOrEmpty(from)) throw new InvalidOperationException("Cannot dispatch inbound reply: no `from` address was supplied and the original email has no recipient to fall back to.");
    Dictionary<string, string> headers = [];
    if (Text(original["messageId"]) is { Length: > 0 } id)
    {
      headers["In-Reply-To"] = "<" + id + ">";
      headers["References"] = string.Join(" ", (original["references"]?.Deserialize<string[]>() ?? []).Append(id).Select(r => "<" + r + ">"));
    }
    if (data["headers"] is JsonObject custom) foreach (var (key, value) in custom) headers[key] = value!.ToString();
    var files = (data["attachments"] as JsonArray)?.OfType<JsonObject>().Select(a => new EmailAttachment(a["name"]!.ToString(), Convert.FromBase64String(a["contentBase64"]!.ToString()), Text(a["contentType"]), Cid: Text(a["contentId"]))).ToArray();
    var result = await outbound.SendMail(new(from, [original["from"]!.ToString()], Text(data["subject"]) ?? "Re: " + original["subject"], Text(data["textBody"]), Text(data["htmlBody"]), Attachments: files?.Length > 0 ? files : null, Headers: headers.Count > 0 ? headers : null));
    return JsonSerializer.SerializeToElement(new { id = result.MessageId ?? "" });
  }
}
