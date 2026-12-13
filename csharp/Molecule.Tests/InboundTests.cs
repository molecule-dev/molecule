using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Tests;

public class InboundTests
{
  private sealed class Outbox : IEmailTransport
  {
    public JsonNode? Message;
    public Task SendAsync(Mail mail, CancellationToken cancel = default) => throw new NotSupportedException();
    public Task<EmailSendResult> SendMail(EmailMessage mail)
    {
      Message = JsonSerializer.SerializeToNode(new { from = mail.From.Address, to = mail.To.Single().Address, subject = mail.Subject, text = mail.Text, html = mail.Html, headers = mail.Headers, attachments = mail.Attachments?.Select(a => new { filename = a.Filename, contentType = a.ContentType, cid = a.Cid, content = new { type = "Buffer", data = ((byte[])a.Content).Select(b => (int)b).ToArray() } }) }, new JsonSerializerOptions { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull });
      return Task.FromResult(new EmailSendResult([], [], "reply-id"));
    }
  }
  [Fact]
  public async Task PublishedMailgunInbound()
  {
    var key = Guid.NewGuid().ToString();
    var expected = JsonNode.Parse(await Published.Run("inbound-mailgun.mjs", key))!;
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["injected:0"] = "@molecule/api-emails-inbound-mailgun", ["MAILGUN_WEBHOOK_SIGNING_KEY"] = key }).Build();
    using var services = new ServiceCollection().AddSingleton<TimeProvider>(new TotpTests.Clock()).AddMolecule().AddProviders(config).BuildServiceProvider();
    var api = services.GetRequiredService<InboundEmails>();
    var outbox = new Outbox();
    services.GetRequiredService<Emails>().SetTransport(outbox);
    var headers = JsonSerializer.SerializeToElement(new { });
    Assert.Equal(expected["supportsReply"]!.GetValue<bool>(), api.SupportsReply());
    Assert.Equal(25, expected["signatures"]!.AsArray().Count);
    foreach (var entry in expected["signatures"]!.AsArray()) Assert.Equal(entry![1]!.GetValue<bool>(), await api.VerifySignature(headers, entry[0]!.ToString()));
    Assert.Equal(8, expected["cases"]!.AsArray().Count);
    foreach (var entry in expected["cases"]!.AsArray())
    {
      var row = entry!;
      var email = await api.ParseWebhookPayload(headers, row["body"]!.ToString());
      Assert.True(JsonElement.DeepEquals(row["email"]!.Deserialize<JsonElement>(), email), $"expected {row["email"]} got {email}");
      outbox.Message = null;
      var observed = new JsonObject();
      try { observed["result"] = JsonSerializer.SerializeToNode(await api.ReplyTo(email, row["reply"]!.Deserialize<JsonElement>())); }
      catch (InvalidOperationException e) { observed["error"] = e.Message; }
      Assert.True(JsonNode.DeepEquals(row["outcome"], observed), $"expected {row["outcome"]} got {observed}");
      Assert.True(JsonNode.DeepEquals(row["message"], outbox.Message), $"expected {row["message"]} got {outbox.Message}");
    }
  }
}
