using MailKit.Net.Smtp;
using MimeKit;
using Molecule.Api;
using Molecule.Core;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SmtpTests
{
  private sealed class FakeTransport(Func<Task> verify, Func<MimeMessage, MailboxAddress, MailboxAddress[], Task<EmailSendResult>> send, Action? close = null) : ISmtpTransport
  {
    public int CloseCalls { get; private set; }
    public Task VerifyAsync(CancellationToken cancel = default) => verify();
    public Task<EmailSendResult> SendMailAsync(MimeMessage message, MailboxAddress sender, MailboxAddress[] recipients, CancellationToken cancel = default) => send(message, sender, recipients);
    public void Close() { CloseCalls++; close?.Invoke(); }
  }

  private static Exception WithCode(string message, string code)
  {
    var ex = new Exception(message);
    ex.Data["code"] = code;
    return ex;
  }

  [Fact]
  public async Task PublishedMailpitDelivery()
  {
    var subject = "mail-" + Guid.NewGuid().ToString("N");
    var tempDir = Directory.CreateTempSubdirectory().FullName;
    try
    {
      var diskFile = Path.Combine(tempDir, "disk.txt");
      await File.WriteAllTextAsync(diskFile, "hello-from-disk");
      var expected = JsonNode.Parse(await Published.Run("smtp.mjs", JsonSerializer.Serialize(new { subject, filePath = diskFile })))!;
      var port = int.Parse(Environment.GetEnvironmentVariable("MOLECULE_TEST_SMTP_PORT")!);
      var config = new SmtpConfig("127.0.0.1", port);
      SmtpConfig[] configs =
      [
        config,
        config with { Secure = true, Auth = new("fixture", "sample") },
        config with { RequireTLS = true, Auth = new("fixture", AccessToken: "sample"), SocketTimeoutMs = 1234 },
        config with { Auth = new("fixture", Pass: "") },
        config with { Auth = new("fixture", AccessToken: "") }
      ];
      var options = JsonSerializer.SerializeToNode(configs.Select(SmtpSession.BuildTransportOptions));
      Assert.True(JsonNode.DeepEquals(expected["options"], options), $"options expected {expected["options"]} got {options}");

      var errors = new JsonArray();
      void Add(SmtpError error) => errors.Add(new JsonObject
      {
        ["code"] = error.Code,
        ["message"] = error.Message,
        ["responseCode"] = error.ResponseCode
      });

      foreach (var item in new SmtpConfig?[]
      {
        null,
        config with { Host = "" },
        config with { Port = 0 },
        config with { Port = -1 },
        config with { Auth = new(null!, "x") },
        config with { Auth = new("a") }
      })
        Add(Assert.Throws<SmtpError>(() => SmtpSession.ConnectSmtp(item)));

      foreach (var auth in new SmtpAuth[] { new("fixture", Pass: ""), new("fixture", AccessToken: "") })
      {
        using var emptyClient = SmtpSession.ConnectSmtp(
          config with { Auth = auth },
          new SmtpInternals(_ => new FakeTransport(
            () => Task.FromException(new Exception("plain failure")),
            (_, _, _) => Task.FromResult(new EmailSendResult(["a@test"], [], "<empty>", "250 OK")))));
        Add(await Assert.ThrowsAsync<SmtpError>(() => emptyClient.Verify()));
      }

      using var smtp = SmtpSession.ConnectSmtp(config);
      await smtp.Verify();
      var message = new EmailMessage(
        new("from@example.test", "Sender"),
        ["a@example.test", "b@example.test"],
        subject,
        "Hi café",
        "<b>Hi</b>",
        ["c@example.test"],
        ["d@example.test"],
        "e@example.test",
        [
          new("bytes.bin", new byte[] { 0, 1, 255 }, "application/octet-stream"),
          EmailAttachment.FromPath("from-disk.txt", diskFile, "text/plain")
        ],
        MultiHeaders: new Dictionary<string, string[]> { { "X-Test", ["fixture"] }, { "X-Multi", ["first", "second"] } });
      var sent = await smtp.SendMail(message);
      Assert.NotEmpty(sent.MessageId!);
      Assert.NotEmpty(sent.Response!);
      Assert.Equal(expected["accepted"]!.Deserialize<string[]>(), sent.Accepted);
      Assert.Equal(expected["rejected"]!.Deserialize<string[]>(), sent.Rejected);
      smtp.Disconnect(); smtp.Disconnect();
      Add(await Assert.ThrowsAsync<SmtpError>(() => smtp.Verify()));
      Add(await Assert.ThrowsAsync<SmtpError>(() => smtp.SendMail(message)));

      var probeMsg = new EmailMessage("from@example.test", ["ok@example.test"], "probe", "body");
      Exception[] verifyErrors =
      [
        new Exception("test sample c2FtcGxl"),
        WithCode("connect ECONNREFUSED", "ECONNECTION"),
        new TimeoutException("greeting timed out"),
        new Exception("STARTTLS is required"),
        new SmtpCommandException(SmtpErrorCode.UnexpectedStatusCode, (SmtpStatusCode)530, "auth 530")
      ];
      int vi = 0;
      Exception[] sendErrors =
      [
        new SmtpCommandException(SmtpErrorCode.UnexpectedStatusCode, (SmtpStatusCode)535, "secret"),
        new SmtpCommandException(SmtpErrorCode.UnexpectedStatusCode, (SmtpStatusCode)550, "mailbox unavailable sample")
      ];
      int si = 0;
      var fakePassTransport = new FakeTransport(
        () => Task.FromException(verifyErrors[vi++]),
        (_, _, _) => si < sendErrors.Length
          ? Task.FromException<EmailSendResult>(sendErrors[si++])
          : Task.FromResult(new EmailSendResult(
              ["ok@example.test"],
              ["bad1@example.test", "bad2@example.test"],
              "<fake-1>",
              "250 OK sample " + Convert.ToBase64String(Encoding.UTF8.GetBytes("\0abc\0sample")))));
      using var fakePass = SmtpSession.ConnectSmtp(config with { Auth = new("abc", "sample") }, new SmtpInternals(_ => fakePassTransport));
      for (int i = 0; i < 5; i++) Add(await Assert.ThrowsAsync<SmtpError>(() => fakePass.Verify()));
      for (int i = 0; i < 2; i++) Add(await Assert.ThrowsAsync<SmtpError>(() => fakePass.SendMail(probeMsg)));
      var fakeSendPass = await fakePass.SendMail(probeMsg);
      fakePass.Disconnect();
      fakePass.Disconnect();
      Assert.Equal(1, fakePassTransport.CloseCalls);

      // Also confirm SocketException maps to connection-failed via Verify
      using var sockSession = SmtpSession.ConnectSmtp(config, new SmtpInternals(_ => new FakeTransport(
        () => Task.FromException(new SocketException((int)SocketError.ConnectionRefused)),
        (_, _, _) => Task.FromResult(new EmailSendResult([], [], "", "")))));
      Assert.Equal("connection-failed", (await Assert.ThrowsAsync<SmtpError>(() => sockSession.Verify())).Code);

      const string oauthToken = "ya29.secret-token";
      var xoauth2 = Convert.ToBase64String(Encoding.UTF8.GetBytes($"user=me@example.test\u0001auth=Bearer {oauthToken}\u0001\u0001"));
      using var fakeOAuth = SmtpSession.ConnectSmtp(
        config with { Auth = new("me@example.test", AccessToken: oauthToken) },
        new SmtpInternals(_ => new FakeTransport(
          () => Task.FromException(new Exception($"failed {oauthToken} {Convert.ToBase64String(Encoding.UTF8.GetBytes(oauthToken))} {xoauth2}")),
          (_, _, _) => Task.FromResult(new EmailSendResult(["ok@example.test"], [], "<oauth-1>", $"250 accepted {oauthToken} {xoauth2}")))));
      Add(await Assert.ThrowsAsync<SmtpError>(() => fakeOAuth.Verify()));
      var fakeSendOAuth = await fakeOAuth.SendMail(probeMsg);

      using var fakeMarker = SmtpSession.ConnectSmtp(
        config with { Auth = new("u", "ED") },
        new SmtpInternals(_ => new FakeTransport(
          () => Task.FromException(new Exception("fail ED here")),
          (_, _, _) => Task.FromResult(new EmailSendResult([], [], "<m>", "250 ED ok")))));
      Add(await Assert.ThrowsAsync<SmtpError>(() => fakeMarker.Verify()));
      var fakeSendMarker = await fakeMarker.SendMail(probeMsg);

      Assert.True(JsonNode.DeepEquals(expected["errors"], errors), $"expected {expected["errors"]}, got {errors}");
      var fakeResults = JsonSerializer.SerializeToNode(new[] { fakeSendPass, fakeSendOAuth, fakeSendMarker }, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(expected["fakeResults"], fakeResults), $"expected {expected["fakeResults"]}, got {fakeResults}");

      using var client = new HttpClient { BaseAddress = new Uri(Environment.GetEnvironmentVariable("MOLECULE_TEST_MAILPIT")!) };
      var messages = await client.GetFromJsonAsync<JsonElement>("api/v1/messages");
      var delivered = messages.GetProperty("messages").EnumerateArray().Where(m => m.GetProperty("Subject").GetString() == subject).ToArray();
      Assert.Equal(2, delivered.Length);
      List<JsonNode> copies = [];
      foreach (var row in delivered)
      {
        var path = "api/v1/message/" + row.GetProperty("ID").GetString();
        var data = (await client.GetFromJsonAsync<JsonNode>(path))!;
        var attachments = data["Attachments"]!.AsArray().OrderBy(a => a!["FileName"]!.ToString(), StringComparer.Ordinal).ToArray();
        Assert.Equal(2, attachments.Length);
        Assert.Equal("bytes.bin", attachments[0]!["FileName"]!.ToString());
        Assert.Equal(new byte[] { 0, 1, 255 }, await client.GetByteArrayAsync(path + "/part/" + attachments[0]!["PartID"]));
        Assert.Equal("from-disk.txt", attachments[1]!["FileName"]!.ToString());
        Assert.Equal("hello-from-disk", await client.GetStringAsync(path + "/part/" + attachments[1]!["PartID"]));
        var raw = await client.GetStringAsync(path + "/raw");
        Assert.Contains("X-Test: fixture", raw, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("X-Multi: first", raw, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("X-Multi: second", raw, StringComparison.OrdinalIgnoreCase);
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
    finally { Directory.Delete(tempDir, true); }
  }
}
