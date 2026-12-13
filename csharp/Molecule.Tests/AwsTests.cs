using Amazon;
using Amazon.Runtime;
using Amazon.Translate;
using Amazon.Translate.Model;
using Amazon.Textract;
using Amazon.Textract.Model;
using Amazon.SimpleEmailV2;
using Amazon.SimpleEmailV2.Model;
using Microsoft.Extensions.Configuration;
using Molecule.Core;
using Molecule.Api;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using MimeKit;

namespace Molecule.Tests;

public class AwsTests
{
  static readonly Lazy<Task<JsonNode>> Data = new(async () => JsonNode.Parse(await Published.Run("aws.mjs"))!);
  sealed class TrackingAnalytics : IAnalytics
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
  sealed class TranslationClient : AmazonTranslateClient
  {
    public JsonArray Calls = [];
    public TranslationClient() : base(new AnonymousAWSCredentials(), RegionEndpoint.USEast1) { }
    public override Task<ListLanguagesResponse> ListLanguagesAsync(ListLanguagesRequest request, CancellationToken cancel = default)
    {
      Assert.Equal("en", request.DisplayLanguageCode.Value);
      return Task.FromResult(new ListLanguagesResponse { Languages = [new() { LanguageCode = "en", LanguageName = "English" }, new() { LanguageCode = "es" }, new()] });
    }
    public override Task<TranslateTextResponse> TranslateTextAsync(TranslateTextRequest request, CancellationToken cancel = default)
    {
      var call = new JsonObject { ["Text"] = request.Text, ["SourceLanguageCode"] = request.SourceLanguageCode, ["TargetLanguageCode"] = request.TargetLanguageCode };
      if (request.TerminologyNames != null) call["TerminologyNames"] = JsonSerializer.SerializeToNode(request.TerminologyNames);
      if (request.Settings != null) call["Settings"] = new JsonObject { ["Formality"] = request.Settings.Formality.Value };
      Calls.Add(call);
      return Task.FromResult(new TranslateTextResponse { TranslatedText = request.Text.Replace("{{4}}", "{{ 4 }}") + "!", SourceLanguageCode = request.SourceLanguageCode == "auto" ? null : "de" });
    }
  }
  [Fact]
  public async Task PublishedTranslationCommands()
  {
    var rows = (await Data.Value)["translate"]!.AsArray();
    Assert.Equal(84, rows.Count);
    using var client = new TranslationClient();
    foreach (var item in rows)
    {
      client.Calls.Clear();
      var row = item!;
      var api = new AmazonTranslation(client);
      var input = row["input"]!.AsObject();
      if (row["error"] != null) Assert.Equal(row["error"]!.ToString(), (await Assert.ThrowsAsync<ArgumentException>(() => api.Translate(input))).Message);
      else Assert.True(JsonNode.DeepEquals(row["result"], await api.Translate(input)));
      Assert.True(JsonNode.DeepEquals(row["calls"], client.Calls), $"{row["calls"]} vs {client.Calls}");
      Assert.True(JsonNode.DeepEquals(row["languages"], await api.GetSupportedLanguagesAsync()));
      Assert.Equal((row["characters"]!.GetValue<long>(), double.PositiveInfinity), await api.GetUsageAsync());
    }
  }
  sealed class DocumentClient : AmazonTextractClient
  {
    public long? Bytes;
    public JsonNode? Blocks;
    public DocumentClient() : base(new AnonymousAWSCredentials(), RegionEndpoint.USEast1) { }
    public override Task<DetectDocumentTextResponse> DetectDocumentTextAsync(DetectDocumentTextRequest request, CancellationToken cancel = default)
    {
      Bytes = request.Document.Bytes.Length;
      return Task.FromResult(new DetectDocumentTextResponse { Blocks = Blocks?.AsArray().Select(b => new Block { BlockType = b!["BlockType"]!.ToString(), Text = b["Text"]?.ToString(), Confidence = b["Confidence"]?.GetValue<float>() }).ToList() });
    }
  }
  [Fact]
  public async Task PublishedDocumentCommands()
  {
    var rows = (await Data.Value)["ocr"]!.AsArray();
    Assert.Equal(128, rows.Count);
    using var client = new DocumentClient();
    var api = new TextractOcr(client);
    var buffers = new Dictionary<int, byte[]>();
    foreach (var item in rows)
    {
      var row = item!;
      client.Blocks = row["Blocks"]; client.Bytes = null;
      int size = row["size"]!.GetValue<int>();
      if (!buffers.TryGetValue(size, out var data)) buffers[size] = data = new byte[size];
      var type = row["mimeType"]!.ToString();
      if (row["error"] != null) Assert.Equal(row["error"]!.ToString(), (await Assert.ThrowsAsync<ArgumentException>(() => api.Recognize(data, type))).Message);
      else Assert.True(JsonNode.DeepEquals(row["result"], await api.Recognize(data, type)));
      Assert.Equal(row["bytes"]?.GetValue<long>(), client.Bytes);
    }
  }
  sealed class MailClient : AmazonSimpleEmailServiceV2Client
  {
    public int Code;
    public string? CustomId;
    public string? From;
    public List<string>? To;
    public byte[]? Mime;
    public MailClient() : base(new AnonymousAWSCredentials(), RegionEndpoint.USEast1) { }
    public override Task<SendEmailResponse> SendEmailAsync(SendEmailRequest request, CancellationToken cancel = default)
    {
      From = request.FromEmailAddress; To = request.Destination.ToAddresses; Mime = request.Content.Raw.Data.ToArray();
      if (CustomId != null) return Task.FromResult(new SendEmailResponse { MessageId = CustomId });
      string? id = Code switch
      {
        200 => "event",
        201 => "event@example.invalid",
        204 => null,
        -1 => throw new AmazonClientException("credentials unavailable"),
        0 => throw new Exception("private upstream text"),
        _ => throw new AmazonServiceException("private upstream text", ErrorType.Sender, "code", "request", (System.Net.HttpStatusCode)Code)
      };
      return Task.FromResult(new SendEmailResponse { MessageId = id });
    }
  }
  static EmailAddress ParseAddress(JsonNode node) => node is JsonObject obj
    ? new EmailAddress(obj["address"]!.ToString(), obj["name"]?.ToString())
    : new EmailAddress(node.ToString());
  static EmailAddress[]? ParseAddresses(JsonNode? node) => node?.AsArray().Select(v => ParseAddress(v!)).ToArray();
  static EmailAttachment[]? ParseAttachments(JsonNode? node)
  {
    if (node is not JsonArray arr) return null;
    List<EmailAttachment> items = [];
    foreach (var entry in arr)
    {
      var obj = entry!.AsObject();
      var filename = obj["filename"]!.ToString();
      var kind = obj["contentKind"]!.ToString();
      var ct = obj["contentType"]?.ToString();
      var enc = obj["encoding"]?.ToString();
      var cid = obj["cid"]?.ToString();
      if (kind == "path") items.Add(new EmailAttachment(filename, new FileInfo(obj["path"]!.ToString()), ct, enc, cid));
      else if (kind == "bytes") items.Add(new EmailAttachment(filename, obj["contentData"]!.AsArray().Select(b => (byte)b!.GetValue<int>()).ToArray(), ct, enc, cid));
      else items.Add(new EmailAttachment(filename, obj["contentData"]!.ToString(), ct, enc, cid));
    }
    return items.ToArray();
  }
  static List<(string? FileName, string MimeType, string? ContentId, string? Disposition, byte[] Bytes)> ExtractParts(MimeMessage mime)
  {
    List<(string?, string, string?, string?, byte[])> parts = [];
    foreach (var part in mime.BodyParts.OfType<MimePart>())
    {
      if (part is TextPart && string.IsNullOrEmpty(part.FileName) && string.IsNullOrEmpty(part.ContentId)) continue;
      using var ms = new MemoryStream();
      part.Content?.DecodeTo(ms);
      parts.Add((part.FileName, part.ContentType.MimeType, part.ContentId, part.ContentDisposition?.Disposition, ms.ToArray()));
    }
    return parts.OrderBy(p => p.Item1 ?? p.Item3 ?? "", StringComparer.Ordinal).ToList();
  }
  [Fact]
  public async Task PublishedDeliveryCommands()
  {
    var data = await Data.Value;
    var rows = data["mail"]!.AsArray();
    Assert.Equal(21, rows.Count);
    var sink = new TrackingAnalytics();
    var bonds = new Bonds([]);
    bonds.Bond("analytics", sink);
    var analytics = new AnalyticsApi(bonds);
    using var client = new MailClient();
    var api = new SesTransport(client, "us-east-1", analytics);
    foreach (var item in rows)
    {
      var row = item!;
      client.Code = row["code"]!.GetValue<int>();
      client.CustomId = null;
      client.From = null;
      client.To = null;
      client.Mime = null;
      analytics.ResetBondFailureThrottleForTests();
      sink.Events.Clear();
      var m = row["message"]!;
      var message = new EmailMessage(
        ParseAddress(m["from"]!),
        ParseAddresses(m["to"])!,
        m["subject"]!.ToString(),
        m["text"]!.ToString(),
        m["html"]?.ToString(),
        ParseAddresses(m["cc"]),
        ParseAddresses(m["bcc"]),
        m["replyTo"] is { } rt ? ParseAddress(rt) : null,
        ParseAttachments(m["attachments"]));
      if (row["error"] != null)
      {
        var e = await Assert.ThrowsAsync<SesError>(() => api.SendMail(message));
        Assert.Equal(row["error"]!.ToString(), e.Message);
        Assert.Equal(row["status"]?.GetValue<int>(), e.Status);
        Assert.Equal(row["errorKey"]?.ToString(), e.ErrorKey);
      }
      else Assert.True(JsonNode.DeepEquals(row["result"], JsonSerializer.SerializeToNode(await api.SendMail(message), JsonSerializerOptions.Web)));

      var observedTel = new JsonArray(sink.Events.Select(ev => ev.DeepClone()).ToArray());
      Assert.True(JsonNode.DeepEquals(row["telemetry"], observedTel), $"expected telemetry {row["telemetry"]}, got {observedTel}");

      if (row["blockedFile"]?.GetValue<bool>() == true)
      {
        Assert.Null(client.Mime);
        // Also verify string Path attachment is rejected
        analytics.ResetBondFailureThrottleForTests();
        sink.Events.Clear();
        var pathMsg = message with { Attachments = [EmailAttachment.FromPath("secret.txt", "/etc/hosts")] };
        var pathErr = await Assert.ThrowsAsync<SesError>(() => api.SendMail(pathMsg));
        Assert.Equal(row["error"]!.ToString(), pathErr.Message);
        Assert.Single(sink.Events);
        continue;
      }

      // FromEmailAddress is bare envelope address matching the mailbox address in published npm
      var expectedEnvelopeFrom = MailboxAddress.Parse(row["from"]!.ToString()).Address;
      Assert.Equal(expectedEnvelopeFrom, client.From);
      Assert.Equal(row["to"]!.Deserialize<string[]>(), client.To);
      using var emitted = await MimeMessage.LoadAsync(new MemoryStream(client.Mime!));
      using var published = await MimeMessage.LoadAsync(new MemoryStream(Encoding.UTF8.GetBytes(row["mime"]!.ToString())));
      Assert.Equal(published.From.Mailboxes.Select(b => (b.Name, b.Address)), emitted.From.Mailboxes.Select(b => (b.Name, b.Address)));
      Assert.Equal(published.ReplyTo.Mailboxes.Select(b => (b.Name, b.Address)), emitted.ReplyTo.Mailboxes.Select(b => (b.Name, b.Address)));
      Assert.Equal(published.TextBody?.TrimEnd(), emitted.TextBody?.TrimEnd());
      Assert.Equal(published.HtmlBody?.TrimEnd(), emitted.HtmlBody?.TrimEnd());
      Assert.Equal(published.Subject, emitted.Subject);
      Assert.Empty(emitted.Bcc);
      var expParts = ExtractParts(published);
      var obsParts = ExtractParts(emitted);
      Assert.Equal(expParts.Count, obsParts.Count);
      for (int i = 0; i < expParts.Count; i++)
      {
        Assert.Equal(expParts[i].FileName, obsParts[i].FileName);
        Assert.Equal(expParts[i].MimeType, obsParts[i].MimeType);
        Assert.Equal(expParts[i].ContentId, obsParts[i].ContentId);
        Assert.Equal(expParts[i].Disposition, obsParts[i].Disposition);
        Assert.Equal(expParts[i].Bytes, obsParts[i].Bytes);
      }
    }

    // Non-us-east-1 region (eu-west-1 -> @eu-west-1.amazonses.com) + AWS_SES_REGION/AWS_SES_ENDPOINT/proxy config
    var euRow = data["sesRegions"]!.AsArray()[0]!;
    client.CustomId = "eu-msg";
    var euApi = new SesTransport(client, euRow["region"]!.ToString(), analytics);
    analytics.ResetBondFailureThrottleForTests();
    sink.Events.Clear();
    var euResult = await euApi.SendMail(new EmailMessage(new("eu@example.invalid", "EU Sender"), ["to@example.invalid"], "EU", "Hello EU"));
    Assert.True(JsonNode.DeepEquals(euRow["result"], JsonSerializer.SerializeToNode(euResult, JsonSerializerOptions.Web)));
    Assert.Equal("eu@example.invalid", client.From);
    Assert.Empty(sink.Events);

    static IConfiguration Cfg(Dictionary<string, string?> map) => new ConfigurationBuilder().AddInMemoryCollection(map).Build();
    var defaultCfg = AwsRegistration.CreateClientConfig<AmazonSimpleEmailServiceV2Config>(Cfg([]), "SES");
    Assert.Equal(RegionEndpoint.USEast1, defaultCfg.RegionEndpoint);
    Assert.Null(defaultCfg.GetWebProxy());

    var euCfg = AwsRegistration.CreateClientConfig<AmazonSimpleEmailServiceV2Config>(Cfg(new()
    {
      ["AWS_SES_REGION"] = "eu-west-1",
      ["AWS_SES_ENDPOINT"] = "http://127.0.0.1:4566"
    }), "SES");
    Assert.Equal("http://127.0.0.1:4566", euCfg.ServiceURL?.TrimEnd('/'));
    Assert.Equal("eu-west-1", euCfg.AuthenticationRegion);
    Assert.Null(euCfg.GetWebProxy());

    var httpsProxyCfg = AwsRegistration.CreateClientConfig<AmazonSimpleEmailServiceV2Config>(Cfg(new()
    {
      ["AWS_SES_REGION"] = "eu-west-1",
      ["HTTPS_PROXY"] = "http://proxy.internal:3128"
    }), "SES");
    Assert.Equal(new Uri("http://proxy.internal:3128"), (httpsProxyCfg.GetWebProxy() as System.Net.WebProxy)?.Address);

    var bypassedCfg = AwsRegistration.CreateClientConfig<AmazonSimpleEmailServiceV2Config>(Cfg(new()
    {
      ["AWS_SES_REGION"] = "eu-west-1",
      ["HTTPS_PROXY"] = "http://proxy.internal:3128",
      ["NO_PROXY"] = "email.eu-west-1.amazonaws.com"
    }), "SES");
    Assert.Null(bypassedCfg.GetWebProxy());

    var httpEndpointProxyCfg = AwsRegistration.CreateClientConfig<AmazonSimpleEmailServiceV2Config>(Cfg(new()
    {
      ["AWS_SES_ENDPOINT"] = "http://localstack.internal:4566",
      ["HTTP_PROXY"] = "http://proxy.internal:3128"
    }), "SES");
    Assert.Equal(new Uri("http://proxy.internal:3128"), (httpEndpointProxyCfg.GetWebProxy() as System.Net.WebProxy)?.Address);

    var httpEndpointBypassCfg = AwsRegistration.CreateClientConfig<AmazonSimpleEmailServiceV2Config>(Cfg(new()
    {
      ["AWS_SES_ENDPOINT"] = "http://localstack.internal:4566",
      ["HTTP_PROXY"] = "http://proxy.internal:3128",
      ["NO_PROXY"] = "localstack.internal"
    }), "SES");
    Assert.Null(httpEndpointBypassCfg.GetWebProxy());
  }
}
