using MimeKit;
using Molecule.Api;
using Molecule.Core;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SendmailTests
{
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

  private static EmailAddress ParseAddress(JsonNode node) => node is JsonObject obj
    ? new EmailAddress(obj["address"]!.ToString(), obj["name"]?.ToString())
    : new EmailAddress(node.ToString());

  private static EmailAddress[]? ParseAddresses(JsonNode? node) =>
    node?.AsArray().Select(v => ParseAddress(v!)).ToArray();

  private static EmailAttachment[]? ParseAttachments(JsonNode? node, List<IDisposable> disposables, bool useFileInfo = false)
  {
    if (node is not JsonArray arr) return null;
    List<EmailAttachment> items = [];
    foreach (var entry in arr)
    {
      var obj = entry!.AsObject();
      var filename = obj["filename"]!.ToString();
      var kind = obj["contentKind"]!.ToString();
      var contentType = obj["contentType"]?.ToString();
      var encoding = obj["encoding"]?.ToString();
      var cid = obj["cid"]?.ToString();
      if (kind == "path")
      {
        var p = obj["path"]!.ToString();
        items.Add(useFileInfo
          ? new EmailAttachment(filename, new FileInfo(p), contentType, encoding, cid)
          : EmailAttachment.FromPath(filename, p, contentType, cid));
      }
      else if (kind == "bytes")
      {
        var bytes = obj["contentData"]!.AsArray().Select(b => (byte)b!.GetValue<int>()).ToArray();
        items.Add(new EmailAttachment(filename, bytes, contentType, encoding, cid));
      }
      else if (kind == "stream")
      {
        var ms = new MemoryStream(Encoding.UTF8.GetBytes(obj["contentData"]!.ToString()));
        disposables.Add(ms);
        items.Add(new EmailAttachment(filename, ms, contentType, encoding, cid));
      }
      else
      {
        items.Add(new EmailAttachment(filename, obj["contentData"]!.ToString(), contentType, encoding, cid));
      }
    }
    return items.ToArray();
  }

  private static List<(string? FileName, string MimeType, string? ContentId, string? Disposition, byte[] Bytes)> ExtractParts(MimeMessage mime)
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
  public async Task PublishedMailSink()
  {
    var directory = Directory.CreateTempSubdirectory().FullName;
    try
    {
      var rows = JsonNode.Parse(await Published.Run("sendmail.mjs", JsonSerializer.Serialize(new { directory })))!.AsArray();
      Assert.Equal(13, rows.Count);
      var path = Path.Combine(directory, "sink");
      var sink = new TrackingAnalytics();
      var bonds = new Bonds([]);
      bonds.Bond("analytics", sink);
      var analytics = new AnalyticsApi(bonds);

      foreach (var item in rows)
      {
        var row = item!;
        var kind = row["kind"]!.ToString();
        var m = row["message"]!;
        List<IDisposable> disposables = [];
        try
        {
          var message = new EmailMessage(
            ParseAddress(m["from"]!),
            ParseAddresses(m["to"])!,
            m["subject"]!.ToString(),
            m["text"]!.ToString(),
            m["html"]?.ToString(),
            ParseAddresses(m["cc"]),
            ParseAddresses(m["bcc"]),
            m["replyTo"] is { } rt ? ParseAddress(rt) : null,
            ParseAttachments(m["attachments"], disposables, useFileInfo: true),
            Headers: m["headers"]?.Deserialize<Dictionary<string, string>>());

          foreach (var f in new[] { path, path + ".args", path + ".eml" }) File.Delete(f);
          if (kind.StartsWith("exit:", StringComparison.Ordinal) || kind == "blocked-file")
          {
            var code = kind == "blocked-file" ? 0 : int.Parse(kind[5..]);
            await File.WriteAllTextAsync(path, "#!/bin/sh\nprintf \"%s\\n\" \"$@\" > \"$0.args\"\ncat > \"$0.eml\"\nexit " + code + "\n");
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
          }
          else if (kind == "signal:TERM")
          {
            await File.WriteAllTextAsync(path, "#!/bin/sh\nprintf \"%s\\n\" \"$@\" > \"$0.args\"\nkill -TERM $$\n");
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
          }
          else if (kind == "pipe")
          {
            await File.WriteAllTextAsync(path, "#!/bin/sh\nexec 0<&-\nexit 0\n");
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
          }
          else if (kind == "eacces")
          {
            await File.WriteAllTextAsync(path, "#!/bin/sh\nexit 0\n");
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
          }

          var api = new Sendmail(path, analytics);
          analytics.ResetBondFailureThrottleForTests();
          sink.Events.Clear();

          if (row["error"] != null)
          {
            var ex = await Assert.ThrowsAnyAsync<InvalidOperationException>(() => api.SendMail(message));
            Assert.Equal(row["error"]!.ToString(), ex.Message);
            if (row["errorCode"] is { } expectedCode)
            {
              var startEx = Assert.IsType<SendmailStartException>(ex);
              Assert.Equal(expectedCode.ToString(), startEx.Code);
            }
          }
          else
          {
            var result = await api.SendMail(message);
            var expected = row["result"]!;
            Assert.Equal(expected["accepted"]!.Deserialize<string[]>(), result.Accepted);
            Assert.Equal(expected["rejected"]!.Deserialize<string[]>(), result.Rejected);
            Assert.Equal(expected["response"]!.ToString(), result.Response);
            using var emitted = await MimeMessage.LoadAsync(path + ".eml");
            using var stream = new MemoryStream(Encoding.UTF8.GetBytes(row["mime"]!.ToString()));
            using var published = await MimeMessage.LoadAsync(stream);
            Assert.Equal("<" + emitted.MessageId + ">", result.MessageId);
            Assert.Equal("<" + published.MessageId + ">", expected["messageId"]!.ToString());
            Assert.Equal(published.From.Mailboxes.Select(b => (b.Name, b.Address)), emitted.From.Mailboxes.Select(b => (b.Name, b.Address)));
            Assert.Equal(published.To.Mailboxes.Select(b => (b.Name, b.Address)), emitted.To.Mailboxes.Select(b => (b.Name, b.Address)));
            Assert.Equal(published.ReplyTo.Mailboxes.Select(b => (b.Name, b.Address)), emitted.ReplyTo.Mailboxes.Select(b => (b.Name, b.Address)));
            Assert.Equal(published.TextBody?.TrimEnd(), emitted.TextBody?.TrimEnd());
            Assert.Equal(published.HtmlBody?.TrimEnd(), emitted.HtmlBody?.TrimEnd());
            Assert.Equal(published.Headers["X-Receipt"], emitted.Headers["X-Receipt"]);
            Assert.Equal(published.Subject, emitted.Subject);
            Assert.Empty(emitted.Bcc);
            var expectedParts = ExtractParts(published);
            var emittedParts = ExtractParts(emitted);
            Assert.Equal(expectedParts.Count, emittedParts.Count);
            for (int i = 0; i < expectedParts.Count; i++)
            {
              Assert.Equal(expectedParts[i].FileName, emittedParts[i].FileName);
              Assert.Equal(expectedParts[i].MimeType, emittedParts[i].MimeType);
              Assert.Equal(expectedParts[i].ContentId, emittedParts[i].ContentId);
              Assert.Equal(expectedParts[i].Disposition, emittedParts[i].Disposition);
              Assert.Equal(expectedParts[i].Bytes, emittedParts[i].Bytes);
            }
          }

          var observedTel = new JsonArray(sink.Events.Select(e => e.DeepClone()).ToArray());
          Assert.True(JsonNode.DeepEquals(row["telemetry"], observedTel), $"kind={kind} expected telemetry {row["telemetry"]}, got {observedTel}");

          if (kind == "blocked-file")
          {
            Assert.False(File.Exists(path + ".args"));
            // Also verify string Path attachments are blocked identically
            var pathMsg = message with { Attachments = ParseAttachments(m["attachments"], disposables, useFileInfo: false) };
            analytics.ResetBondFailureThrottleForTests();
            sink.Events.Clear();
            var pathEx = await Assert.ThrowsAsync<InvalidOperationException>(() => api.SendMail(pathMsg));
            Assert.Equal(row["error"]!.ToString(), pathEx.Message);
            Assert.Single(sink.Events);
          }
          else if (row["args"] is { } args) Assert.Equal(args.Deserialize<string[]>(), await File.ReadAllLinesAsync(path + ".args"));
          else Assert.False(File.Exists(path + ".args"));
        }
        finally
        {
          foreach (var d in disposables) d.Dispose();
        }
      }
    }
    finally { Directory.Delete(directory, true); }
  }
}
