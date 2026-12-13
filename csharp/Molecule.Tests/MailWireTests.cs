using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Net.Http.Headers;
using MimeKit;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Tests;

public class MailWireTests
{
  private static readonly Lazy<Task<JsonNode>> Reference = new(async () => JsonNode.Parse(await Published.Run("mail-wire.mjs"))!);

  private sealed class TrackingAnalytics : IAnalytics
  {
    public List<JsonObject> Events { get; } = [];
    public Task Identify(AnalyticsUser user) => Task.CompletedTask;
    public Task Page(AnalyticsPage page) => Task.CompletedTask;
    public Task Track(AnalyticsEvent item)
    {
      Events.Add(new JsonObject
      {
        ["name"] = item.Name,
        ["bond"] = item.Properties?.GetValueOrDefault("bond")?.ToString(),
        ["operation"] = item.Properties?.GetValueOrDefault("operation")?.ToString(),
        ["errorName"] = item.Properties?.GetValueOrDefault("errorName")?.ToString()
      });
      return Task.CompletedTask;
    }
  }

  private sealed class Capture : HttpMessageHandler
  {
    public string Mode { get; set; } = "ok";
    public int? StatusMode { get; set; }
    public bool AllowNonLoopback { get; set; }
    public Uri? LastUri { get; private set; }
    public List<object[]> Requests { get; } = [];
    public List<JsonObject> DetailedRequests { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      LastUri = request.RequestUri;
      var path = request.RequestUri!.AbsolutePath;
      Assert.Equal(HttpMethod.Post, request.Method);
      if (!AllowNonLoopback) Assert.True(request.RequestUri.IsLoopback);
      var grid = path == "/v3/mail/send";
      var ct = request.Content!.Headers.ContentType?.ToString() ?? "";
      JsonNode? detailedData;
      object data;
      if (grid)
      {
        var body = await request.Content.ReadAsStringAsync(cancel);
        var parsed = JsonNode.Parse(body)!;
        data = parsed;
        detailedData = parsed.DeepClone();
      }
      else if (ct.StartsWith("multipart/form-data", StringComparison.OrdinalIgnoreCase))
      {
        var media = MediaTypeHeaderValue.Parse(ct);
        var boundary = HeaderUtilities.RemoveQuotes(media.Boundary).Value!;
        var bytes = await request.Content.ReadAsByteArrayAsync(cancel);
        var reader = new MultipartReader(boundary, new MemoryStream(bytes));
        var fields = new JsonObject();
        var files = new JsonArray();
        while (await reader.ReadNextSectionAsync(cancel) is { } section)
        {
          var disp = ContentDispositionHeaderValue.Parse(section.ContentDisposition!);
          var field = HeaderUtilities.RemoveQuotes(disp.Name).Value!;
          var filename = HeaderUtilities.RemoveQuotes(disp.FileNameStar.HasValue ? disp.FileNameStar : disp.FileName).Value;
          using var ms = new MemoryStream();
          await section.Body.CopyToAsync(ms, cancel);
          if (string.IsNullOrEmpty(filename))
          {
            fields[field] = Encoding.UTF8.GetString(ms.ToArray());
          }
          else
          {
            files.Add(new JsonObject
            {
              ["field"] = field,
              ["filename"] = filename,
              ["type"] = section.ContentType?.Split(';')[0].Trim() ?? "",
              ["base64"] = Convert.ToBase64String(ms.ToArray())
            });
          }
        }
        detailedData = new JsonObject { ["fields"] = fields, ["files"] = files };
        data = detailedData;
      }
      else
      {
        var body = await request.Content.ReadAsStringAsync(cancel);
        var map = body.Split('&').Select(pair => pair.Split('=', 2)).ToDictionary(pair => WebUtility.UrlDecode(pair[0]), pair => WebUtility.UrlDecode(pair[1]));
        data = map;
        detailedData = JsonSerializer.SerializeToNode(map);
      }
      var scheme = request.Headers.Authorization!.Scheme;
      Requests.Add([path, scheme, data]);
      DetailedRequests.Add(new JsonObject { ["url"] = path, ["scheme"] = scheme, ["data"] = detailedData });

      if (Mode == "slow")
      {
        await Task.Delay(250, cancel);
      }
      if (Mode == "302")
      {
        var redirect = new HttpResponseMessage(HttpStatusCode.Found);
        redirect.Headers.Location = new Uri(request.RequestUri, "/redirected");
        return redirect;
      }
      if (Mode == "followed-redirect")
      {
        var ok = new HttpResponseMessage(HttpStatusCode.Accepted)
        {
          RequestMessage = new HttpRequestMessage(HttpMethod.Post, new Uri(request.RequestUri, "/redirected"))
        };
        return ok;
      }
      if (Mode == "sandbox403")
      {
        return new HttpResponseMessage(HttpStatusCode.Forbidden)
        {
          Content = JsonContent.Create(new { message = "Sandbox subdomains are for test purposes only." })
        };
      }
      if (Mode == "plain403")
      {
        return new HttpResponseMessage(HttpStatusCode.Forbidden)
        {
          Content = JsonContent.Create(new { message = "Forbidden domain" })
        };
      }
      if (StatusMode is { } status)
      {
        return new HttpResponseMessage((HttpStatusCode)status)
        {
          Content = JsonContent.Create(new { message = "HTTP " + status })
        };
      }
      var response = new HttpResponseMessage(grid ? HttpStatusCode.Accepted : HttpStatusCode.OK)
      {
        Content = JsonContent.Create(new { id = "<id-123@example.invalid>", message = "Queued" })
      };
      response.Headers.Add("x-message-id", "id-123");
      return response;
    }
  }

