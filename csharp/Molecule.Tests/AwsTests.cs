using Amazon;
using Amazon.Runtime;
using Amazon.Translate;
using Amazon.Translate.Model;
using Amazon.Textract;
using Amazon.Textract.Model;
using Amazon.SimpleEmailV2;
using Amazon.SimpleEmailV2.Model;
using Molecule.Core;
using Molecule.Api;
using System.Text.Json;
using System.Text.Json.Nodes;
using MimeKit;

namespace Molecule.Tests;

public class AwsTests
{
  static readonly Lazy<Task<JsonNode>> Data = new(async () => JsonNode.Parse(await Published.Run("aws.mjs"))!);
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
    public string? From;
    public List<string>? To;
    public byte[]? Mime;
    public MailClient() : base(new AnonymousAWSCredentials(), RegionEndpoint.USEast1) { }
    public override Task<SendEmailResponse> SendEmailAsync(SendEmailRequest request, CancellationToken cancel = default)
    {
      From = request.FromEmailAddress; To = request.Destination.ToAddresses; Mime = request.Content.Raw.Data.ToArray();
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
  [Fact]
  public async Task PublishedDeliveryCommands()
  {
    var rows = (await Data.Value)["mail"]!.AsArray();
    Assert.Equal(20, rows.Count);
    using var client = new MailClient();
    var api = new SesTransport(client);
    foreach (var item in rows)
    {
      var row = item!;
      client.Code = row["code"]!.GetValue<int>();
      client.Mime = null;
      var m = row["message"]!;
      EmailAddress[]? Addresses(string key) => m[key]?.AsArray().Select(v => new EmailAddress(v!.ToString())).ToArray();
      var message = new EmailMessage(m["from"]!.ToString(), Addresses("to")!, m["subject"]!.ToString(), m["text"]!.ToString(), m["html"]?.ToString(), Addresses("cc"), Addresses("bcc"));
      if (row["error"] != null)
      {
        var e = await Assert.ThrowsAsync<SesError>(() => api.SendMail(message));
        Assert.Equal(row["error"]!.ToString(), e.Message);
        Assert.Equal(row["status"]?.GetValue<int>(), e.Status);
        Assert.Equal(row["errorKey"]?.ToString(), e.ErrorKey);
      }
      else Assert.True(JsonNode.DeepEquals(row["result"], JsonSerializer.SerializeToNode(await api.SendMail(message), JsonSerializerOptions.Web)));
      Assert.Equal(row["from"]!.ToString(), client.From);
      Assert.Equal(row["to"]!.Deserialize<string[]>(), client.To);
      using var emitted = await MimeMessage.LoadAsync(new MemoryStream(client.Mime!));
      using var published = await MimeMessage.LoadAsync(new MemoryStream(System.Text.Encoding.UTF8.GetBytes(row["mime"]!.ToString())));
      Assert.Equal(published.TextBody?.TrimEnd(), emitted.TextBody?.TrimEnd());
      Assert.Equal(published.HtmlBody?.TrimEnd(), emitted.HtmlBody?.TrimEnd());
      Assert.Equal(published.Subject, emitted.Subject);
      Assert.Empty(emitted.Bcc);
    }
  }
}
