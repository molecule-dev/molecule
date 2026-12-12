using MailKit.Net.Smtp;
using Molecule.Api;
using Molecule.Core;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SmtpTests
{
  [Fact]
  public async Task PublishedMailpitDelivery()
  {
    var subject = "mail-" + Guid.NewGuid().ToString("N");
    var expected = JsonNode.Parse(await Published.Run("smtp.mjs", subject))!;
    var port = int.Parse(Environment.GetEnvironmentVariable("MOLECULE_TEST_SMTP_PORT")!);
    var config = new SmtpConfig("127.0.0.1", port);
    SmtpConfig[] configs = [config, config with { Secure = true, Auth = new("fixture", "sample") }, config with { RequireTLS = true, Auth = new("fixture", AccessToken: "sample"), SocketTimeoutMs = 1234 }];
    var options = JsonSerializer.SerializeToNode(configs.Select(SmtpSession.BuildTransportOptions));
    Assert.True(JsonNode.DeepEquals(expected["options"], options));
    List<string[]> errors = [];
    void Add(SmtpError error) => errors.Add([error.Code, error.Message]);
    foreach (var item in new SmtpConfig?[] { null, config with { Host = "" }, config with { Port = 0 }, config with { Auth = new("a") } })
      Add(Assert.Throws<SmtpError>(() => SmtpSession.ConnectSmtp(item)));
    using var smtp = SmtpSession.ConnectSmtp(config);
    await smtp.Verify();
    var message = new EmailMessage(new("from@example.test", "Sender"), ["a@example.test", "b@example.test"], subject, "Hi café", "<b>Hi</b>", ["c@example.test"], ["d@example.test"], "e@example.test", [new("bytes.bin", new byte[] { 0, 1, 255 }, "application/octet-stream")]);
    var sent = await smtp.SendMail(message, new Dictionary<string, string[]> { { "X-Test", ["fixture"] } });
    Assert.NotEmpty(sent.MessageId!);
    Assert.NotEmpty(sent.Response!);
    Assert.Equal(expected["accepted"]!.Deserialize<string[]>(), sent.Accepted);
    Assert.Equal(expected["rejected"]!.Deserialize<string[]>(), sent.Rejected);
    smtp.Disconnect(); smtp.Disconnect();
    Add(await Assert.ThrowsAsync<SmtpError>(() => smtp.Verify()));
    Add(await Assert.ThrowsAsync<SmtpError>(() => smtp.SendMail(message)));
    using var fixture = SmtpSession.ConnectSmtp(config with { Auth = new("abc", "sample") });
    Add(fixture.NormalizeError(new Exception("test sample c2FtcGxl"), "connection-failed"));
    Add(fixture.NormalizeError(new SmtpCommandException(SmtpErrorCode.UnexpectedStatusCode, (SmtpStatusCode)535, "secret"), "send-failed"));
    Assert.True(JsonNode.DeepEquals(expected["errors"], JsonSerializer.SerializeToNode(errors)), JsonSerializer.Serialize(errors));
    using var client = new HttpClient { BaseAddress = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_MAILPIT")!) };
    var messages = await client.GetFromJsonAsync<JsonElement>("api/v1/messages");
    var delivered = messages.GetProperty("messages").EnumerateArray().Where(m => m.GetProperty("Subject").GetString() == subject).ToArray();
    Assert.Equal(2, delivered.Length);
    List<JsonNode> copies = [];
    foreach (var row in delivered)
    {
      var path = "api/v1/message/" + row.GetProperty("ID").GetString();
      var data = (await client.GetFromJsonAsync<JsonNode>(path))!;
      var attachment = Assert.Single(data["Attachments"]!.AsArray())!;
      Assert.Equal("bytes.bin", attachment["FileName"]!.ToString());
      Assert.Equal(new byte[] { 0, 1, 255 }, await client.GetByteArrayAsync(path + "/part/" + attachment["PartID"]));
      var raw = await client.GetStringAsync(path + "/raw");
      Assert.Contains("X-Test: fixture", raw, StringComparison.OrdinalIgnoreCase);
      // Mailpit prepends envelope-only recipients before its own Return-Path and Received headers.
      var boundary = raw.IndexOf("Received:", StringComparison.OrdinalIgnoreCase);
      Assert.True(boundary >= 0);
      Assert.Contains("Bcc: d@example.test", raw[..boundary], StringComparison.OrdinalIgnoreCase);
      Assert.DoesNotContain("Bcc:", raw[boundary..], StringComparison.OrdinalIgnoreCase);
      var copy = new JsonObject();
      foreach (var key in new[] { "From", "To", "Cc", "ReplyTo", "Subject" }) copy[key] = data[key]?.DeepClone();
      foreach (var key in new[] { "Text", "HTML" }) copy[key] = data[key]?.ToString().TrimEnd('\r', '\n');
      copies.Add(copy);
    }
    Assert.True(JsonNode.DeepEquals(copies[0], copies[1]), $"{copies[0]} versus {copies[1]}");
  }
}
