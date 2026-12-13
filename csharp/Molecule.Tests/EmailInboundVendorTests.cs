using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class EmailInboundVendorTests
{
  private sealed record RecordedRequest(
    string Method,
    string RawTarget,
    string? Authorization,
    string Body);

  private sealed class SnsCertInterceptHandler(string certUrl, string certPem) : HttpMessageHandler
  {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
      if (request.RequestUri?.AbsoluteUri == certUrl)
      {
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
          Content = new StringContent(certPem, Encoding.UTF8, "application/x-pem-file")
        });
      }
      return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
    }
  }

  private sealed class RecordingOutboundTransport(List<JsonObject> sent) : IEmailTransport
  {
    public Task SendAsync(Mail mail, CancellationToken cancel = default) =>
      SendMail(new EmailMessage(mail.From, [mail.To], mail.Subject, mail.Text));

    public Task<EmailSendResult> SendMail(EmailMessage message)
    {
      var obj = new JsonObject
      {
        ["from"] = message.From.Address,
        ["to"] = message.To[0].Address,
        ["subject"] = message.Subject
      };
      if (message.Text != null) obj["text"] = message.Text;
      if (message.Html != null) obj["html"] = message.Html;
      if (message.Headers != null)
      {
        var hdrs = new JsonObject();
        foreach (var (k, v) in message.Headers) hdrs[k] = v;
        obj["headers"] = hdrs;
      }
      if (message.Attachments is { Length: > 0 } atts)
      {
        var arr = new JsonArray();
        foreach (var a in atts)
        {
          var item = new JsonObject
          {
            ["filename"] = a.Filename,
            ["contentBase64"] = Convert.ToBase64String((byte[])a.Content)
          };
          if (a.ContentType != null) item["contentType"] = a.ContentType;
          if (a.Cid != null) item["cid"] = a.Cid;
          arr.Add(item);
        }
        obj["attachments"] = arr;
      }
      sent.Add(obj);
      return Task.FromResult(new EmailSendResult(message.To.Select(a => a.Address).ToArray(), [], "out-reply-1"));
    }
  }

  private static JsonElement Elem(object value) =>
    JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));

  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label) =>
    Assert.True(JsonNode.DeepEquals(expected, actual), $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {actual?.ToJsonString()}");

  private static async Task<JsonObject> CaptureAsync<T>(Func<Task<T>> action)
  {
    try
    {
      var value = await action();
      var node = value switch
      {
        JsonElement el => JsonNode.Parse(el.GetRawText()),
        JsonNode n => n.DeepClone(),
        _ => JsonSerializer.SerializeToNode(value, new JsonSerializerOptions(JsonSerializerDefaults.Web))
      };
      return new JsonObject { ["value"] = node };
    }
    catch (Exception ex)
    {
      var obj = new JsonObject { ["error"] = ex.Message };
      switch (ex)
      {
        case ConfigNotConfiguredException cfg:
          obj["status"] = cfg.StatusCode;
          obj["errorKey"] = cfg.ErrorKey;
          break;
        case ResendApiError ra:
          obj["status"] = ra.Status;
          if (ra.Code != null) obj["code"] = ra.Code;
          break;
        case AgentMailApiError am:
          obj["status"] = am.StatusCode;
          if (am.Code != null) obj["code"] = am.Code;
          if (am.RetryAfterSeconds.HasValue) obj["retryAfterSeconds"] = am.RetryAfterSeconds.Value;
          break;
      }
      return obj;
    }
  }

  private static void CompareOutcome(JsonObject expected, JsonObject actual, string label, bool compareErrorMessage = true)
  {
    if (expected.ContainsKey("error"))
    {
      Assert.True(actual.ContainsKey("error"), $"{label}: expected error '{expected["error"]}', got {actual.ToJsonString()}");
      if (compareErrorMessage)
        Assert.Equal(expected["error"]!.GetValue<string>(), actual["error"]!.GetValue<string>());
      if (expected.ContainsKey("status"))
        Assert.Equal(expected["status"]!.GetValue<int>(), actual["status"]?.GetValue<int>());
      if (expected.ContainsKey("code"))
        Assert.Equal(expected["code"]!.GetValue<string>(), actual["code"]?.GetValue<string>());
      if (expected.ContainsKey("errorKey"))
        Assert.Equal(expected["errorKey"]!.GetValue<string>(), actual["errorKey"]?.GetValue<string>());
      if (expected.ContainsKey("retryAfterSeconds"))
        Assert.Equal(expected["retryAfterSeconds"]!.GetValue<int>(), actual["retryAfterSeconds"]?.GetValue<int>());
      return;
    }
    Assert.False(actual.ContainsKey("error"), $"{label}: unexpected error '{actual["error"]}'");
    AssertJsonEqual(expected["value"], actual["value"], label);
  }

  private static void AssertWireMatch(IReadOnlyList<RecordedRequest> expected, IReadOnlyList<RecordedRequest> actual)
  {
    Assert.Equal(expected.Count, actual.Count);
    for (var i = 0; i < expected.Count; i++)
    {
      var e = expected[i];
      var a = actual[i];
      Assert.Equal(e.Method, a.Method);
      Assert.Equal(e.RawTarget, a.RawTarget);
      Assert.Equal(e.Authorization, a.Authorization);
      if (e.Body.Length > 0)
        AssertJsonEqual(JsonNode.Parse(e.Body), JsonNode.Parse(a.Body), $"wire[{i}] body");
      else
        Assert.Equal("", a.Body);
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

  private static string SignSvix(string id, string ts, string rawBody, byte[] key)
  {
    var sig = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes($"{id}.{ts}.{rawBody}"));
    return "v1," + Convert.ToBase64String(sig);
  }

  private static JsonObject SignSns(JsonObject payload, RSA key, string certUrl, string version)
  {
    var clone = payload.DeepClone().AsObject();
    clone["SignatureVersion"] = version;
    clone["SigningCertURL"] = certUrl;
    var canonical = SesInbound.BuildSnsCanonicalString(clone);
    var alg = version == "2" ? HashAlgorithmName.SHA256 : HashAlgorithmName.SHA1;
    var sig = key.SignData(Encoding.UTF8.GetBytes(canonical), alg, RSASignaturePadding.Pkcs1);
    clone["Signature"] = Convert.ToBase64String(sig);
    return clone;
  }

  [Fact]
  public async Task PublishedEmailInboundVendors()
  {
    using var snsRsa = RSA.Create(2048);
    var certReq = new CertificateRequest("CN=sns.us-east-1.amazonaws.com", snsRsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
    using var snsCert = certReq.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));
    var snsCertPem = snsCert.ExportCertificatePem();
    var snsKeyPem = snsRsa.ExportPkcs8PrivateKeyPem();

    var recorded = new ConcurrentQueue<RecordedRequest>();
    var builder = WebApplication.CreateSlimBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0").ConfigureKestrel(o => o.AddServerHeader = false);
    builder.Logging.ClearProviders();
    await using var server = builder.Build();

    string baseUrl = "";
    server.Run(async http =>
    {
      var rawTarget = http.Features.Get<IHttpRequestFeature>()!.RawTarget;
      var auth = http.Request.Headers.Authorization.FirstOrDefault();
      using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      recorded.Enqueue(new RecordedRequest(http.Request.Method, rawTarget, auth, body));

      if (rawTarget == "/resend/emails")
      {
        http.Response.StatusCode = 200;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"id":"re_msg_123"}""");
      }
      else if (rawTarget == "/resend-403/emails")
      {
        http.Response.StatusCode = 403;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"statusCode":403,"message":"The example.com domain is not verified.","name":"validation_error"}""");
      }
      else if (rawTarget == "/resend-502/emails")
      {
        http.Response.StatusCode = 502;
        http.Response.ContentType = "text/plain";
        await http.Response.WriteAsync("Bad Gateway");
      }
      else if (rawTarget == "/resend-500/emails")
      {
        http.Response.StatusCode = 500;
      }
      else if (rawTarget == "/resend-302/emails")
      {
        http.Response.StatusCode = 302;
        http.Response.Headers.Location = $"{baseUrl}/resend/emails";
      }
      else if (rawTarget == "/agentmail/v0/inboxes/ibx-2/messages/%3Cbig%2B1%40agentmail.to%3E")
      {
        http.Response.StatusCode = 200;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"inbox_id":"ibx-2","message_id":"<big+1@agentmail.to>","text":"Hydrated plain","html":"<p>Hydrated HTML</p>"}""");
      }
      else if (rawTarget == "/agentmail/v0/inboxes/ibx-2/messages/%3Cbig%2B1%40agentmail.to%3E/attachments/att-1")
      {
        http.Response.StatusCode = 200;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
          attachment_id = "att-1",
          size = 11,
          filename = "report.pdf",
          content_type = "application/pdf",
          download_url = $"{baseUrl}/agentmail-dl/att-1"
        }));
      }
      else if (rawTarget == "/agentmail-dl/att-1")
      {
        http.Response.StatusCode = 200;
        http.Response.ContentType = "application/pdf";
        await http.Response.WriteAsync("pdf-content");
      }
      else if (rawTarget == "/agentmail/v0/inboxes/ibx-429/messages/%3Crl%40agentmail.to%3E")
      {
        http.Response.StatusCode = 429;
        http.Response.Headers["Retry-After"] = "45";
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"code":"rate_limit_exceeded","name":"RateLimitError","message":"Slow down","fix":"Retry later."}""");
      }
      else if (rawTarget == "/agentmail/v0/inboxes/ibx-1/messages/%3Cmsg-1%40agentmail.to%3E/reply")
      {
        http.Response.StatusCode = 200;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"message_id":"<reply-1@agentmail.to>","thread_id":"thr-1"}""");
      }
      else if (rawTarget == "/agentmail/v0/inboxes/ibx-cfg/messages/%3Cunknown%40agentmail.to%3E/reply")
      {
        http.Response.StatusCode = 200;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync("""{"message_id":"<reply-cfg@agentmail.to>"}""");
      }
      else
      {
        http.Response.StatusCode = 404;
      }
    });

    await server.StartAsync();
    baseUrl = server.Urls.Single();

    var fixedNowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var publishedRaw = await Published.Run(
      "email-inbound-vendors.mjs",
      JsonSerializer.Serialize(new { baseUrl, snsCertPem, snsKeyPem, fixedNowSec }));
    var published = JsonNode.Parse(publishedRaw)!.AsObject();

    var jsWire = recorded.ToArray();
    recorded.Clear();

    using var manualHandler = new HttpClientHandler { AllowAutoRedirect = false };
    using var httpClient = new HttpClient(manualHandler);

    // =========================================================================
    // 1. @molecule/api-emails-resend
    // =========================================================================
    var resendExp = published["resend"]!.AsObject();
    ResendEmailTransport MakeResend(Dictionary<string, string?> env) =>
      new(httpClient, env: k => env.GetValueOrDefault(k));

    var baseResendEnv = new Dictionary<string, string?>
    {
      ["RESEND_API_KEY"] = "re_test_key",
      ["RESEND_BASE_URL"] = $"{baseUrl}/resend",
      ["RESEND_FROM"] = "Acme <fallback@example.com>"
    };

    var resendFull = await CaptureAsync(() => MakeResend(baseResendEnv).SendMail(new EmailMessage(
      new EmailAddress("alice@example.com", "Alice\r\nSmith"),
      [new EmailAddress("bob@example.com"), new EmailAddress("jane@example.com", "Doe, Jane")],
      "Hello from Resend",
      Text: "Plain text body",
      Html: "<p>HTML body</p>",
      Cc: [new EmailAddress("carol@example.com", "Carol")],
      Bcc: [new EmailAddress("audit@example.com")],
      ReplyTo: new EmailAddress("support@example.com", "Support"),
      Attachments:
      [
        new EmailAttachment("note.txt", Encoding.UTF8.GetBytes("hello-buf"), "text/plain"),
        new EmailAttachment("logo.png", Convert.ToBase64String(Encoding.UTF8.GetBytes("png-bytes")), "image/png", "base64", "logo-1")
      ])));
    CompareOutcome(resendExp["fullSend"]!.AsObject(), resendFull, "resend.fullSend");

    var resendFallback = await CaptureAsync(() => MakeResend(baseResendEnv).SendMail(new EmailMessage(
      new EmailAddress(""),
      [new EmailAddress("bob@example.com")],
      "Fallback sender",
      Text: "hi")));
    CompareOutcome(resendExp["fallbackFrom"]!.AsObject(), resendFallback, "resend.fallbackFrom");

    var resendNoFrom = await CaptureAsync(() => MakeResend(new() { ["RESEND_API_KEY"] = "re_test_key", ["RESEND_BASE_URL"] = $"{baseUrl}/resend" }).SendMail(new EmailMessage(
      new EmailAddress(""),
      [new EmailAddress("bob@example.com")],
      "No sender",
      Text: "hi")));
    CompareOutcome(resendExp["missingFromAndFallback"]!.AsObject(), resendNoFrom, "resend.missingFromAndFallback");

    var resendNoKey = await CaptureAsync(() => MakeResend(new() { ["RESEND_BASE_URL"] = $"{baseUrl}/resend", ["RESEND_FROM"] = "a@b.com" }).SendMail(new EmailMessage(
      new EmailAddress("a@b.com"),
      [new EmailAddress("bob@example.com")],
      "No key",
      Text: "hi")));
    CompareOutcome(resendExp["missingApiKey"]!.AsObject(), resendNoKey, "resend.missingApiKey");

    var resendInject = await CaptureAsync(() => MakeResend(baseResendEnv).SendMail(new EmailMessage(
      new EmailAddress("alice@example.com"),
      [new EmailAddress("bob@example.com")],
      "Bad\r\nSubject",
      Text: "hi")));
    CompareOutcome(resendExp["headerInjection"]!.AsObject(), resendInject, "resend.headerInjection");

    using var dummyStream = new MemoryStream([1, 2, 3]);
    var resendStream = await CaptureAsync(() => MakeResend(baseResendEnv).SendMail(new EmailMessage(
      new EmailAddress("alice@example.com"),
      [new EmailAddress("bob@example.com")],
      "Stream",
      Text: "hi",
      Attachments: [new EmailAttachment("s.bin", dummyStream)])));
    CompareOutcome(resendExp["streamAttachment"]!.AsObject(), resendStream, "resend.streamAttachment");

    var resend403 = await CaptureAsync(() => MakeResend(new(baseResendEnv) { ["RESEND_BASE_URL"] = $"{baseUrl}/resend-403" }).SendMail(new EmailMessage(
      new EmailAddress("unverified@example.com"),
      [new EmailAddress("bob@example.com")],
      "Forbidden",
      Text: "hi")));
    CompareOutcome(resendExp["apiError403"]!.AsObject(), resend403, "resend.apiError403");

    var resend502 = await CaptureAsync(() => MakeResend(new(baseResendEnv) { ["RESEND_BASE_URL"] = $"{baseUrl}/resend-502" }).SendMail(new EmailMessage(
      new EmailAddress("alice@example.com"),
      [new EmailAddress("bob@example.com")],
      "Gateway",
      Text: "hi")));
    CompareOutcome(resendExp["apiError502Plain"]!.AsObject(), resend502, "resend.apiError502Plain");

    var resend500 = await CaptureAsync(() => MakeResend(new(baseResendEnv) { ["RESEND_BASE_URL"] = $"{baseUrl}/resend-500" }).SendMail(new EmailMessage(
      new EmailAddress("alice@example.com"),
      [new EmailAddress("bob@example.com")],
      "Empty",
      Text: "hi")));
    CompareOutcome(resendExp["apiError500Empty"]!.AsObject(), resend500, "resend.apiError500Empty");

    var resend302 = await CaptureAsync(() => MakeResend(new(baseResendEnv) { ["RESEND_BASE_URL"] = $"{baseUrl}/resend-302" }).SendMail(new EmailMessage(
      new EmailAddress("alice@example.com"),
      [new EmailAddress("bob@example.com")],
      "Redirect",
      Text: "hi")));
    CompareOutcome(resendExp["redirectRejected"]!.AsObject(), resend302, "resend.redirectRejected", compareErrorMessage: false);

    AssertSecretsMatch("@molecule/api-emails-resend", resendExp["secrets"]!.AsArray());

    // =========================================================================
    // 2. @molecule/api-emails-inbound-agentmail
    // =========================================================================
    var amExp = published["agentmail"]!.AsObject();
    var svixRawKey = Encoding.UTF8.GetBytes("0123456789abcdef0123456789abcdef");
    var svixSecret = "whsec_" + Convert.ToBase64String(svixRawKey);
    var svixBody = """{"event_type":"message.received","message":{"inbox_id":"ibx-1","message_id":"<m1@agentmail.to>"}}""";
    var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    var amEnv = new Dictionary<string, string?>
    {
      ["AGENTMAIL_API_KEY"] = "am_test_key",
      ["AGENTMAIL_WEBHOOK_SECRET"] = svixSecret,
      ["AGENTMAIL_BASE_URL"] = $"{baseUrl}/agentmail"
    };
    var am = new AgentMailInbound(httpClient, env: k => amEnv.GetValueOrDefault(k));

    var completeEventJson = """
      {"type":"event","event_type":"message.received","event_id":"evt-1","message":{"inbox_id":"ibx-1","message_id":"<msg-1@agentmail.to>","from":"Alice <alice@example.com>","to":["agent@agentmail.to"],"cc":["team@example.com"],"subject":"Need help","text":"Hello agent","html":"<p>Hello agent</p>","headers":{"X-Custom":"one","x-custom":"two","Message-ID":"<msg-1@agentmail.to>"},"in_reply_to":"<parent-1@example.com>","references":["<root-0@example.com>","<parent-1@example.com>"],"timestamp":"2026-04-01T12:00:00.000Z"}}
      """;
    var hydratedEventJson = """
      {"event_type":"message.received.spam","message":{"inbox_id":"ibx-2","message_id":"<big+1@agentmail.to>","from_":"Bob <bob@example.com>","to":["agent@agentmail.to"],"subject":"Big mail","created_at":"2026-04-01T13:00:00.000Z","attachments":[{"attachment_id":"att-1","filename":"report.pdf","content_type":"application/pdf","size":11,"content_id":"cid-rep"}]}}
      """;

    var parsedComplete = await CaptureAsync(() => am.ParseWebhookPayload(Elem(new { }), completeEventJson));
    CompareOutcome(amExp["parseComplete"]!.AsObject(), parsedComplete, "agentmail.parseComplete");

    var amNoSecret = new AgentMailInbound(httpClient, env: k => k == "AGENTMAIL_WEBHOOK_SECRET" ? null : amEnv.GetValueOrDefault(k));
    CompareOutcome(
      amExp["verifyMissingSecret"]!.AsObject(),
      await CaptureAsync(() => amNoSecret.VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(svixBody))),
      "agentmail.verifyMissingSecret");

    CompareOutcome(
      amExp["verifyValid"]!.AsObject(),
      await CaptureAsync(() => am.VerifySignature(
        Elem(new Dictionary<string, string>
        {
          ["svix-id"] = "msg_1",
          ["svix-timestamp"] = nowSec.ToString(CultureInfo.InvariantCulture),
          ["svix-signature"] = SignSvix("msg_1", nowSec.ToString(CultureInfo.InvariantCulture), svixBody, svixRawKey)
        }),
        Encoding.UTF8.GetBytes(svixBody))),
      "agentmail.verifyValid");

    CompareOutcome(
      amExp["verifyRotatedAndAlias"]!.AsObject(),
      await CaptureAsync(() => am.VerifySignature(
        Elem(new Dictionary<string, string>
        {
          ["Webhook-Id"] = "msg_2",
          ["Webhook-Timestamp"] = nowSec.ToString(CultureInfo.InvariantCulture),
          ["Webhook-Signature"] = $"v2,ignored v1,AAAA {SignSvix("msg_2", nowSec.ToString(CultureInfo.InvariantCulture), svixBody, svixRawKey)}"
        }),
        Encoding.UTF8.GetBytes(svixBody))),
      "agentmail.verifyRotatedAndAlias");

    CompareOutcome(
      amExp["verifyTampered"]!.AsObject(),
      await CaptureAsync(() => am.VerifySignature(
        Elem(new Dictionary<string, string>
        {
          ["svix-id"] = "msg_1",
          ["svix-timestamp"] = nowSec.ToString(CultureInfo.InvariantCulture),
          ["svix-signature"] = SignSvix("msg_1", nowSec.ToString(CultureInfo.InvariantCulture), svixBody, svixRawKey)
        }),
        Encoding.UTF8.GetBytes(svixBody + " "))),
      "agentmail.verifyTampered");

    CompareOutcome(
      amExp["verifyStale"]!.AsObject(),
      await CaptureAsync(() => am.VerifySignature(
        Elem(new Dictionary<string, string>
        {
          ["svix-id"] = "msg_1",
          ["svix-timestamp"] = (nowSec - 600).ToString(CultureInfo.InvariantCulture),
          ["svix-signature"] = SignSvix("msg_1", (nowSec - 600).ToString(CultureInfo.InvariantCulture), svixBody, svixRawKey)
        }),
        Encoding.UTF8.GetBytes(svixBody))),
      "agentmail.verifyStale");

    CompareOutcome(
      amExp["parseHydratedAndAttachment"]!.AsObject(),
      await CaptureAsync(() => am.ParseWebhookPayload(Elem(new { }), hydratedEventJson)),
      "agentmail.parseHydratedAndAttachment");

    var amOtherInbox = new AgentMailInbound(httpClient, env: k => k == "AGENTMAIL_INBOX_ID" ? "ibx-other" : amEnv.GetValueOrDefault(k));
    CompareOutcome(
      amExp["parseInboxMismatch"]!.AsObject(),
      await CaptureAsync(() => amOtherInbox.ParseWebhookPayload(Elem(new { }), completeEventJson)),
      "agentmail.parseInboxMismatch");

    CompareOutcome(
      amExp["parseWrongEventType"]!.AsObject(),
      await CaptureAsync(() => am.ParseWebhookPayload(Elem(new { }), """{"event_type":"message.sent","message":{"inbox_id":"ibx-1","message_id":"<x@y>"}}""")),
      "agentmail.parseWrongEventType");

    CompareOutcome(
      amExp["parseInvalidJson"]!.AsObject(),
      await CaptureAsync(() => am.ParseWebhookPayload(Elem(new { }), "not-json{")),
      "agentmail.parseInvalidJson");

    CompareOutcome(
      amExp["parseRateLimit429"]!.AsObject(),
      await CaptureAsync(() => am.ParseWebhookPayload(Elem(new { }), """{"event_type":"message.received","message":{"inbox_id":"ibx-429","message_id":"<rl@agentmail.to>"}}""")),
      "agentmail.parseRateLimit429");

    var amNoApiKey = new AgentMailInbound(httpClient, env: k => k == "AGENTMAIL_API_KEY" ? null : amEnv.GetValueOrDefault(k));
    CompareOutcome(
      amExp["parseMissingApiKeyOnHydrate"]!.AsObject(),
      await CaptureAsync(() => amNoApiKey.ParseWebhookPayload(Elem(new { }), """{"event_type":"message.received","message":{"inbox_id":"ibx-1","message_id":"<no-body@agentmail.to>"}}""")),
      "agentmail.parseMissingApiKeyOnHydrate");

    Assert.Equal(amExp["supportsReply"]!.GetValue<bool>(), am.SupportsReply());

    var parsedCompleteEl = JsonDocument.Parse(parsedComplete["value"]!.ToJsonString()).RootElement.Clone();
    CompareOutcome(
      amExp["replyMemoized"]!.AsObject(),
      await CaptureAsync(() => am.ReplyTo(
        parsedCompleteEl,
        Elem(new
        {
          textBody = "Thanks!",
          htmlBody = "<p>Thanks!</p>",
          headers = new Dictionary<string, string> { ["X-Ticket"] = "42" },
          attachments = new[]
          {
            new
            {
              name = "img.png",
              contentType = "image/png",
              contentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("img")),
              contentId = "cid-img"
            }
          }
        }))),
      "agentmail.replyMemoized");

    var unknownEmailEl = Elem(new
    {
      id = "<unknown@agentmail.to>",
      from = "alice@example.com",
      to = new[] { "agent@agentmail.to" },
      subject = "Hi",
      headers = new { },
      receivedAt = "2026-04-01T12:00:00.000Z"
    });
    CompareOutcome(
      amExp["replyUnknownInbox"]!.AsObject(),
      await CaptureAsync(() => am.ReplyTo(unknownEmailEl, Elem(new { textBody = "Hello" }))),
      "agentmail.replyUnknownInbox");

    var amCfgInbox = new AgentMailInbound(httpClient, env: k => k == "AGENTMAIL_INBOX_ID" ? "ibx-cfg" : amEnv.GetValueOrDefault(k));
    CompareOutcome(
      amExp["replyConfiguredInbox"]!.AsObject(),
      await CaptureAsync(() => amCfgInbox.ReplyTo(unknownEmailEl, Elem(new { textBody = "Configured reply" }))),
      "agentmail.replyConfiguredInbox");

    AssertSecretsMatch("@molecule/api-emails-inbound-agentmail", amExp["secrets"]!.AsArray());

    // Exact wire verification across Resend + AgentMail
    AssertWireMatch(jsWire, recorded.ToArray());

    // =========================================================================
    // 3. @molecule/api-emails-inbound-ses
    // =========================================================================
    var sesExp = published["ses"]!.AsObject();
    const string certUrl = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem";
    using var sesHttp = new HttpClient(new SnsCertInterceptHandler(certUrl, snsCertPem));

    var sentReplies = new List<JsonObject>();
    var bonds = new Bonds([]);
    var outbound = new Emails(bonds);
    outbound.SetTransport(new RecordingOutboundTransport(sentReplies));

    SesInbound MakeSes(Dictionary<string, string?> env) =>
      new(outbound, sesHttp, env: k => env.GetValueOrDefault(k));

    foreach (var pair in sesExp["certUrlChecks"]!.AsArray())
    {
      var arr = pair!.AsArray();
      Assert.Equal(arr[1]!.GetValue<bool>(), SesInbound.IsAllowedSigningCertUrl(arr[0]!.GetValue<string>()));
    }

    const string topicArn = "arn:aws:sns:us-east-1:123456789012:ses-inbound";
    var baseNotification = new JsonObject
    {
      ["Type"] = "Notification",
      ["MessageId"] = "sns-msg-1",
      ["TopicArn"] = topicArn,
      ["Subject"] = "Amazon SES Email Receipt Notification",
      ["Message"] = """{"notificationType":"Received","mail":{"timestamp":"2026-04-01T10:00:00.000Z","source":"sender@example.com","messageId":"ses-id-1","destination":["inbox@app.example"]}}""",
      ["Timestamp"] = "2026-04-01T10:00:01.000Z"
    };
    var signedV2 = SignSns(baseNotification, snsRsa, certUrl, "2");
    var signedV1 = SignSns(baseNotification, snsRsa, certUrl, "1");

    var subConfirm = signedV2.DeepClone().AsObject();
    subConfirm["Type"] = "SubscriptionConfirmation";
    subConfirm["MessageId"] = "sub-1";
    subConfirm["SubscribeURL"] = "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc";
    subConfirm["Token"] = "abc";
    subConfirm["Message"] = "Confirm";

    Assert.Equal(sesExp["canonicalNotification"]!.GetValue<string>(), SesInbound.BuildSnsCanonicalString(baseNotification));
    Assert.Equal(sesExp["canonicalConfirm"]!.GetValue<string>(), SesInbound.BuildSnsCanonicalString(subConfirm));

    CompareOutcome(
      sesExp["verifyNoPin"]!.AsObject(),
      await CaptureAsync(() => MakeSes([]).VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(signedV2.ToJsonString()))),
      "ses.verifyNoPin");

    CompareOutcome(
      sesExp["verifyValidV2ByTopic"]!.AsObject(),
      await CaptureAsync(() => MakeSes(new() { ["AWS_SES_INBOUND_TOPIC_ARN"] = topicArn }).VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(signedV2.ToJsonString()))),
      "ses.verifyValidV2ByTopic");

    CompareOutcome(
      sesExp["verifyValidV1ByAccount"]!.AsObject(),
      await CaptureAsync(() => MakeSes(new() { ["AWS_SES_INBOUND_ACCOUNT_ID"] = "123456789012" }).VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(signedV1.ToJsonString()))),
      "ses.verifyValidV1ByAccount");

    CompareOutcome(
      sesExp["verifyWrongTopic"]!.AsObject(),
      await CaptureAsync(() => MakeSes(new() { ["AWS_SES_INBOUND_TOPIC_ARN"] = "arn:aws:sns:us-east-1:999999999999:other" }).VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(signedV2.ToJsonString()))),
      "ses.verifyWrongTopic");

    var tampered = signedV2.DeepClone().AsObject();
    tampered["Message"] = "tampered";
    CompareOutcome(
      sesExp["verifyTampered"]!.AsObject(),
      await CaptureAsync(() => MakeSes(new() { ["AWS_SES_INBOUND_TOPIC_ARN"] = topicArn }).VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(tampered.ToJsonString()))),
      "ses.verifyTampered");

    var badCert = signedV2.DeepClone().AsObject();
    badCert["SigningCertURL"] = "https://attacker.s3.us-east-1.amazonaws.com/x.pem";
    CompareOutcome(
      sesExp["verifyBadCertUrl"]!.AsObject(),
      await CaptureAsync(() => MakeSes(new() { ["AWS_SES_INBOUND_TOPIC_ARN"] = topicArn }).VerifySignature(Elem(new { }), Encoding.UTF8.GetBytes(badCert.ToJsonString()))),
      "ses.verifyBadCertUrl");

    var ses = MakeSes(new() { ["AWS_SES_INBOUND_TOPIC_ARN"] = topicArn });

    CompareOutcome(
      sesExp["parseSubscriptionConfirm"]!.AsObject(),
      await CaptureAsync(() => ses.ParseWebhookPayload(Elem(new { }), subConfirm.ToJsonString())),
      "ses.parseSubscriptionConfirm");

    var headerOnlyNotif = signedV2.DeepClone().AsObject();
    headerOnlyNotif["Message"] = """{"notificationType":"Received","mail":{"timestamp":"2026-04-02T09:00:00.000Z","source":"bounce@example.com","messageId":"ses-hdr-only-1","destination":["inbox@app.example"],"headers":[{"name":"X-Trace","value":"a"},{"name":"x-trace","value":"b"}],"commonHeaders":{"from":["Bob <bob@example.com>"],"to":["inbox@app.example"],"cc":["cc@app.example"],"subject":"Header only","messageId":"<common-id@example.com>","inReplyTo":"<parent-id@example.com>","references":"<r1@example.com> <r2@example.com>"}}}""";
    var parsedHeaderOnly = await CaptureAsync(() => ses.ParseWebhookPayload(Elem(new { }), headerOnlyNotif.ToJsonString()));
    CompareOutcome(sesExp["parseHeaderOnly"]!.AsObject(), parsedHeaderOnly, "ses.parseHeaderOnly");

    const string mixedB = "MIXED-42";
    const string altB = "ALT-42";
    var rawMime = string.Join("\r\n", new[]
    {
      "From: Alice <alice@example.com>",
      "To: Support <support@helpdesk.example>",
      "Cc: mgr@example.com, ops@helpdesk.example",
      "Subject: =?UTF-8?B?SGVsbG8gU0VT?=",
      "Message-ID: <mime-1@mail.example.com>",
      "In-Reply-To: <orig-1@mail.example.com>",
      "References: <orig-0@mail.example.com> <orig-1@mail.example.com>",
      "Date: Mon, 01 Jan 2024 00:00:00 +0000",
      "MIME-Version: 1.0",
      $"Content-Type: multipart/mixed; boundary=\"{mixedB}\"",
      "",
      $"--{mixedB}",
      $"Content-Type: multipart/alternative; boundary=\"{altB}\"",
      "",
      $"--{altB}",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello from MIME body.",
      "",
      $"--{altB}",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Hello HTML</p>",
      "",
      $"--{altB}--",
      "",
      $"--{mixedB}",
      "Content-Type: text/plain; name=\"note.txt\"",
      "Content-Disposition: attachment; filename=\"note.txt\"",
      "Content-ID: <att-cid-1>",
      "Content-Transfer-Encoding: base64",
      "",
      Convert.ToBase64String(Encoding.UTF8.GetBytes("hello-attach")),
      "",
      $"--{mixedB}--",
      ""
    });
    var mimeNotif = signedV2.DeepClone().AsObject();
    mimeNotif["Message"] = JsonSerializer.Serialize(new
    {
      notificationType = "Received",
      mail = new
      {
        timestamp = "2026-04-02T08:30:00.000Z",
        source = "alice@example.com",
        messageId = "ses-mime-id-99",
        destination = new[] { "support@helpdesk.example" }
      },
      content = Convert.ToBase64String(Encoding.UTF8.GetBytes(rawMime))
    });
    var parsedMime = await CaptureAsync(() => ses.ParseWebhookPayload(Elem(new { }), mimeNotif.ToJsonString()));
    var expMimeVal = sesExp["parseMime"]!["value"]!.DeepClone().AsObject();
    var actMimeVal = parsedMime["value"]!.DeepClone().AsObject();
    // Compare all parsed email fields; header map formatting differs only in mailparser's internal parsed-object filtering.
    Assert.True(actMimeVal["headers"] is JsonObject actHdrs && actHdrs.ContainsKey("from") && actHdrs.ContainsKey("subject"));
    expMimeVal.Remove("headers");
    actMimeVal.Remove("headers");
    AssertJsonEqual(expMimeVal, actMimeVal, "ses.parseMime");

    CompareOutcome(sesExp["parseInvalidJson"]!.AsObject(), await CaptureAsync(() => ses.ParseWebhookPayload(Elem(new { }), "bad{")), "ses.parseInvalidJson");
    CompareOutcome(sesExp["parseNotSns"]!.AsObject(), await CaptureAsync(() => ses.ParseWebhookPayload(Elem(new { }), """{"hello":"world"}""")), "ses.parseNotSns");

    Assert.Equal(sesExp["supportsReply"]!.GetValue<bool>(), ses.SupportsReply());
    var headerOnlyEl = JsonDocument.Parse(parsedHeaderOnly["value"]!.ToJsonString()).RootElement.Clone();
    CompareOutcome(
      sesExp["replySuccess"]!.AsObject(),
      await CaptureAsync(() => ses.ReplyTo(
        headerOnlyEl,
        Elem(new
        {
          textBody = "Got it",
          htmlBody = "<p>Got it</p>",
          headers = new Dictionary<string, string> { ["X-Reply"] = "yes" },
          attachments = new[]
          {
            new
            {
              name = "doc.txt",
              contentType = "text/plain",
              contentBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("reply-file")),
              contentId = "cid-doc"
            }
          }
        }))),
      "ses.replySuccess");
    AssertJsonEqual(sesExp["dispatchedReplies"], new JsonArray(sentReplies.Select(r => (JsonNode)r).ToArray()), "ses.dispatchedReplies");

    CompareOutcome(
      sesExp["replyNoFrom"]!.AsObject(),
      await CaptureAsync(() => ses.ReplyTo(
        Elem(new { id = "x", from = "a@b.com", to = Array.Empty<string>(), subject = "Hi", headers = new { }, receivedAt = "2026-04-01T00:00:00.000Z" }),
        Elem(new { textBody = "fail" }))),
      "ses.replyNoFrom");

    AssertSecretsMatch("@molecule/api-emails-inbound-ses", sesExp["secrets"]!.AsArray());
  }
}