  private static IConfiguration BuildConfig(Dictionary<string, string?> values) =>
    new ConfigurationBuilder().AddInMemoryCollection(values).Build();

  private static (AnalyticsApi Api, TrackingAnalytics Sink) CreateAnalytics()
  {
    var sink = new TrackingAnalytics();
    var bonds = new Bonds([]);
    bonds.Bond("analytics", sink);
    return (new AnalyticsApi(bonds), sink);
  }

  private static JsonArray TakeTelemetry(AnalyticsApi api, TrackingAnalytics sink)
  {
    api.ResetBondFailureThrottleForTests();
    var arr = new JsonArray(sink.Events.Select(e => e.DeepClone()).ToArray());
    sink.Events.Clear();
    return arr;
  }

  [Fact]
  public async Task PublishedMessagesAndValidation()
  {
    using var handler = new Capture();
    using var client = new HttpClient(handler);
    var config = BuildConfig(new()
    {
      ["SENDGRID_API_KEY"] = "local",
      ["MAILGUN_API_KEY"] = "local",
      ["MAILGUN_DOMAIN"] = "example.invalid",
      ["MAILGUN_API_HOST"] = "http://127.0.0.1",
      ["SENDGRID_BASE_URL"] = "http://127.0.0.1",
      ["SENDGRID_TEST_MODE"] = "true",
      ["MAILGUN_TEST_MODE"] = "true"
    });
    List<object> results = [];
    foreach (var provider in new HttpEmail[] { new SendGrid(client, config), new Mailgun(client, config) })
    {
      var msg = new EmailMessage("dev@example.invalid", ["one@example.invalid", new("two@example.invalid", "Two")], "Hello", "Hi", "<b>hi</b>", ["cc@example.invalid"], ["bcc@example.invalid"], "reply@example.invalid");
      async Task Reject(EmailMessage bad) => results.Add((await Assert.ThrowsAsync<ArgumentException>(() => provider.SendMail(bad))).Message);
      await Reject(msg with { Subject = "a\nb" });
      await Reject(msg with { From = "a\rb" });
      if (provider is SendGrid)
      {
        await Reject(msg with { Text = "", Html = "" });
        msg = msg with { Attachments = [new("note.txt", "hi", "text/plain", Cid: "note")] };
      }
      results.Add(await provider.SendMail(msg));
    }
    var data = await Reference.Value;
    var expected = new JsonObject { ["requests"] = data["requests"]!.DeepClone(), ["results"] = data["results"]!.DeepClone() };
    var observed = JsonSerializer.SerializeToNode(new { requests = handler.Requests, results }, JsonSerializerOptions.Web);
    Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
  }

