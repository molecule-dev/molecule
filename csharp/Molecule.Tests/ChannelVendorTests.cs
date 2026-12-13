using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class ChannelVendorTests
{
  private sealed record RecordedRequest(
    string Method,
    string RawTarget,
    string? Authorization,
    string? ContentType,
    string Body);

  private static JsonElement Elem(object value) =>
    JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

  private static JsonElement ParseElem(string json) => JsonDocument.Parse(json).RootElement.Clone();

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString());
    Assert.True(JsonNode.DeepEquals(expected, normalized), $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {normalized?.ToJsonString()}");
  }

  private static void AssertIsoTimestamp(string? value)
  {
    Assert.NotNull(value);
    Assert.Matches(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$", value!);
  }

  private static string HmacSha256Hex(string secret, string body) =>
    Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(body)));

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonElement>> action)
  {
    try
    {
      var value = await action();
      return new JsonObject { ["value"] = JsonNode.Parse(value.GetRawText()) };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static JsonObject CaptureSync(Func<JsonElement> action)
  {
    try
    {
      var value = action();
      return new JsonObject { ["value"] = JsonNode.Parse(value.GetRawText()) };
    }
    catch (Exception ex)
    {
      return new JsonObject { ["error"] = ex.Message };
    }
  }

  private static void CompareOutcome(JsonObject expected, JsonObject actual, string label, bool exactTimestamp)
  {
    if (expected.ContainsKey("error"))
    {
      Assert.Equal(expected["error"]!.GetValue<string>(), actual["error"]?.GetValue<string>());
      return;
    }

    var expVal = expected["value"]!.DeepClone().AsObject();
    var actVal = actual["value"]!.DeepClone().AsObject();

    if (!exactTimestamp)
    {
      foreach (var tsKey in new[] { "deliveredAt", "receivedAt" })
      {
        if (expVal.ContainsKey(tsKey) || actVal.ContainsKey(tsKey))
        {
          AssertIsoTimestamp(expVal[tsKey]?.GetValue<string>());
          AssertIsoTimestamp(actVal[tsKey]?.GetValue<string>());
          expVal.Remove(tsKey);
          actVal.Remove(tsKey);
        }
      }
    }

    AssertJsonEqual(expVal, actVal, label);
  }

  private static void AssertWireMatch(IReadOnlyList<RecordedRequest> expected, IReadOnlyList<RecordedRequest> actual, string vendor)
  {
    Assert.Equal(expected.Count, actual.Count);
    for (var i = 0; i < expected.Count; i++)
    {
      var e = expected[i];
      var a = actual[i];
      Assert.Equal(e.Method, a.Method);
      Assert.Equal(e.RawTarget, a.RawTarget);
      Assert.Equal(e.Authorization, a.Authorization);
      Assert.Equal(e.ContentType, a.ContentType);

      if (e.ContentType == "application/json")
      {
        AssertJsonEqual(JsonNode.Parse(e.Body), JsonNode.Parse(a.Body), $"{vendor} wire[{i}] body");
      }
      else
      {
        Assert.Equal(e.Body, a.Body);
      }
    }
  }

  private static void AssertSecretsMatch(string packageName, JsonArray expectedDefs)
  {
    var secrets = new Secrets(new Bonds([]), new InstalledBonds([packageName]));
    foreach (var node in expectedDefs)
    {
      var def = node!.AsObject();
      var actual = secrets.GetSecretDefinition(def["key"]!.GetValue<string>());
      Assert.NotNull(actual);
      Assert.Equal(def["description"]!.GetValue<string>(), actual!.Description);
      Assert.Equal(def["required"]!.GetValue<bool>(), actual.Required);
      Assert.Equal(def["helpUrl"]?.GetValue<string>(), actual.HelpUrl);
      Assert.Equal(def["example"]?.GetValue<string>(), actual.Example);
      Assert.Equal(def["default"]?.GetValue<string>(), actual.Default);
    }
  }

  [Fact]
  public async Task PublishedChannelVendors()
  {
    var recorded = new ConcurrentQueue<RecordedRequest>();
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync(http.RequestAborted);
      recorded.Enqueue(new RecordedRequest(
        http.Request.Method,
        rawTarget,
        http.Request.Headers.Authorization.FirstOrDefault(),
        http.Request.ContentType,
        body));

      if (rawTarget.StartsWith("/discord/", StringComparison.Ordinal))
      {
        if (rawTarget.Contains("/err-403/", StringComparison.Ordinal))
        {
          http.Response.StatusCode = 403;
          await http.Response.WriteAsync("{\"message\":\"Missing Access\"}", http.RequestAborted);
          return;
        }
        if (rawTarget.Contains("/err-302/", StringComparison.Ordinal))
        {
          http.Response.StatusCode = 302;
          http.Response.Headers.Location = "https://example.invalid/";
          return;
        }
        if (rawTarget.Contains("/err-badjson/", StringComparison.Ordinal))
        {
          await http.Response.WriteAsync("not-json", http.RequestAborted);
          return;
        }
        if (rawTarget.Contains("/err-array/", StringComparison.Ordinal))
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("[]", http.RequestAborted);
          return;
        }
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("{\"id\":\"disc-msg-1\",\"timestamp\":\"2026-05-01T12:34:56.000000+00:00\"}", http.RequestAborted);
        return;
      }

      if (rawTarget.StartsWith("/messenger/", StringComparison.Ordinal))
      {
        var parsed = JsonNode.Parse(body)?.AsObject();
        var toId = parsed?["recipient"]?["id"]?.GetValue<string>() ?? "";
        if (toId == "err-400")
        {
          http.Response.StatusCode = 400;
          await http.Response.WriteAsync("{\"error\":{\"message\":\"bad\"}}", http.RequestAborted);
          return;
        }
        if (toId == "err-envelope")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"error\":{\"message\":\"OAuthException\"}}", http.RequestAborted);
          return;
        }
        if (toId == "err-badjson")
        {
          await http.Response.WriteAsync("not-json", http.RequestAborted);
          return;
        }
        if (toId == "err-array")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("[1,2]", http.RequestAborted);
          return;
        }
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("{\"recipient_id\":\"" + toId + "\",\"message_id\":\"mid.123\"}", http.RequestAborted);
        return;
      }

      if (rawTarget.StartsWith("/slack/", StringComparison.Ordinal))
      {
        var channelMatch = Regex.Match(body, @"(?:^|&)channel=([^&]+)");
        var channel = channelMatch.Success ? Uri.UnescapeDataString(channelMatch.Groups[1].Value) : "";
        if (channel == "C-notok")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"ok\":false,\"error\":\"channel_not_found\"}", http.RequestAborted);
          return;
        }
        if (channel == "C-nots")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"ok\":true}", http.RequestAborted);
          return;
        }
        if (channel == "C-429")
        {
          http.Response.StatusCode = 429;
          http.Response.Headers["Retry-After"] = "1";
          await http.Response.WriteAsync("{\"ok\":false}", http.RequestAborted);
          return;
        }
        if (channel == "C-500")
        {
          http.Response.StatusCode = 500;
          await http.Response.WriteAsync("{\"error\":\"internal\"}", http.RequestAborted);
          return;
        }
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("{\"ok\":true,\"ts\":\"1700000005.123456\"}", http.RequestAborted);
        return;
      }

      if (rawTarget.StartsWith("/telegram/", StringComparison.Ordinal))
      {
        var parsed = JsonNode.Parse(body)?.AsObject();
        var chatId = parsed?["chat_id"]?.GetValue<string>() ?? "";
        if (chatId == "err-401")
        {
          http.Response.StatusCode = 401;
          await http.Response.WriteAsync("{\"ok\":false}", http.RequestAborted);
          return;
        }
        if (chatId == "err-notok")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"ok\":false,\"description\":\"bad request\"}", http.RequestAborted);
          return;
        }
        if (chatId == "err-badjson")
        {
          await http.Response.WriteAsync("not-json", http.RequestAborted);
          return;
        }
        if (chatId == "err-array")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("[]", http.RequestAborted);
          return;
        }
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("{\"ok\":true,\"result\":{\"message_id\":42,\"date\":1750000500}}", http.RequestAborted);
        return;
      }

      if (rawTarget.StartsWith("/whatsapp/", StringComparison.Ordinal))
      {
        var parsed = JsonNode.Parse(body)?.AsObject();
        var toId = parsed?["to"]?.GetValue<string>() ?? "";
        if (toId == "err-400")
        {
          http.Response.StatusCode = 400;
          await http.Response.WriteAsync("{\"error\":{\"message\":\"bad\"}}", http.RequestAborted);
          return;
        }
        if (toId == "err-noid")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("{\"messaging_product\":\"whatsapp\",\"messages\":[]}", http.RequestAborted);
          return;
        }
        if (toId == "err-badjson")
        {
          await http.Response.WriteAsync("not-json", http.RequestAborted);
          return;
        }
        if (toId == "err-array")
        {
          http.Response.ContentType = "application/json";
          await http.Response.WriteAsync("[1]", http.RequestAborted);
          return;
        }
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("{\"messaging_product\":\"whatsapp\",\"messages\":[{\"id\":\"wamid.abc123\"}]}", http.RequestAborted);
        return;
      }

      http.Response.StatusCode = 404;
    });

    await server.StartAsync();
    var baseUrl = server.Urls.Single().TrimEnd('/');
    var nowSeconds = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    var expected = JsonNode.Parse(await Published.Run(
      "channel-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl, nowSeconds })))!.AsObject();

    var nodeWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) nodeWire.Add(req);

    using var handler = new HttpClientHandler { AllowAutoRedirect = false };
    using var client = new HttpClient(handler);

    // 1. Discord
    var expDiscord = expected["discord"]!.AsObject();
    var discordPubHex = expDiscord["publicKeyHex"]!.GetValue<string>();
    var discordSigHex = expDiscord["sigHex"]!.GetValue<string>();
    var discordTs = expDiscord["sigTimestamp"]!.GetValue<string>();
    var discordBody = expDiscord["sigBody"]!.GetValue<string>();

    var discord = new DiscordChannelProvider(
      client,
      new DiscordChannelOptions(BotToken: "discord-bot-secret", PublicKey: discordPubHex, ApiBaseUrl: $"{baseUrl}/discord"),
      env: _ => null);
    var discordNoToken = new DiscordChannelProvider(
      client,
      new DiscordChannelOptions(BotToken: "", PublicKey: "", ApiBaseUrl: $"{baseUrl}/discord"),
      env: _ => null);
    var discordBadKey = new DiscordChannelProvider(
      client,
      new DiscordChannelOptions(BotToken: "x", PublicKey: string.Concat(Enumerable.Repeat("ff", 32)), ApiBaseUrl: $"{baseUrl}/discord"),
      env: _ => null);

    Assert.Equal(expDiscord["name"]!.GetValue<string>(), discord.Name);
    AssertJsonEqual(expDiscord["features"], JsonNode.Parse(discord.ListSupportedFeatures().GetRawText()), "discord features");

    JsonObject[] actualDiscordSends =
    [
      await CaptureAsync(() => discord.SendMessage("", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => discordNoToken.SendMessage("chan-1", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => discord.SendMessage("chan-1", Elem(new { kind = "text", text = "Hello Discord", thread_id = "thr-9" }))),
      await CaptureAsync(() => discord.SendMessage("chan/2", Elem(new
      {
        kind = "rich",
        text = "Pick one",
        buttons = new[]
        {
          new { label = "Approve", value = "approve_1" },
          new { label = "Reject", value = "reject_1" }
        },
        attachments = new object[]
        {
          new { url = "https://cdn.example.test/a.png", contentType = "image/png", caption = "Preview" },
          new { url = "https://cdn.example.test/doc.pdf", contentType = "application/pdf" },
          new { filename = "no-url.txt" }
        }
      }))),
      await CaptureAsync(() => discord.SendMessage("err-403", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => discord.SendMessage("err-302", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => discord.SendMessage("err-badjson", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => discord.SendMessage("err-array", Elem(new { kind = "text", text = "x" })))
    ];
    var expDiscordSends = expDiscord["sends"]!.AsArray();
    Assert.Equal(expDiscordSends.Count, actualDiscordSends.Length);
    for (var i = 0; i < expDiscordSends.Count; i++)
      CompareOutcome(expDiscordSends[i]!.AsObject(), actualDiscordSends[i], $"discord send[{i}]", exactTimestamp: true);

    bool[] actualDiscordVerify =
    [
      discord.VerifyWebhookSignature(new Dictionary<string, string> { ["x-signature-ed25519"] = discordSigHex, ["x-signature-timestamp"] = discordTs }, discordBody),
      discord.VerifyWebhookSignature(new Dictionary<string, string> { ["X-Signature-Ed25519"] = $"  {discordSigHex.ToUpperInvariant()}  ", ["X-Signature-Timestamp"] = discordTs }, discordBody),
      discord.VerifyWebhookSignature(new Dictionary<string, string> { ["x-signature-ed25519"] = discordSigHex, ["x-signature-timestamp"] = discordTs }, "{\"type\":2,\"data\":{\"name\":\"pong\"}}"),
      discord.VerifyWebhookSignature(new Dictionary<string, string> { ["x-signature-ed25519"] = discordSigHex, ["x-signature-timestamp"] = "1750000124" }, discordBody),
      discord.VerifyWebhookSignature(new Dictionary<string, string> { ["x-signature-ed25519"] = "abcd", ["x-signature-timestamp"] = discordTs }, discordBody),
      discord.VerifyWebhookSignature(new Dictionary<string, string>(), discordBody),
      discordNoToken.VerifyWebhookSignature(new Dictionary<string, string> { ["x-signature-ed25519"] = discordSigHex, ["x-signature-timestamp"] = discordTs }, discordBody),
      discordBadKey.VerifyWebhookSignature(new Dictionary<string, string> { ["x-signature-ed25519"] = discordSigHex, ["x-signature-timestamp"] = discordTs }, discordBody)
    ];
    var expDiscordVerify = expDiscord["verify"]!.AsArray();
    Assert.Equal(expDiscordVerify.Count, actualDiscordVerify.Length);
    for (var i = 0; i < expDiscordVerify.Count; i++)
      Assert.Equal(expDiscordVerify[i]!["ok"]!.GetValue<bool>(), actualDiscordVerify[i]);

    JsonObject[] actualDiscordInbound =
    [
      CaptureSync(() => discord.ParseInbound(Elem(new { type = 2, channel = new { id = "c-10" }, member = new { user = new { id = "u-10" } }, data = new { name = "deploy" } }))),
      CaptureSync(() => discord.ParseInbound(Elem(new { type = 3, channel_id = "c-20", user = new { id = "u-20" }, data = new { custom_id = "approve_1" } }))),
      CaptureSync(() => discord.ParseInbound(Elem(new
      {
        type = 99,
        channel_id = "c-30",
        author = new { id = "u-30" },
        content = "Relay text",
        message = new { attachments = new[] { new { filename = "img.png", content_type = "image/png", url = "https://cdn.example.test/img.png" } } }
      }))),
      CaptureSync(() => discord.ParseInbound(ParseElem("\"not-an-object\"")))
    ];
    var expDiscordInbound = expDiscord["inbound"]!.AsArray();
    Assert.Equal(expDiscordInbound.Count, actualDiscordInbound.Length);
    for (var i = 0; i < expDiscordInbound.Count; i++)
      CompareOutcome(expDiscordInbound[i]!.AsObject(), actualDiscordInbound[i], $"discord inbound[{i}]", exactTimestamp: false);

    AssertSecretsMatch("@molecule/api-channel-discord", expDiscord["secrets"]!.AsArray());

    // 2. Messenger
    var expMessenger = expected["messenger"]!.AsObject();
    const string messengerSecret = "meta-app-secret";
    const string messengerRawBody = "{\"object\":\"page\",\"entry\":[]}";
    var messengerSig = "sha256=" + HmacSha256Hex(messengerSecret, messengerRawBody);

    var messenger = new MessengerChannelProvider(
      client,
      new MessengerChannelOptions(
        PageAccessToken: "EAA-messenger-secret-token",
        AppSecret: messengerSecret,
        ApiBaseUrl: $"{baseUrl}/messenger/",
        ApiVersion: "v22.0",
        DefaultMessagingType: "UPDATE"),
      env: _ => null);
    var messengerNoConfig = new MessengerChannelProvider(
      client,
      new MessengerChannelOptions(PageAccessToken: "", AppSecret: "", ApiBaseUrl: $"{baseUrl}/messenger"),
      env: _ => null);

    Assert.Equal(expMessenger["name"]!.GetValue<string>(), messenger.Name);
    AssertJsonEqual(expMessenger["features"], JsonNode.Parse(messenger.ListSupportedFeatures().GetRawText()), "messenger features");

    JsonObject[] actualMessengerSends =
    [
      await CaptureAsync(() => messenger.SendMessage("", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => messengerNoConfig.SendMessage("psid-1", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => messenger.SendMessage("psid-text", Elem(new { kind = "text", text = "Hello Messenger" }))),
      await CaptureAsync(() => messenger.SendMessage("psid-buttons", Elem(new
      {
        kind = "rich",
        text = "Choose",
        buttons = new[] { new { label = "Yes", value = "yes" }, new { label = "No", value = "no" } }
      }))),
      await CaptureAsync(() => messenger.SendMessage("psid-quick", Elem(new
      {
        kind = "rich",
        text = "Four choices",
        buttons = new[]
        {
          new { label = "A", value = "a" },
          new { label = "B", value = "b" },
          new { label = "C", value = "c" },
          new { label = "D", value = "d" }
        }
      }))),
      await CaptureAsync(() => messenger.SendMessage("psid-media-img", Elem(new
      {
        kind = "media",
        attachments = new[] { new { url = "https://cdn.example.test/p.jpg", contentType = "image/jpeg" } }
      }))),
      await CaptureAsync(() => messenger.SendMessage("psid-media-vid", Elem(new
      {
        kind = "media",
        attachments = new[] { new { url = "https://cdn.example.test/v.mp4", filename = "clip.mp4" } }
      }))),
      await CaptureAsync(() => messenger.SendMessage("psid-media-file", Elem(new
      {
        kind = "media",
        attachments = new[] { new { filename = "raw.bin" } }
      }))),
      await CaptureAsync(() => messenger.SendMessage("err-400", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => messenger.SendMessage("err-envelope", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => messenger.SendMessage("err-badjson", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => messenger.SendMessage("err-array", Elem(new { kind = "text", text = "x" })))
    ];
    var expMessengerSends = expMessenger["sends"]!.AsArray();
    Assert.Equal(expMessengerSends.Count, actualMessengerSends.Length);
    for (var i = 0; i < expMessengerSends.Count; i++)
      CompareOutcome(expMessengerSends[i]!.AsObject(), actualMessengerSends[i], $"messenger send[{i}]", exactTimestamp: false);

    bool[] actualMessengerVerify =
    [
      messenger.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = messengerSig }, messengerRawBody),
      messenger.VerifyWebhookSignature(new Dictionary<string, string> { ["X-Hub-Signature-256"] = $"  sha256={HmacSha256Hex(messengerSecret, messengerRawBody).ToUpperInvariant()}  " }, messengerRawBody),
      messenger.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = "sha1=deadbeef" }, messengerRawBody),
      messenger.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = messengerSig }, "{\"tampered\":true}"),
      messengerNoConfig.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = messengerSig }, messengerRawBody)
    ];
    Assert.Equal(expMessenger["verify"]!.AsArray().Select(n => n!.GetValue<bool>()).ToArray(), actualMessengerVerify);

    JsonObject[] actualMessengerInbound =
    [
      CaptureSync(() => messenger.ParseInbound(Elem(new
      {
        @object = "page",
        entry = new[]
        {
          new
          {
            messaging = new[]
            {
              new
              {
                sender = new { id = "psid-99" },
                timestamp = 1750000000123L,
                message = new
                {
                  mid = "m-1",
                  text = "Hi there",
                  attachments = new object[]
                  {
                    new { type = "image", payload = new { url = "https://cdn.example.test/1.png" } },
                    new { type = "file", payload = new { url = "https://cdn.example.test/2.pdf" } },
                    new { type = "location", payload = new { } }
                  }
                }
              }
            }
          }
        }
      }))),
      CaptureSync(() => messenger.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new
          {
            messaging = new[]
            {
              new { sender = new { id = "psid-99" }, timestamp = 1750000000123L, message = new { text = "Btn Label", quick_reply = new { payload = "QR_VAL" } } }
            }
          }
        }
      }))),
      CaptureSync(() => messenger.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new
          {
            messaging = new[]
            {
              new { sender = new { id = "psid-88" }, timestamp = 1750000000123L, postback = new { payload = "PB_VAL", title = "Tap" } }
            }
          }
        }
      }))),
      CaptureSync(() => messenger.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new
          {
            messaging = new[]
            {
              new { sender = new { id = "psid-88" }, timestamp = 1750000000123L, postback = new { title = "Title Only" } }
            }
          }
        }
      }))),
      CaptureSync(() => messenger.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new
          {
            messaging = new[]
            {
              new { sender = new { id = "psid-77" }, timestamp = 1750000000123L, delivery = new { mids = new[] { "m-1" }, watermark = 1750000000123L } }
            }
          }
        }
      }))),
      CaptureSync(() => messenger.ParseInbound(ParseElem("null"))),
      CaptureSync(() => messenger.ParseInbound(Elem(new { entry = Array.Empty<object>() }))),
      CaptureSync(() => messenger.ParseInbound(Elem(new { entry = new[] { new { messaging = new[] { new { sender = new { id = "x" } } } } } })))
    ];
    var expMessengerInbound = expMessenger["inbound"]!.AsArray();
    Assert.Equal(expMessengerInbound.Count, actualMessengerInbound.Length);
    for (var i = 0; i < expMessengerInbound.Count; i++)
      CompareOutcome(expMessengerInbound[i]!.AsObject(), actualMessengerInbound[i], $"messenger inbound[{i}]", exactTimestamp: true);

    AssertSecretsMatch("@molecule/api-channel-messenger", expMessenger["secrets"]!.AsArray());

    // 3. Slack
    var expSlack = expected["slack"]!.AsObject();
    const string slackSecret = "slack-signing-secret";
    const string slackBody = "{\"type\":\"event_callback\"}";
    var slackTsValid = nowSeconds.ToString();
    var slackSigValid = "v0=" + HmacSha256Hex(slackSecret, $"v0:{slackTsValid}:{slackBody}");
    var slackTsOld = (nowSeconds - 400).ToString();
    var slackSigOld = "v0=" + HmacSha256Hex(slackSecret, $"v0:{slackTsOld}:{slackBody}");

    var slack = new SlackChannelProvider(
      client,
      new SlackChannelOptions(BotToken: "xoxb" + "-test-slack-token", SigningSecret: slackSecret, ApiBaseUrl: $"{baseUrl}/slack"),
      env: _ => null);
    var slackNoConfig = new SlackChannelProvider(
      client,
      new SlackChannelOptions(BotToken: "", SigningSecret: "", ApiBaseUrl: $"{baseUrl}/slack"),
      env: _ => null);

    Assert.Equal(expSlack["name"]!.GetValue<string>(), slack.Name);
    AssertJsonEqual(expSlack["features"], JsonNode.Parse(slack.ListSupportedFeatures().GetRawText()), "slack features");

    JsonObject[] actualSlackSends =
    [
      await CaptureAsync(() => slackNoConfig.SendMessage("C1", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => slack.SendMessage("C-ok", Elem(new { kind = "text", text = "Hello Slack & café", thread_id = "1700000000.000100" }))),
      await CaptureAsync(() => slack.SendMessage("C-rich", Elem(new
      {
        kind = "rich",
        text = "Review PR",
        buttons = new[] { new { label = "Approve", value = "yes" }, new { label = "Changes", value = "no" } },
        attachments = new object[]
        {
          new { filename = "shot.png", caption = "Build screenshot", url = "https://cdn.example.test/shot.png", contentType = "image/png" },
          new { filename = "report.pdf", url = "https://cdn.example.test/report.pdf", contentType = "application/pdf" }
        }
      }))),
      await CaptureAsync(() => slack.SendMessage("C-notok", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => slack.SendMessage("C-nots", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => slack.SendMessage("C-429", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => slack.SendMessage("C-500", Elem(new { kind = "text", text = "x" })))
    ];
    var expSlackSends = expSlack["sends"]!.AsArray();
    Assert.Equal(expSlackSends.Count, actualSlackSends.Length);
    for (var i = 0; i < expSlackSends.Count; i++)
      CompareOutcome(expSlackSends[i]!.AsObject(), actualSlackSends[i], $"slack send[{i}]", exactTimestamp: true);

    bool[] actualSlackVerify =
    [
      slack.VerifyWebhookSignature(new Dictionary<string, string> { ["x-slack-signature"] = slackSigValid, ["x-slack-request-timestamp"] = slackTsValid }, slackBody),
      slack.VerifyWebhookSignature(new Dictionary<string, string> { ["X-Slack-Signature"] = slackSigValid, ["X-Slack-Request-Timestamp"] = slackTsValid }, slackBody),
      slack.VerifyWebhookSignature(new Dictionary<string, string> { ["x-slack-signature"] = slackSigOld, ["x-slack-request-timestamp"] = slackTsOld }, slackBody),
      slack.VerifyWebhookSignature(new Dictionary<string, string> { ["x-slack-signature"] = slackSigValid, ["x-slack-request-timestamp"] = "not-a-number" }, slackBody),
      slack.VerifyWebhookSignature(new Dictionary<string, string> { ["x-slack-signature"] = "v0=bad", ["x-slack-request-timestamp"] = slackTsValid }, slackBody),
      slackNoConfig.VerifyWebhookSignature(new Dictionary<string, string> { ["x-slack-signature"] = slackSigValid, ["x-slack-request-timestamp"] = slackTsValid }, slackBody)
    ];
    Assert.Equal(expSlack["verify"]!.AsArray().Select(n => n!.GetValue<bool>()).ToArray(), actualSlackVerify);

    JsonObject[] actualSlackInbound =
    [
      CaptureSync(() => slack.ParseInbound(ParseElem("\"command=%2Fdeploy&user_id=U123&text=prod+now\""))),
      CaptureSync(() => slack.ParseInbound(Elem(new { command = "/status", user_id = "U456", text = "all" }))),
      CaptureSync(() => slack.ParseInbound(Elem(new
      {
        type = "event_callback",
        @event = new { type = "message", user = "U789", channel = "C111", text = "Hello team", thread_ts = "1700000001.000200", ts = "1700000002.500000" }
      }))),
      CaptureSync(() => slack.ParseInbound(ParseElem("123"))),
      CaptureSync(() => slack.ParseInbound(Elem(new { type = "url_verification" })))
    ];
    var expSlackInbound = expSlack["inbound"]!.AsArray();
    Assert.Equal(expSlackInbound.Count, actualSlackInbound.Length);
    for (var i = 0; i < expSlackInbound.Count; i++)
      CompareOutcome(expSlackInbound[i]!.AsObject(), actualSlackInbound[i], $"slack inbound[{i}]", exactTimestamp: i == 2);

    AssertSecretsMatch("@molecule/api-channel-slack", expSlack["secrets"]!.AsArray());

    // 4. Telegram
    var expTelegram = expected["telegram"]!.AsObject();
    const string tgToken = "123456:ABC-secret-token";
    const string tgHookSecret = "tg-hook-secret";
    var telegram = new TelegramChannelProvider(
      client,
      new TelegramChannelOptions(BotToken: tgToken, WebhookSecret: tgHookSecret, DefaultParseMode: "MarkdownV2", ApiBaseUrl: $"{baseUrl}/telegram/"),
      env: _ => null);
    var telegramNoConfig = new TelegramChannelProvider(
      client,
      new TelegramChannelOptions(BotToken: "", WebhookSecret: "", ApiBaseUrl: $"{baseUrl}/telegram"),
      env: _ => null);

    Assert.Equal(expTelegram["name"]!.GetValue<string>(), telegram.Name);
    AssertJsonEqual(expTelegram["features"], JsonNode.Parse(telegram.ListSupportedFeatures().GetRawText()), "telegram features");

    JsonObject[] actualTelegramSends =
    [
      await CaptureAsync(() => telegramNoConfig.SendMessage("999", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => telegram.SendMessage("1001", Elem(new { kind = "text", text = "Hello Telegram", thread_id = "77" }))),
      await CaptureAsync(() => telegram.SendMessage("1002", Elem(new
      {
        kind = "rich",
        text = "Pick",
        thread_id = "topic-a",
        buttons = new[] { new { label = "Go", value = "go_1" }, new { label = "Stop", value = "stop_1" } }
      }))),
      await CaptureAsync(() => telegram.SendMessage("1003", Elem(new
      {
        kind = "media",
        text = "Photo caption",
        attachments = new[] { new { url = "https://cdn.example.test/pic.png", contentType = "image/png" } }
      }))),
      await CaptureAsync(() => telegram.SendMessage("1004", Elem(new
      {
        kind = "media",
        attachments = new[] { new { url = "https://cdn.example.test/anim.webp", filename = "anim.webp", caption = "Att cap" } }
      }))),
      await CaptureAsync(() => telegram.SendMessage("1005", Elem(new
      {
        kind = "media",
        attachments = new[] { new { url = "https://cdn.example.test/spec.pdf", filename = "spec.pdf", caption = "Spec" } }
      }))),
      await CaptureAsync(() => telegram.SendMessage("err-401", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => telegram.SendMessage("err-notok", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => telegram.SendMessage("err-badjson", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => telegram.SendMessage("err-array", Elem(new { kind = "text", text = "x" })))
    ];
    var expTelegramSends = expTelegram["sends"]!.AsArray();
    Assert.Equal(expTelegramSends.Count, actualTelegramSends.Length);
    for (var i = 0; i < expTelegramSends.Count; i++)
      CompareOutcome(expTelegramSends[i]!.AsObject(), actualTelegramSends[i], $"telegram send[{i}]", exactTimestamp: true);

    bool[] actualTelegramVerify =
    [
      telegram.VerifyWebhookSignature(new Dictionary<string, string> { ["x-telegram-bot-api-secret-token"] = tgHookSecret }, "{}"),
      telegram.VerifyWebhookSignature(new Dictionary<string, string> { ["X-Telegram-Bot-Api-Secret-Token"] = tgHookSecret }, "{}"),
      telegram.VerifyWebhookSignature(new Dictionary<string, string> { ["x-telegram-bot-api-secret-token"] = "wrong" }, "{}"),
      telegram.VerifyWebhookSignature(new Dictionary<string, string>(), "{}"),
      telegramNoConfig.VerifyWebhookSignature(new Dictionary<string, string> { ["x-telegram-bot-api-secret-token"] = tgHookSecret }, "{}")
    ];
    Assert.Equal(expTelegram["verify"]!.AsArray().Select(n => n!.GetValue<bool>()).ToArray(), actualTelegramVerify);

    JsonObject[] actualTelegramInbound =
    [
      CaptureSync(() => telegram.ParseInbound(Elem(new
      {
        update_id = 1,
        message = new
        {
          message_id = 10,
          date = 1750000100,
          from = new { id = 42 },
          chat = new { id = 100 },
          caption = "My files",
          message_thread_id = 77,
          photo = new[]
          {
            new { file_id = "small", file_unique_id = "u_small" },
            new { file_id = "big", file_unique_id = "u_big" }
          },
          document = new { file_id = "doc1", file_name = "a.pdf", mime_type = "application/pdf" }
        }
      }))),
      CaptureSync(() => telegram.ParseInbound(Elem(new
      {
        update_id = 2,
        channel_post = new { message_id = 11, date = 1750000200, chat = new { id = -100123 }, text = "Channel broadcast" }
      }))),
      CaptureSync(() => telegram.ParseInbound(Elem(new
      {
        update_id = 3,
        callback_query = new { id = "cb-1", from = new { id = 55 }, data = "go_1", message = new { message_id = 10, chat = new { id = 100 }, message_thread_id = 88 } }
      }))),
      CaptureSync(() => telegram.ParseInbound(Elem(new
      {
        update_id = 4,
        inline_query = new { id = "iq-1", from = new { id = 66 }, query = "search term" }
      }))),
      CaptureSync(() => telegram.ParseInbound(Elem(new { update_id = 5, message = new { message_id = 12 } }))),
      CaptureSync(() => telegram.ParseInbound(ParseElem("\"bad\""))),
      CaptureSync(() => telegram.ParseInbound(Elem(new { update_id = 6 })))
    ];
    var expTelegramInbound = expTelegram["inbound"]!.AsArray();
    Assert.Equal(expTelegramInbound.Count, actualTelegramInbound.Length);
    for (var i = 0; i < expTelegramInbound.Count; i++)
      CompareOutcome(expTelegramInbound[i]!.AsObject(), actualTelegramInbound[i], $"telegram inbound[{i}]", exactTimestamp: i < 2);

    AssertSecretsMatch("@molecule/api-channel-telegram", expTelegram["secrets"]!.AsArray());

    // 5. WhatsApp
    var expWhatsApp = expected["whatsapp"]!.AsObject();
    const string waSecret = "wa-meta-app-secret";
    const string waRawBody = "{\"object\":\"whatsapp_business_account\"}";
    var waSig = "sha256=" + HmacSha256Hex(waSecret, waRawBody);

    var wa = new WhatsAppChannelProvider(
      client,
      new WhatsAppChannelOptions(
        AccessToken: "EAA-wa-secret-token",
        PhoneNumberId: "1234567890",
        AppSecret: waSecret,
        ApiBaseUrl: $"{baseUrl}/whatsapp/",
        ApiVersion: "v22.0"),
      env: _ => null);
    var waNoToken = new WhatsAppChannelProvider(
      client,
      new WhatsAppChannelOptions(AccessToken: "", PhoneNumberId: "1234567890", AppSecret: "", ApiBaseUrl: $"{baseUrl}/whatsapp"),
      env: _ => null);
    var waNoPhone = new WhatsAppChannelProvider(
      client,
      new WhatsAppChannelOptions(AccessToken: "EAA-tok", PhoneNumberId: "", ApiBaseUrl: $"{baseUrl}/whatsapp"),
      env: _ => null);

    Assert.Equal(expWhatsApp["name"]!.GetValue<string>(), wa.Name);
    AssertJsonEqual(expWhatsApp["features"], JsonNode.Parse(wa.ListSupportedFeatures().GetRawText()), "whatsapp features");

    JsonObject[] actualWaSends =
    [
      await CaptureAsync(() => waNoToken.SendMessage("+15550001", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => waNoPhone.SendMessage("+15550001", Elem(new { kind = "text", text = "hi" }))),
      await CaptureAsync(() => wa.SendMessage("+15550001", Elem(new { kind = "text", text = "Hello WA" }))),
      await CaptureAsync(() => wa.SendMessage("+15550002", Elem(new
      {
        kind = "rich",
        text = "Pick up to 3",
        buttons = new[]
        {
          new { label = "One", value = "b1" },
          new { label = "Two", value = "b2" },
          new { label = "Three", value = "b3" },
          new { label = "FourDropped", value = "b4" }
        }
      }))),
      await CaptureAsync(() => wa.SendMessage("+15550003", Elem(new
      {
        kind = "rich",
        payload = new
        {
          template = new { name = "order_confirmed", language = "en_US", bodyParameters = new[] { "Alice", "#42" } }
        }
      }))),
      await CaptureAsync(() => wa.SendMessage("+15550004", Elem(new
      {
        kind = "media",
        text = "Fallback caption",
        attachments = new[] { new { url = "https://cdn.example.test/p.jpg", contentType = "image/jpeg" } }
      }))),
      await CaptureAsync(() => wa.SendMessage("+15550005", Elem(new
      {
        kind = "media",
        text = "Ignored on sticker",
        attachments = new[] { new { url = "https://cdn.example.test/s.webp", contentType = "image/webp" } }
      }))),
      await CaptureAsync(() => wa.SendMessage("+15550006", Elem(new
      {
        kind = "media",
        attachments = new[] { new { url = "https://cdn.example.test/invoice.pdf", filename = "invoice.pdf", caption = "Your invoice" } }
      }))),
      await CaptureAsync(() => wa.SendMessage("+15550007", Elem(new
      {
        kind = "media",
        text = "No URL fallback",
        attachments = new[] { new { filename = "local.bin" } }
      }))),
      await CaptureAsync(() => wa.SendMessage("err-400", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => wa.SendMessage("err-noid", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => wa.SendMessage("err-badjson", Elem(new { kind = "text", text = "x" }))),
      await CaptureAsync(() => wa.SendMessage("err-array", Elem(new { kind = "text", text = "x" })))
    ];
    var expWaSends = expWhatsApp["sends"]!.AsArray();
    Assert.Equal(expWaSends.Count, actualWaSends.Length);
    for (var i = 0; i < expWaSends.Count; i++)
      CompareOutcome(expWaSends[i]!.AsObject(), actualWaSends[i], $"whatsapp send[{i}]", exactTimestamp: false);

    bool[] actualWaVerify =
    [
      wa.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = waSig }, waRawBody),
      wa.VerifyWebhookSignature(new Dictionary<string, string> { ["X-Hub-Signature-256"] = $"  sha256={HmacSha256Hex(waSecret, waRawBody).ToUpperInvariant()}  " }, waRawBody),
      wa.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = "md5=1234" }, waRawBody),
      wa.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = waSig }, "{\"tampered\":true}"),
      waNoToken.VerifyWebhookSignature(new Dictionary<string, string> { ["x-hub-signature-256"] = waSig }, waRawBody)
    ];
    Assert.Equal(expWhatsApp["verify"]!.AsArray().Select(n => n!.GetValue<bool>()).ToArray(), actualWaVerify);

    JsonObject[] actualWaInbound =
    [
      CaptureSync(() => wa.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new { changes = new[] { new { value = new { messages = new[] { new { id = "w1", from = "1555111", timestamp = "1750000300", type = "text", text = new { body = "Hi" } } } } } } }
        }
      }))),
      CaptureSync(() => wa.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new { changes = new[] { new { value = new { messages = new[] { new { id = "w2", from = "1555111", timestamp = "1750000301", type = "button", button = new { payload = "CONFIRM", text = "Confirm" } } } } } } }
        }
      }))),
      CaptureSync(() => wa.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new { changes = new[] { new { value = new { messages = new[] { new { id = "w3", from = "1555111", timestamp = "1750000302", type = "interactive", interactive = new { type = "list_reply", list_reply = new { id = "opt_2", title = "Two" } } } } } } } }
        }
      }))),
      CaptureSync(() => wa.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new { changes = new[] { new { value = new { messages = new[] { new { id = "w4", from = "1555111", timestamp = "1750000303", type = "location", location = new { latitude = 37.7749, longitude = -122.4194, name = "SF", address = "Market St" } } } } } } }
        }
      }))),
      CaptureSync(() => wa.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new { changes = new[] { new { value = new { messages = new[] { new { id = "w5", from = "1555111", timestamp = "1750000304", type = "document", document = new { filename = "f.pdf", mime_type = "application/pdf", caption = "Doc cap" } } } } } } }
        }
      }))),
      CaptureSync(() => wa.ParseInbound(Elem(new
      {
        entry = new[]
        {
          new { changes = new[] { new { value = new { metadata = new { display_phone_number = "15559999" } } } } }
        }
      }))),
      CaptureSync(() => wa.ParseInbound(ParseElem("null"))),
      CaptureSync(() => wa.ParseInbound(Elem(new { entry = Array.Empty<object>() })))
    ];
    var expWaInbound = expWhatsApp["inbound"]!.AsArray();
    Assert.Equal(expWaInbound.Count, actualWaInbound.Length);
    for (var i = 0; i < expWaInbound.Count; i++)
      CompareOutcome(expWaInbound[i]!.AsObject(), actualWaInbound[i], $"whatsapp inbound[{i}]", exactTimestamp: i < 5);

    AssertSecretsMatch("@molecule/api-channel-whatsapp", expWhatsApp["secrets"]!.AsArray());

    // Wire-level comparison across all 5 channel vendors hitting the same local loopback server
    var csharpWire = new List<RecordedRequest>();
    while (recorded.TryDequeue(out var req)) csharpWire.Add(req);
    AssertWireMatch(nodeWire, csharpWire, "channel-vendors");
  }
}
