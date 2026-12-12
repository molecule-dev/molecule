using MimeKit;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class SendmailTests
{
  [Fact]
  public async Task PublishedMailSink()
  {
    var directory = Directory.CreateTempSubdirectory().FullName;
    try
    {
      var rows = JsonNode.Parse(await Published.Run("sendmail.mjs", JsonSerializer.Serialize(new { directory })))!.AsArray();
      Assert.Equal(9, rows.Count);
      var path = Path.Combine(directory, "sink");
      foreach (var item in rows)
      {
        var row = item!;
        var m = row["message"]!;
        EmailAddress[]? Addresses(string key) => m[key]?.AsArray().Select(v => new EmailAddress(v!.ToString())).ToArray();
        var message = new EmailMessage(m["from"]!.ToString(), Addresses("to")!, m["subject"]!.ToString(), m["text"]!.ToString(), m["html"]?.ToString(), Addresses("cc"), Addresses("bcc"), Headers: m["headers"]?.Deserialize<Dictionary<string, string>>());
        foreach (var f in new[] { path, path + ".args", path + ".eml" }) File.Delete(f);
        if (row["code"] is { } code)
        {
          await File.WriteAllTextAsync(path, "#!/bin/sh\nprintf \"%s\\n\" \"$@\" > \"$0.args\"\ncat > \"$0.eml\"\nexit " + code.GetValue<int>() + "\n");
          if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        var api = new Sendmail(path);
        if (row["error"] != null) Assert.Equal(row["error"]!.ToString(), (await Assert.ThrowsAsync<InvalidOperationException>(() => api.SendMail(message))).Message);
        else
        {
          var result = await api.SendMail(message);
          var expected = row["result"]!;
          Assert.Equal(expected["accepted"]!.Deserialize<string[]>(), result.Accepted);
          Assert.Equal(expected["rejected"]!.Deserialize<string[]>(), result.Rejected);
          Assert.Equal(expected["response"]!.ToString(), result.Response);
          using var emitted = await MimeMessage.LoadAsync(path + ".eml");
          using var stream = new MemoryStream(System.Text.Encoding.UTF8.GetBytes(row["mime"]!.ToString()));
          using var published = await MimeMessage.LoadAsync(stream);
          Assert.Equal("<" + emitted.MessageId + ">", result.MessageId);
          Assert.Equal("<" + published.MessageId + ">", expected["messageId"]!.ToString());
          Assert.Equal(published.TextBody?.TrimEnd(), emitted.TextBody?.TrimEnd());
          Assert.Equal(published.HtmlBody?.TrimEnd(), emitted.HtmlBody?.TrimEnd());
          Assert.Equal(published.Headers["X-Receipt"], emitted.Headers["X-Receipt"]);
          Assert.Equal(published.Subject, emitted.Subject);
          Assert.Empty(emitted.Bcc);
        }
        if (row["args"] is { } args) Assert.Equal(args.Deserialize<string[]>(), await File.ReadAllLinesAsync(path + ".args"));
        else Assert.False(File.Exists(path + ".args"));
      }
    }
    finally { Directory.Delete(directory, true); }
  }
}