  [Fact]
  public async Task PublishedMailgunEdgeCases()
  {
    var data = await Reference.Value;
    var cases = data["mailgunCases"]!.AsArray().ToDictionary(c => c!["name"]!.ToString(), c => c!.AsObject());
    var (analytics, sink) = CreateAnalytics();
    using var handler = new Capture();
    using var client = new HttpClient(handler);
    var baseMsg = new EmailMessage("dev@example.invalid", ["u@example.invalid"], "Hi", "Body");

    // Missing MAILGUN_API_KEY (checked before MAILGUN_DOMAIN even when both are absent)
    {
      var mg = new Mailgun(client, BuildConfig([]), analytics: analytics);
      var ex = await Assert.ThrowsAsync<ConfigNotConfiguredException>(() => mg.SendMail(baseMsg));
      var exp = cases["missingApiKey"];
      Assert.Equal(exp["error"]!["message"]!.ToString(), ex.Message);
      Assert.Equal(exp["error"]!["statusCode"]!.GetValue<int>(), ex.StatusCode);
      Assert.Equal(exp["error"]!["errorKey"]!.ToString(), ex.ErrorKey);
      Assert.True(JsonNode.DeepEquals(exp["telemetry"], TakeTelemetry(analytics, sink)));
    }

    // Missing MAILGUN_DOMAIN
    {
      var mg = new Mailgun(client, BuildConfig(new() { ["MAILGUN_API_KEY"] = "local" }), analytics: analytics);
      var ex = await Assert.ThrowsAsync<ConfigNotConfiguredException>(() => mg.SendMail(baseMsg));
      var exp = cases["missingDomain"];
      Assert.Equal(exp["error"]!["message"]!.ToString(), ex.Message);
      Assert.Equal(exp["error"]!["statusCode"]!.GetValue<int>(), ex.StatusCode);
      Assert.Equal(exp["error"]!["errorKey"]!.ToString(), ex.ErrorKey);
      Assert.True(JsonNode.DeepEquals(exp["telemetry"], TakeTelemetry(analytics, sink)));
    }

    // Invalid MAILGUN_API_HOST scheme
    {
      var mg = new Mailgun(client, BuildConfig(new()
      {
        ["MAILGUN_API_KEY"] = "local",
        ["MAILGUN_DOMAIN"] = "example.invalid",
        ["MAILGUN_API_HOST"] = "ftp://bad.invalid"
      }), analytics: analytics);
      var ex = await Assert.ThrowsAsync<ArgumentException>(() => mg.SendMail(baseMsg));
      var exp = cases["invalidScheme"];
      Assert.Equal(exp["error"]!["message"]!.ToString(), ex.Message);
      Assert.True(JsonNode.DeepEquals(exp["telemetry"], TakeTelemetry(analytics, sink)));
    }

    // Bare MAILGUN_API_HOST defaults to HTTPS
    {
      handler.AllowNonLoopback = true;
      var mg = new Mailgun(client, BuildConfig(new()
      {
        ["MAILGUN_API_KEY"] = "local",
        ["MAILGUN_DOMAIN"] = "example.invalid",
        ["MAILGUN_API_HOST"] = "api.eu.mailgun.net"
      }), analytics: analytics);
      await mg.SendMail(baseMsg);
      Assert.Equal("https://api.eu.mailgun.net/v3/example.invalid/messages", handler.LastUri!.ToString());
      handler.AllowNonLoopback = false;
      handler.DetailedRequests.Clear();
      TakeTelemetry(analytics, sink);
    }

    // Prepare validation: missing email address, CR/LF on to/cc/bcc/replyTo/display name
    {
      var mg = new Mailgun(client, BuildConfig(new()
      {
        ["MAILGUN_API_KEY"] = "local",
        ["MAILGUN_DOMAIN"] = "example.invalid",
        ["MAILGUN_API_HOST"] = "http://127.0.0.1"
      }), analytics: analytics);
      foreach (var (name, bad) in new (string, EmailMessage)[]
      {
        ("missingAddress", baseMsg with { To = [new("")] }),
        ("crlfTo", baseMsg with { To = ["bad\n@example.invalid"] }),
        ("crlfCc", baseMsg with { Cc = ["bad\r@example.invalid"] }),
        ("crlfBcc", baseMsg with { Bcc = ["bad\n@example.invalid"] }),
        ("crlfReplyTo", baseMsg with { ReplyTo = "bad\r@example.invalid" })
      })
      {
        var ex = await Assert.ThrowsAsync<ArgumentException>(() => mg.SendMail(bad));
        var exp = cases[name];
        Assert.Equal(exp["error"]!["message"]!.ToString(), ex.Message);
        Assert.True(JsonNode.DeepEquals(exp["telemetry"], TakeTelemetry(analytics, sink)));
      }
      var nameCrLf = await Assert.ThrowsAsync<ArgumentException>(() => mg.SendMail(baseMsg with { To = [new("ok@example.invalid", "Bad\nName")] }));
      Assert.Equal("Email addresses must fit on one line", nameCrLf.Message);
      Assert.Equal("prepare", TakeTelemetry(analytics, sink)[0]!["operation"]!.ToString());
    }

    // Multipart attachments + non-ASCII MIME display name + sandbox*.mailgun.org auto o:testmode
    {
      var mg = new Mailgun(client, BuildConfig(new()
      {
        ["MAILGUN_API_KEY"] = "local",
        ["MAILGUN_DOMAIN"] = "sandbox123.mailgun.org",
        ["MAILGUN_API_HOST"] = "http://127.0.0.1"
      }), analytics: analytics);
      using var stream = new MemoryStream("stream-body"u8.ToArray());
      var res = await mg.SendMail(new EmailMessage(
        new("dev@example.invalid", "José García"),
        [new("to@example.invalid", "Doe, Jane")],
        "Multipart",
        "plain",
        Attachments:
        [
          new("raw.bin", new byte[] { 1, 2, 255 }, "application/octet-stream"),
          new("b64.txt", Convert.ToBase64String("hello"u8.ToArray()), "text/plain", Encoding: "base64"),
          new("hex.txt", Convert.ToHexString("world"u8.ToArray()), "text/plain", Encoding: "hex"),
          new("stream.txt", stream, "text/plain", Cid: "inline-1")
        ]));
      var exp = cases["multipartSandbox"];
      Assert.True(JsonNode.DeepEquals(exp["result"], JsonSerializer.SerializeToNode(res, JsonSerializerOptions.Web)));
      var req = handler.DetailedRequests.Last();
      var expReq = exp["request"]!;
      Assert.Equal(expReq["url"]!.ToString(), req["url"]!.ToString());
      Assert.Equal(expReq["scheme"]!.ToString(), req["scheme"]!.ToString());
      var obsFields = req["data"]!["fields"]!.AsObject();
      var expFields = expReq["data"]!["fields"]!.AsObject();
      var obsFrom = obsFields["from"]!.ToString();
      var expFrom = expFields["from"]!.ToString();
      Assert.True(obsFrom.All(char.IsAscii) && obsFrom.Contains("=?", StringComparison.Ordinal));
      Assert.Equal(MailboxAddress.Parse(expFrom).Name, MailboxAddress.Parse(obsFrom).Name);
      Assert.Equal(MailboxAddress.Parse(expFrom).Address, MailboxAddress.Parse(obsFrom).Address);
      Assert.Equal(expFields["to"]!.ToString(), obsFields["to"]!.ToString());
      Assert.Equal("yes", obsFields["o:testmode"]!.ToString());
      Assert.True(JsonNode.DeepEquals(expReq["data"]!["files"], req["data"]!["files"]));
      Assert.Empty(TakeTelemetry(analytics, sink));

      // Sandbox 403 -> tracks MailgunHttp403 BEFORE returning synthetic success
      handler.Mode = "sandbox403";
      var syn = await mg.SendMail(baseMsg);
      var expSyn = cases["sandbox403"];
      Assert.Equal(expSyn["result"]!["accepted"]!.Deserialize<string[]>(), syn.Accepted);
      Assert.Empty(syn.Rejected);
      Assert.Equal("sandbox-test-mode", syn.Response);
      Assert.Matches(new Regex(@"^<sandbox-\d+-[a-z0-9]+@sandbox123\.mailgun\.org>$"), syn.MessageId!);
      Assert.True(JsonNode.DeepEquals(expSyn["telemetry"], TakeTelemetry(analytics, sink)));

      // Non-sandbox 403, 400, 500 -> throws + tracks MailgunHttp{status}
      foreach (var (name, mode, status) in new (string, string, int?)[]
      {
        ("plain403", "plain403", null),
        ("http400", "ok", 400),
        ("http500", "ok", 500)
      })
      {
        handler.Mode = mode;
        handler.StatusMode = status;
        await Assert.ThrowsAnyAsync<HttpRequestException>(() => mg.SendMail(baseMsg));
        Assert.True(JsonNode.DeepEquals(cases[name]["telemetry"], TakeTelemetry(analytics, sink)));
      }
      handler.Mode = "ok";
      handler.StatusMode = null;
    }

    // Timeout
    {
      var mg = new Mailgun(client, BuildConfig(new()
      {
        ["MAILGUN_API_KEY"] = "local",
        ["MAILGUN_DOMAIN"] = "example.invalid",
        ["MAILGUN_API_HOST"] = "http://127.0.0.1",
        ["MAILGUN_TIMEOUT_MS"] = "30"
      }), analytics: analytics);
      handler.Mode = "slow";
      await Assert.ThrowsAnyAsync<OperationCanceledException>(() => mg.SendMail(baseMsg));
      handler.Mode = "ok";
      var tel = TakeTelemetry(analytics, sink);
      Assert.Single(tel);
      Assert.Equal("emails-mailgun", tel[0]!["bond"]!.ToString());
      Assert.Equal("send", tel[0]!["operation"]!.ToString());
      Assert.Equal("MailgunError", tel[0]!["errorName"]!.ToString());
      Assert.True(cases["timeout"]["failed"]!.GetValue<bool>());
    }
  }

