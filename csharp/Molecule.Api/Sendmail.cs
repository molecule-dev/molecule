using System.ComponentModel;
using System.Diagnostics;
using MimeKit;
using Molecule.Core;

namespace Molecule.Api;

public sealed class SendmailStartException(string message, string code) : InvalidOperationException(message)
{
  public string Code => code;
}

public sealed class Sendmail(string path = "/usr/sbin/sendmail", AnalyticsApi? analytics = null) : IEmailTransport
{
  public Task SendAsync(Mail mail, CancellationToken cancel = default) => Deliver(new(mail.From, [mail.To], mail.Subject, mail.Text), cancel);
  public Task<EmailSendResult> SendMail(EmailMessage message) => Deliver(message, default);
  sealed class SendmailException(string message) : Exception(message);

  static string? SignalName(int exitCode) => (exitCode - 128) switch
  {
    1 => "SIGHUP",
    2 => "SIGINT",
    3 => "SIGQUIT",
    4 => "SIGILL",
    5 => "SIGTRAP",
    6 => "SIGABRT",
    7 => "SIGBUS",
    8 => "SIGFPE",
    9 => "SIGKILL",
    10 => "SIGUSR1",
    11 => "SIGSEGV",
    12 => "SIGUSR2",
    13 => "SIGPIPE",
    14 => "SIGALRM",
    15 => "SIGTERM",
    _ => null
  };

  async Task<EmailSendResult> Deliver(EmailMessage message, CancellationToken cancel)
  {
    try
    {
      if (message.Attachments?.Any(a => a.Content is FileInfo || !string.IsNullOrEmpty(a.Path)) == true)
        throw new SendmailException("Sendmail could not queue the message.");
      var (mimeMessage, recipients) = await SmtpSession.Compose(message, SmtpSession.CombineHeaders(message), cancel);
      using var mime = mimeMessage;
      var sender = mime.From.Mailboxes.Single().Address;
      var addresses = recipients.Select(a => a.Address).ToArray();
      if (addresses.Append(sender).Any(a => a.TrimStart('"').StartsWith('-') || a.Contains('\n') || a.Contains('\r')))
        throw new SendmailException("Sendmail requires valid envelope addresses.");
      var start = new ProcessStartInfo(path) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true };
      foreach (var arg in new[] { "-i", "-f", sender }.Concat(addresses)) start.ArgumentList.Add(arg);
      using var process = new Process { StartInfo = start };
      try { process.Start(); }
      catch (Win32Exception error)
      {
        var code = error.NativeErrorCode switch { 1 => "EPERM", 2 => "ENOENT", 8 => "ENOEXEC", 13 => "EACCES", 20 => "ENOTDIR", _ => null };
        if (code != null) throw new SendmailStartException($"Sendmail could not be started ({code}).", code);
        throw;
      }
      using var registration = cancel.Register(() => { try { process.Kill(true); } catch (InvalidOperationException) { } });
      var stdout = process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, cancel);
      var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, cancel);
      bool written = false;
      var stdin = process.StandardInput.BaseStream;
      try
      {
        var format = FormatOptions.Default.Clone(); format.NewLineFormat = NewLineFormat.Unix;
        await mime.WriteToAsync(format, stdin, cancel);
        await stdin.FlushAsync(cancel);
        await stdin.DisposeAsync();
        written = true;
      }
      catch (IOException)
      {
        try { await stdin.DisposeAsync(); } catch (IOException) { }
      }
      await Task.WhenAll(process.WaitForExitAsync(cancel), stdout, stderr);
      if (process.ExitCode > 128 && SignalName(process.ExitCode) is { } signal)
        throw new SendmailException($"Sendmail was terminated by {signal}.");
      if (process.ExitCode != 0) throw new SendmailException($"Sendmail exited with status {process.ExitCode}.");
      if (!written) throw new SendmailException("Sendmail exited before the message was written.");
      return new EmailSendResult(addresses, [], "<" + mime.MessageId + ">", "Messages queued for delivery");
    }
    catch (Exception e) when (!cancel.IsCancellationRequested)
    {
      if (analytics != null) await analytics.TrackBondFailure("emails-sendmail", "send", new { name = "SendmailError" });
      if (e is SendmailStartException) throw;
      throw new InvalidOperationException(e switch { SendmailException => e.Message, ParseException => "Sendmail requires valid envelope addresses.", _ => "Sendmail could not queue the message." });
    }
  }
}
