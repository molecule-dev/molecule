using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Variables = System.Collections.Generic.IReadOnlyDictionary<string, object?>;
namespace Molecule.Core;

public sealed record EmailTemplate(string Key, string SubjectKey, string DefaultSubject, string TextKey, string DefaultText, string? HtmlKey = null, string? DefaultHtml = null, string[]? Variables = null);
public sealed record RenderedEmail(string Subject, string Text, string? Html = null);
public sealed record SendTemplateOptions(EmailAddress From, EmailAddress[] To, Variables? Variables = null, string? Locale = null, EmailAddress[]? Cc = null, EmailAddress[]? Bcc = null, EmailAddress? ReplyTo = null);

public sealed class EmailTemplates(Translation translator, Emails emails)
{
  private sealed record Catalog(Dictionary<string, string> Keys, Dictionary<string, EmailTemplate> Templates);
  private static Catalog Load()
  {
    using var stream = typeof(EmailTemplates).Assembly.GetManifestResourceStream("Molecule.email-templates.json")!;
    return JsonSerializer.Deserialize<Catalog>(stream, JsonSerializerOptions.Web)!;
  }
  private static readonly Catalog Defaults = Load();
  public static IReadOnlyDictionary<string, string> TemplateKeys => Defaults.Keys.AsReadOnly();
  private readonly Dictionary<string, EmailTemplate> overrides = [];
  public void RegisterTemplate(EmailTemplate template) { lock (overrides) overrides[template.Key] = template; }
  public void RegisterTemplates(IEnumerable<EmailTemplate> templates) { foreach (var template in templates) RegisterTemplate(template); }
  public void ClearRegistry() { lock (overrides) overrides.Clear(); }
  public EmailTemplate? GetTemplate(string key) { lock (overrides) return overrides.GetValueOrDefault(key) ?? Defaults.Templates.GetValueOrDefault(key); }
  public EmailTemplate[] ListTemplates() { lock (overrides) return overrides.Values.Concat(Defaults.Templates.Values).DistinctBy(x => x.Key).ToArray(); }
  public RenderedEmail RenderTemplate(EmailTemplate template, Variables? variables = null, string? locale = null)
  {
    var entries = variables?.ToArray() ?? [];
    var markers = entries.Select((pair, i) => (pair.Key, Value: $"xMoleculeValue{i}Endx")).ToDictionary(p => p.Key, p => p.Value);
    string Fill(string key, string fallback, bool html = false)
    {
      var placed = Regex.Replace(translator.T(key, markers, fallback, locale), @"\{\{\s*[A-Za-z0-9_]+\s*\}\}", "");
      return Regex.Replace(placed, @"xMoleculeValue([0-9]+)Endx", match =>
      {
        if (!int.TryParse(match.Groups[1].Value, out var index) || index >= entries.Length) return "";
        var text = Shown(entries[index].Value);
        return html ? InHtml(text, placed[..match.Index]) : text;
      });
    }
    return new(Fill(template.SubjectKey, template.DefaultSubject), Fill(template.TextKey, template.DefaultText),
      string.IsNullOrEmpty(template.HtmlKey) ? null : Fill(template.HtmlKey, template.DefaultHtml ?? template.DefaultText, true));
  }
  public Task<EmailSendResult> SendTemplate(string key, SendTemplateOptions options)
  {
    var template = GetTemplate(key) ?? throw new InvalidOperationException(translator.T("emailTemplates.error.unknownTemplate", new Dictionary<string, string> { { "key", key } }, "sendTemplate: no template registered with key \"{{key}}\"."));
    var rendered = RenderTemplate(template, options.Variables, options.Locale);
    return emails.SendMail(new(options.From, options.To, rendered.Subject, rendered.Text, rendered.Html, options.Cc, options.Bcc, options.ReplyTo,
      SubjectKey: template.SubjectKey, TextKey: template.TextKey, HtmlKey: template.HtmlKey));
  }
  private static readonly JsonSerializerOptions Json = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
  private static string Shown(object? value) => value switch
  {
    null => "",
    string s => s,
    JsonElement { ValueKind: JsonValueKind.String } s => s.GetString()!,
    JsonElement { ValueKind: JsonValueKind.Null } => "",
    DateTime date => date.ToString("M/d/yyyy", CultureInfo.InvariantCulture),
    DateTimeOffset date => date.LocalDateTime.ToString("M/d/yyyy", CultureInfo.InvariantCulture),
    _ => JsonSerializer.Serialize(value, Json)
  };
  private static string Escape(string value) => value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace("\"", "&quot;").Replace("'", "&#39;");
  private static readonly Regex Tag = new("""<\s*(/?)\s*([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>""", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));
  private static readonly Regex Quoted = new("""([^\s"'>/=]+)\s*=\s*(["'])(?:(?!\2)[\s\S])*$""", RegexOptions.None, TimeSpan.FromSeconds(1));
  private static readonly Regex Bare = new("""([^\s"'>/=]+)\s*=\s*([^\s>]*)$""", RegexOptions.None, TimeSpan.FromSeconds(1));
  private static bool Closed(string text, int start)
  {
    char quote = '\0';
    foreach (var c in text.AsSpan(start + 1))
    {
      if (quote != '\0') { if (quote == c) quote = '\0'; }
      else if (c is '"' or '\'') quote = c;
      else if (c == '>') return true;
    }
    return false;
  }
  private static bool IsWebAddress(string value)
  {
    var scheme = Regex.Match(string.Concat(value.Where(c => c > ' ')), @"^([a-zA-Z][a-zA-Z0-9+.-]*):");
    return !scheme.Success || scheme.Groups[1].Value.ToLowerInvariant() is "http" or "https" or "mailto" or "tel";
  }
  private static string InHtml(string value, string before)
  {
    int open = before.LastIndexOf('<');
    if (open < 0 || Closed(before, open))
    {
      var last = Tag.Matches(before).LastOrDefault();
      if (last != null && last.Groups[1].Length == 0 && last.Groups[2].Value.ToLowerInvariant() is "script" or "style" or "xmp" or "iframe" or "noembed" or "noframes" or "plaintext") return "";
      return Escape(value);
    }
    var tag = before[open..];
    var attribute = Quoted.Match(tag);
    bool quoted = attribute.Success;
    if (!quoted) attribute = Bare.Match(tag);
    if (!attribute.Success) return "";
    bool start = quoted ? attribute.Groups[2].Index == tag.Length - 1 : attribute.Groups[2].Length == 0;
    var address = attribute.Groups[1].Value.ToLowerInvariant() is "href" or "src" or "action" or "formaction" or "poster" or "background" or "cite" or "longdesc" or "usemap" or "data" or "srcset" or "ping" or "xlink:href";
    var result = Escape(start && address && !IsWebAddress(value) ? "#" : value);
    return quoted ? result : Regex.Replace(result, @"[\s\x60=]", m => $"&#{(int)m.Value[0]};");
  }
}
