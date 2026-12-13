using Amazon.Runtime;
using Amazon.Translate;
using Amazon.Translate.Model;
using Amazon.Textract;
using Amazon.Textract.Model;
using Amazon.SimpleEmailV2;
using Amazon.SimpleEmailV2.Model;
using Molecule.Core;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Api;

public sealed class AmazonTranslation(IAmazonTranslate client, AnalyticsApi? analytics = null) : ILanguageTranslation
{
  long characters;
  static readonly Regex Placeholder = new(@"\{\{\s*([0-9]+)\s*\}\}", RegexOptions.NonBacktracking);
  public Task<(long CharacterCount, double CharacterLimit)> GetUsageAsync(CancellationToken cancel = default) => Task.FromResult((Interlocked.Read(ref characters), double.PositiveInfinity));
  public async Task<JsonArray> GetSupportedLanguagesAsync(string? type = null, CancellationToken cancel = default)
  {
    var response = await client.ListLanguagesAsync(new ListLanguagesRequest { DisplayLanguageCode = "en" }, cancel);
    JsonArray languages = [];
    foreach (var item in response.Languages ?? []) languages.Add(new JsonObject { ["language"] = item.LanguageCode ?? "", ["name"] = item.LanguageName ?? item.LanguageCode ?? "" });
    return languages;
  }
  public async Task<JsonObject> Translate(JsonObject input, CancellationToken cancel = default)
  {
    string[] texts = input["text"] is JsonArray list ? list.Deserialize<string[]>()! : [input["text"]!.ToString()];
    var tokens = input["protect"]?.Deserialize<string[]>() ?? [];
    string pattern = string.Join('|', tokens.Where(t => t.Length > 0).Distinct().OrderByDescending(t => t.Length).Select(Regex.Escape));
    JsonArray translations = [];
    foreach (var text in texts)
    {
      int size = Encoding.UTF8.GetByteCount(text);
      if (size == 0) throw new ArgumentException("Amazon Translate needs a non-empty text per call.");
      if (size > 10000) throw new ArgumentException($"Amazon Translate accepts up to 10,000 bytes of text per call, got {size} bytes. Split the text and call again (TranslateText takes ONE text per call).");
      long offset = Placeholder.Matches(text).Select(m => long.TryParse(m.Groups[1].Value, out long n) ? n : 0).DefaultIfEmpty(-1).Max() + 1;
      List<string> originals = [];
      string masked = pattern.Length == 0 ? text : Regex.Replace(text, pattern, m => { long i = offset + originals.Count; originals.Add(m.Value); return "{{" + i + "}}"; });
      var request = new TranslateTextRequest { Text = masked, SourceLanguageCode = input["sourceLang"]?.ToString() ?? "auto", TargetLanguageCode = input["targetLang"]!.ToString() };
      var formality = input["formality"]?.ToString() switch { "more" or "prefer_more" => "FORMAL", "less" or "prefer_less" => "INFORMAL", _ => null };
      if (formality != null) request.Settings = new TranslationSettings { Formality = formality };
      if (input["glossaryId"]?.ToString() is { Length: > 0 } glossary) request.TerminologyNames = [glossary];
      try
      {
        var response = await client.TranslateTextAsync(request, cancel);
        Interlocked.Add(ref characters, text.Length);
        var translated = Placeholder.Replace(response.TranslatedText ?? "", m => long.TryParse(m.Groups[1].Value, out long n) && n >= offset && n - offset < originals.Count ? originals[(int)(n - offset)] : m.Value);
        translations.Add(new JsonObject { ["text"] = translated, ["detectedSourceLang"] = response.SourceLanguageCode ?? input["sourceLang"]?.ToString() ?? "" });
      }
      catch (Exception e) when (!cancel.IsCancellationRequested)
      {
        if (analytics != null) await analytics.TrackBondFailure("ai-translation-amazon", "translate", new { name = e.GetType().Name });
        throw;
      }
    }
    return new JsonObject { ["translations"] = translations };
  }
}
public sealed class TextractOcr(IAmazonTextract client, AnalyticsApi? analytics = null) : IOcr
{
  public async Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null)
  {
    if (mimeType is not ("image/png" or "image/jpeg" or "image/jpg")) throw new ArgumentException($"AWS Textract accepts PNG or JPEG images only, got {Tesseract.Quote(mimeType)}. Convert the image first (TIFF/BMP/PDF need the asynchronous Textract APIs, which this bond does not cover).");
    if (data.Length > 5242880) throw new ArgumentException(FormattableString.Invariant($"AWS Textract accepts documents up to 5 MB, got {data.Length / 1048576d:F1} MB. Downscale or re-encode the image before recognizing."));
    try
    {
      using var bytes = new MemoryStream(data, false);
      var response = await client.DetectDocumentTextAsync(new DetectDocumentTextRequest { Document = new() { Bytes = bytes } });
      var lines = (response.Blocks ?? []).Where(b => b.BlockType == "LINE").ToArray();
      string text = string.Join('\n', lines.Select(l => l.Text ?? ""));
      var page = new JsonObject { ["text"] = text, ["pageNumber"] = 1 };
      var scored = lines.Where(l => l.Confidence.HasValue).Select(l => (double)l.Confidence!.Value).ToArray();
      if (scored.Length != 0) page["confidence"] = scored.Average() / 100;
      return new JsonObject { ["text"] = text, ["pages"] = new JsonArray(page) };
    }
    catch (Exception e)
    {
      if (analytics != null) await analytics.TrackBondFailure("ocr-textract", "recognize", new { name = e.GetType().Name });
      throw;
    }
  }
}

