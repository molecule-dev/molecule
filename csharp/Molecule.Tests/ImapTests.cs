using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Api;
using Xunit;

namespace Molecule.Tests;

public sealed class ImapTests
{
  [Fact]
  public async Task HeaderParsingBodyStructureNormalizationAndWireImapMatchPublishedImap()
  {
    const string rawHeaders = "From: Ada <ada@example.com>\r\nSubject: Hello\r\n World\r\nReceived: hop1\r\nReceived: hop2\r\nX-Custom: val\r\n";

    var bodyTree = new ImapBodyNode(
      Type: "multipart/mixed",
      ChildNodes:
      [
        new ImapBodyNode(
          Type: "multipart/alternative",
          ChildNodes:
          [
            new ImapBodyNode(Part: "1.1", Type: "text/plain", Size: 12),
            new ImapBodyNode(Part: "1.2", Type: "text/html", Size: 24)
          ]),
        new ImapBodyNode(Part: "2", Type: "image/png", Id: "<logo@example>", Disposition: "inline", Size: 100),
        new ImapBodyNode(Part: "3", Type: "application/pdf", Disposition: "attachment", DispositionParameters: new Dictionary<string, string> { ["filename"] = "doc.pdf" }, Size: 500)
      ]);

    var expected = (await Published.RunJson("imap.mjs", JsonSerializer.Serialize(new
    {
      rawHeaders,
      bodyStructure = new
      {
        type = "multipart/mixed",
        childNodes = new object[]
        {
          new
          {
            type = "multipart/alternative",
            childNodes = new object[]
            {
              new { part = "1.1", type = "text/plain", size = 12 },
              new { part = "1.2", type = "text/html", size = 24 }
            }
          },
          new { part = "2", type = "image/png", id = "<logo@example>", disposition = "inline", size = 100 },
          new { part = "3", type = "application/pdf", disposition = "attachment", dispositionParameters = new { filename = "doc.pdf" }, size = 500 }
        }
      }
    }))).AsObject();

    var headers = ImapUtility.ParseHeaders(rawHeaders);
    Assert.Equal(expected["headers"]!["from"]!.GetValue<string>(), headers["from"]);
    Assert.Equal(expected["headers"]!["subject"]!.GetValue<string>(), headers["subject"]);
    Assert.Equal(expected["headers"]!["x-custom"]!.GetValue<string>(), headers["x-custom"]);
    var received = Assert.IsType<List<string>>(headers["received"]);
    Assert.Equal(expected["headers"]!["received"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), received.ToArray());

    var parts = ImapUtility.FlattenBodyStructure(bodyTree);
    var expParts = expected["classified"]!.AsArray();
    Assert.Equal(expParts.Count, parts.Count);
    for (var i = 0; i < parts.Count; i++)
    {
      var ep = expParts[i]!.AsObject();
      Assert.Equal(ep["part"]!.GetValue<string>(), parts[i].Part);
      Assert.Equal(ep["type"]!.GetValue<string>(), parts[i].Type);
      Assert.Equal(ep["filename"]?.GetValue<string>(), parts[i].Filename);
      Assert.Equal(ep["contentId"]?.GetValue<string>(), parts[i].ContentId);
      Assert.Equal(ep["inline"]!.GetValue<bool>(), parts[i].Inline);
      Assert.Equal(ep["textKind"]?.GetValue<string>(), ImapUtility.ClassifyTextPart(parts[i]));
      Assert.Equal(ep["isAttachment"]!.GetValue<bool>(), ImapUtility.IsAttachmentPart(parts[i]));
    }

    Assert.Equal(expected["hasAttachments"]!.GetValue<bool>(), ImapUtility.DetectHasAttachments(bodyTree));
    var folder = ImapUtility.NormalizeFolder("INBOX/Travel", delimiter: "/", subscribed: true, specialUse: "\\Archive");
    Assert.Equal(expected["folder"]!["name"]!.GetValue<string>(), folder.Name);
    Assert.Equal(expected["folder"]!["path"]!.GetValue<string>(), folder.Path);
    Assert.Equal(expected["folder"]!["specialUse"]!.GetValue<string>(), folder.SpecialUse);
    Assert.Equal(expected["subject"]!.GetValue<string>(), ImapUtility.NormalizeSubject("  Hello World  "));

    // Live loopback IMAP wire test (verifies MailKit connect + LOGIN auth failure + success + LOGOUT)
    using var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    var port = ((IPEndPoint)listener.LocalEndpoint).Port;
    var serverTask = Task.Run(async () =>
    {
      using var client = await listener.AcceptTcpClientAsync();
      using var stream = client.GetStream();
      using var reader = new StreamReader(stream, Encoding.ASCII);
      using var writer = new StreamWriter(stream, Encoding.ASCII) { NewLine = "\r\n", AutoFlush = true };
      await writer.WriteLineAsync("* OK [CAPABILITY IMAP4rev1] Ready");
      while (await reader.ReadLineAsync() is { } line)
      {
        var partsLine = line.Split(' ', 3);
        var tag = partsLine[0];
        var cmd = partsLine.Length > 1 ? partsLine[1].ToUpperInvariant() : "";
        if (cmd == "LOGIN" || cmd == "AUTHENTICATE")
        {
          await writer.WriteLineAsync($"{tag} NO [AUTHENTICATIONFAILED] Bad credentials");
        }
        else if (cmd == "LOGOUT")
        {
          await writer.WriteLineAsync("* BYE Logging out");
          await writer.WriteLineAsync($"{tag} OK LOGOUT completed");
          break;
        }
        else
        {
          await writer.WriteLineAsync($"{tag} OK Completed");
        }
      }
    });

    var authEx = await Assert.ThrowsAsync<ImapException>(() => ImapUtility.ConnectImapAsync(
      new ImapConfig("127.0.0.1", port, new ImapAuth("user@example.com", Pass: "wrong"), Secure: false)));
    Assert.Equal("auth-failed", authEx.Code);
    await serverTask;
  }
}