  [Fact]
  public async Task PublishedSendGridEdgeCases()
  {
    var data = await Reference.Value;
    var cases = data["sendgridCases"]!.AsArray().ToDictionary(c => c!["name"]!.ToString(), c => c!.AsObject());
    var (analytics, sink) = CreateAnalytics();
    using var handler = new Capture();
    using var client = new HttpClient(handler);
    var baseMsg = new EmailMessage("dev@example.invalid", ["u@example.invalid"], "Hi", "Body");

    // Missing SENDGRID_API_KEY -> 503 config.notConfigured + SendGridError telemetry
    {
      var sg = new SendGrid(client, BuildConfig(new() { ["SENDGRID_BASE_URL"] = "http://127.0.0.1" }), analytics: analytics);
      var ex = await Assert.ThrowsAsync<ConfigNotConfiguredException>(() => sg.SendMail(baseMsg));
      var exp = cases["missingApiKey"];
      Assert.Equal(exp["error"]!["message"]!.ToString(), ex.Message);
      Assert.Equal(exp["error"]!["statusCode"]!.GetValue<int>(), ex.StatusCode);
      Assert.Equal(exp["error"]!["errorKey"]!.ToString(), ex.ErrorKey);
      Assert.True(JsonNode.DeepEquals(exp["telemetry"], TakeTelemetry(analytics, sink)));
    }

    // CR/LF on all address fields + display name + Stream attachment rejection
    {
      var sg = new SendGrid(client, BuildConfig(new()
      {
        ["SENDGRID_API_KEY"] = "SG.fixture.local",
        ["SENDGRID_BASE_URL"] = "http://127.0.0.1"
      }), analytics: analytics);
      foreach (var (name, bad) in new (string, EmailMessage)[]
      {
        ("crlfTo", baseMsg with { To = ["bad\n@example.invalid"] }),
        ("crlfCc", baseMsg with { Cc = ["bad\r@example.invalid"] }),
        ("crlfBcc", baseMsg with { Bcc = ["bad\n@example.invalid"] }),
        ("crlfReplyTo", baseMsg with { ReplyTo = "bad\r@example.invalid" }),
        ("crlfName", baseMsg with { To = [new("ok@example.invalid", "Bad\nName")] })
      })
      {
        var ex = await Assert.ThrowsAsync<ArgumentException>(() => sg.SendMail(bad));
        var exp = cases[name];
        Assert.Equal(exp["error"]!["message"]!.ToString(), ex.Message);
        Assert.True(JsonNode.DeepEquals(exp["telemetry"], TakeTelemetry(analytics, sink)));
      }
      using var stream = new MemoryStream("x"u8.ToArray());
      var streamEx = await Assert.ThrowsAsync<NotSupportedException>(() => sg.SendMail(baseMsg with { Attachments = [new("s.txt", stream)] }));
      Assert.Equal(cases["streamAttachment"]["error"]!["message"]!.ToString(), streamEx.Message);
      Assert.True(JsonNode.DeepEquals(cases["streamAttachment"]["telemetry"], TakeTelemetry(analytics, sink)));
    }

    // text-only + SENDGRID_TEST_MODE=false + byte[]/hex attachments
    {
      handler.DetailedRequests.Clear();
      var sg = new SendGrid(client, BuildConfig(new()
      {
        ["SENDGRID_API_KEY"] = "SG.fixture.local",
        ["SENDGRID_BASE_URL"] = "http://127.0.0.1",
        ["SENDGRID_TEST_MODE"] = "false"
      }), analytics: analytics);
      var res = await sg.SendMail(new EmailMessage("dev@example.invalid", ["u@example.invalid"], "TextOnly", "just text", Attachments:
      [
        new("raw.bin", new byte[] { 1, 2, 255 }, "application/octet-stream"),
        new("hex.txt", Convert.ToHexString("hi"u8.ToArray()), "text/plain", Encoding: "hex")
      ]));
      var exp = cases["textOnlyTestFalse"];
      Assert.True(JsonNode.DeepEquals(exp["result"], JsonSerializer.SerializeToNode(res, JsonSerializerOptions.Web)));
      Assert.True(JsonNode.DeepEquals(exp["request"], handler.DetailedRequests.Last()));
      Assert.Empty(TakeTelemetry(analytics, sink));
    }

    // html-only + SENDGRID_TEST_MODE unset
    {
      handler.DetailedRequests.Clear();
      var sg = new SendGrid(client, BuildConfig(new()
      {
        ["SENDGRID_API_KEY"] = "SG.fixture.local",
        ["SENDGRID_BASE_URL"] = "http://127.0.0.1"
      }), analytics: analytics);
      var res = await sg.SendMail(new EmailMessage("dev@example.invalid", ["u@example.invalid"], "HtmlOnly", Html: "<p>html</p>"));
      var exp = cases["htmlOnlyTestUnset"];
      Assert.True(JsonNode.DeepEquals(exp["result"], JsonSerializer.SerializeToNode(res, JsonSerializerOptions.Web)));
      Assert.True(JsonNode.DeepEquals(exp["request"], handler.DetailedRequests.Last()));
      Assert.Empty(TakeTelemetry(analytics, sink));
    }

    // 3xx (302 direct + followed redirect), 400, 401, 429, 500 + telemetry
    {
      var sg = new SendGrid(client, BuildConfig(new()
      {
        ["SENDGRID_API_KEY"] = "SG.fixture.local",
        ["SENDGRID_BASE_URL"] = "http://127.0.0.1"
      }), analytics: analytics);
      foreach (var (name, mode, status) in new (string, string, int?)[]
      {
        ("http302", "302", null),
        ("http400", "ok", 400),
        ("http401", "ok", 401),
        ("http429", "ok", 429),
        ("http500", "ok", 500)
      })
      {
        handler.Mode = mode;
        handler.StatusMode = status;
        await Assert.ThrowsAsync<HttpRequestException>(() => sg.SendMail(baseMsg));
        Assert.True(JsonNode.DeepEquals(cases[name]["telemetry"], TakeTelemetry(analytics, sink)));
      }
      handler.Mode = "followed-redirect";
      handler.StatusMode = null;
      await Assert.ThrowsAsync<HttpRequestException>(() => sg.SendMail(baseMsg));
      Assert.Equal("SendGridError", TakeTelemetry(analytics, sink)[0]!["errorName"]!.ToString());
      handler.Mode = "ok";
    }
  }
}