public sealed class SesError(string message, int? status = null, string? errorKey = null) : Exception(message)
{
  public int? Status => status;
  public string? ErrorKey => errorKey;
}
public sealed class SesTransport(IAmazonSimpleEmailServiceV2 client, string region = "us-east-1", AnalyticsApi? analytics = null) : IEmailTransport
{
  public Task SendAsync(Mail mail, CancellationToken cancel = default) => Deliver(new(mail.From, [mail.To], mail.Subject, mail.Text), cancel);
  public Task<EmailSendResult> SendMail(EmailMessage message) => Deliver(message, default);
  static bool IsMissingCredentials(Exception error)
  {
    for (var cur = error; cur != null; cur = cur.InnerException)
    {
      if (cur.GetType().Name.Contains("Credential", StringComparison.OrdinalIgnoreCase)) return true;
      if (cur is AmazonClientException && cur.Message.Contains("credential", StringComparison.OrdinalIgnoreCase)) return true;
    }
    return false;
  }
  async Task<EmailSendResult> Deliver(EmailMessage message, CancellationToken cancel)
  {
    try
    {
      if (message.Attachments?.Any(a => a.Content is FileInfo || !string.IsNullOrEmpty(a.Path)) == true) throw new ArgumentException();
      var (body, recipients) = await SmtpSession.Compose(message, SmtpSession.CombineHeaders(message), cancel);
      using var mime = body;
      using var data = new MemoryStream();
      await mime.WriteToAsync(data, cancel);
      data.Position = 0;
      var to = recipients.Select(a => a.Address).ToList();
      var request = new SendEmailRequest { Content = new EmailContent { Raw = new RawMessage { Data = data } }, FromEmailAddress = mime.From.Mailboxes.Single().Address, Destination = new Destination { ToAddresses = to } };
      var result = await client.SendEmailAsync(request, cancel);
      var id = result.MessageId;
      if (string.IsNullOrEmpty(id)) throw new SesError("AWS SES email response did not contain a message ID.");
      var domain = region == "us-east-1" ? "email" : region;
      return new EmailSendResult(to.ToArray(), [], "<" + id + (id.Contains('@') ? "" : "@" + domain + ".amazonses.com") + ">", id);
    }
    catch (Exception e) when (!cancel.IsCancellationRequested)
    {
      var status = e is AmazonServiceException error ? (int)error.StatusCode : 0;
      if (analytics != null) await analytics.TrackBondFailure("emails-ses", "send", new { name = status is >= 300 and < 600 ? "SesHttp" + status : "SesError" });
      if (status is >= 300 and < 600) throw new SesError($"AWS SES email request returned HTTP {status}.");
      if (e is SesError) throw;
      if (IsMissingCredentials(e)) throw new SesError("AWS SES credentials are required for email delivery.", 503, "config.notConfigured");
      throw new SesError("AWS SES email request failed.");
    }
  }
}
