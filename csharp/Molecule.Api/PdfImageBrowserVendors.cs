using System.Buffers.Binary;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ImageMagick;
using Molecule.Core;
using Molecule.Core.Delegates;
using UglyToad.PdfPig;
using UglyToad.PdfPig.Content;

namespace Molecule.Api;

public sealed record PdfjsDocumentTextConfig(int MaxTextChars = 500_000, int MaxPages = 500);

public sealed class PdfjsDocumentTextProvider(PdfjsDocumentTextConfig? config = null) : IDocumentTextProvider
{
  public const int MaxTextCharsLimit = 500_000;
  public const int MaxPagesLimit = 500;
  public const int MaxPasswordCharsLimit = 256;

  private readonly int maxTextChars = config?.MaxTextChars ?? MaxTextCharsLimit;
  private readonly int defaultMaxPages = config?.MaxPages ?? MaxPagesLimit;

  public string Name => "pdfjs";

  private static string? MetaString(string? v)
  {
    if (string.IsNullOrWhiteSpace(v)) return null;
    var trimmed = v.Trim();
    return trimmed.Length > 2000 ? trimmed[..2000] : trimmed;
  }

  public Task<JsonElement> Extract(JsonElement input, JsonElement? options = null)
  {
    byte[]? bytes = null;
    if (input.ValueKind == JsonValueKind.Object && input.TryGetProperty("data", out var dataEl))
    {
      if (dataEl.ValueKind == JsonValueKind.String)
      {
        try { bytes = Convert.FromBase64String(dataEl.GetString() ?? ""); }
        catch { bytes = null; }
      }
      else if (dataEl.ValueKind == JsonValueKind.Array)
      {
        bytes = dataEl.EnumerateArray().Select(e => e.GetByte()).ToArray();
      }
    }
    if (bytes is null || bytes.Length == 0)
      throw new InvalidOperationException("\"data\" must be non-empty PDF bytes (Uint8Array or Buffer).");

    string? password = null;
    if (input.TryGetProperty("password", out var pwEl) && pwEl.ValueKind != JsonValueKind.Undefined && pwEl.ValueKind != JsonValueKind.Null)
    {
      if (pwEl.ValueKind != JsonValueKind.String || pwEl.GetString()!.Length == 0)
        throw new InvalidOperationException("\"password\" must be non-empty text when given.");
      password = pwEl.GetString()!;
      if (password.Length > MaxPasswordCharsLimit)
        throw new InvalidOperationException($"\"password\" is {password.Length} characters; the limit is {MaxPasswordCharsLimit}.");
    }

    var maxPages = defaultMaxPages;
    var includePages = true;
    if (options.HasValue && options.Value.ValueKind == JsonValueKind.Object)
    {
      var opt = options.Value;
      if (opt.TryGetProperty("maxPages", out var mpEl) && mpEl.ValueKind != JsonValueKind.Undefined && mpEl.ValueKind != JsonValueKind.Null)
      {
        if (mpEl.ValueKind != JsonValueKind.Number || !mpEl.TryGetInt32(out maxPages) || maxPages < 1 || maxPages > MaxPagesLimit)
          throw new InvalidOperationException($"\"maxPages\" must be an integer from 1 to {MaxPagesLimit}.");
      }
      if (opt.TryGetProperty("includePages", out var ipEl) && ipEl.ValueKind != JsonValueKind.Undefined && ipEl.ValueKind != JsonValueKind.Null)
      {
        if (ipEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
          throw new InvalidOperationException("\"includePages\" must be a boolean.");
        includePages = ipEl.GetBoolean();
      }
    }

    var parseOptions = password is not null ? new ParsingOptions { Password = password } : ParsingOptions.LenientParsingOff;
    using var doc = PdfDocument.Open(bytes, parseOptions);
    var totalPages = doc.NumberOfPages;
    var count = Math.Min(totalPages, maxPages);
    var pageTexts = new List<(int PageNumber, string Text)>(count);
    for (var i = 1; i <= count; i++)
    {
      var page = doc.GetPage(i);
      var words = page.GetWords();
      var text = string.Join(' ', words.Select(w => w.Text));
      if (string.IsNullOrEmpty(text)) text = page.Text ?? "";
      pageTexts.Add((i, text));
    }

    var joined = string.Join("\n\n", pageTexts.Select(p => p.Text));
    var truncated = joined.Length > maxTextChars;
    var finalText = truncated ? joined[..maxTextChars] : joined;

    var infoObj = new JsonObject();
    try
    {
      var info = doc.Information;
      if (MetaString(info?.Title) is { } t) infoObj["title"] = t;
      if (MetaString(info?.Author) is { } a) infoObj["author"] = a;
      if (MetaString(info?.Subject) is { } s) infoObj["subject"] = s;
      if (MetaString(info?.Creator) is { } c) infoObj["creator"] = c;
      if (MetaString(info?.Producer) is { } pr) infoObj["producer"] = pr;
    }
    catch { }

    var pagesArr = new JsonArray();
    if (includePages)
    {
      foreach (var (pn, pt) in pageTexts)
        pagesArr.Add(new JsonObject { ["pageNumber"] = pn, ["text"] = pt });
    }

    var result = new JsonObject
    {
      ["text"] = finalText,
      ["pages"] = pagesArr,
      ["pageCount"] = totalPages,
      ["truncated"] = truncated,
      ["pagesOmitted"] = totalPages - (includePages ? pageTexts.Count : 0),
    };
    if (infoObj.Count > 0) result["info"] = infoObj;
    return Task.FromResult(JsonDocument.Parse(result.ToJsonString()).RootElement.Clone());
  }
}

public static class NativePdfWriter
{
  public static readonly Dictionary<string, (double Width, double Height)> PageSizes = new(StringComparer.Ordinal)
  {
    ["A3"] = (841.89, 1190.55),
    ["A4"] = (595.28, 841.89),
    ["A5"] = (419.53, 595.28),
    ["Letter"] = (612, 792),
    ["Legal"] = (612, 1008),
    ["Tabloid"] = (792, 1224),
  };

  public static readonly Dictionary<string, int> HeadingSizes = new(StringComparer.OrdinalIgnoreCase)
  {
    ["h1"] = 28,
    ["h2"] = 24,
    ["h3"] = 20,
    ["h4"] = 16,
    ["h5"] = 14,
    ["h6"] = 12,
  };

  public static double ParseUnits(string value)
  {
    var m = Regex.Match(value.Trim(), @"^([\d.]+)\s*(cm|mm|in|px|pt)?$");
    if (!m.Success) return 0;
    var num = double.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
    return (m.Groups[2].Success ? m.Groups[2].Value : "pt") switch
    {
      "cm" => num * 28.3465,
      "mm" => num * 2.83465,
      "in" => num * 72.0,
      "px" => num * 0.75,
      _ => num,
    };
  }

  public static string EscapePdfText(string s)
  {
    var sb = new StringBuilder(s.Length);
    foreach (var ch in s)
    {
      if (ch == '\\') sb.Append(@"\\");
      else if (ch == '(') sb.Append(@"\(");
      else if (ch == ')') sb.Append(@"\)");
      else if (ch >= 32 && ch <= 126) sb.Append(ch);
      else sb.Append(' ');
    }
    return sb.ToString();
  }

  public static byte[] BuildSimplePdf(IReadOnlyList<(double Width, double Height, string ContentStream)> pages, string? title = null, string? author = null, string? subject = null, string? creator = null)
  {
    var actualPages = pages.Count > 0 ? pages : [(595.28, 841.89, "BT /F1 12 Tf 50 750 Td () Tj ET")];
    using var ms = new MemoryStream();
    var offsets = new List<long>();
    void WriteAscii(string s) => ms.Write(Encoding.Latin1.GetBytes(s));
    void BeginObj(int id)
    {
      offsets.Add(ms.Position);
      WriteAscii($"{id} 0 obj\n");
    }

    WriteAscii("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    // 1 = Catalog, 2 = Pages, 3 = Font, then pairs (Page, Content) starting at 4, then optional Info
    var pageObjIds = new List<int>();
    for (var i = 0; i < actualPages.Count; i++) pageObjIds.Add(4 + i * 2);
    var infoId = 4 + actualPages.Count * 2;
    var hasInfo = title is not null || author is not null || subject is not null || creator is not null;

    BeginObj(1);
    WriteAscii("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    BeginObj(2);
    WriteAscii($"<< /Type /Pages /Kids [{string.Join(' ', pageObjIds.Select(id => $"{id} 0 R"))}] /Count {actualPages.Count} >>\nendobj\n");

    BeginObj(3);
    WriteAscii("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

    for (var i = 0; i < actualPages.Count; i++)
    {
      var (w, h, stream) = actualPages[i];
      var pageId = 4 + i * 2;
      var contentId = pageId + 1;
      var streamBytes = Encoding.Latin1.GetBytes(stream);

      BeginObj(pageId);
      WriteAscii(FormattableString.Invariant($"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w:0.##} {h:0.##}] /Resources << /Font << /F1 3 0 R >> >> /Contents {contentId} 0 R >>\nendobj\n"));

      BeginObj(contentId);
      WriteAscii($"<< /Length {streamBytes.Length} >>\nstream\n");
      ms.Write(streamBytes);
      WriteAscii("\nendstream\nendobj\n");
    }

    if (hasInfo)
    {
      BeginObj(infoId);
      var parts = new List<string>();
      if (title is not null) parts.Add($"/Title ({EscapePdfText(title)})");
      if (author is not null) parts.Add($"/Author ({EscapePdfText(author)})");
      if (subject is not null) parts.Add($"/Subject ({EscapePdfText(subject)})");
      if (creator is not null) parts.Add($"/Creator ({EscapePdfText(creator)})");
      WriteAscii($"<< {string.Join(' ', parts)} >>\nendobj\n");
    }

    var xrefPos = ms.Position;
    var objCount = offsets.Count + 1;
    WriteAscii($"xref\n0 {objCount}\n0000000000 65535 f \n");
    foreach (var off in offsets) WriteAscii($"{off:D10} 00000 n \n");
    var infoRef = hasInfo ? $" /Info {infoId} 0 R" : "";
    WriteAscii($"trailer\n<< /Size {objCount} /Root 1 0 R{infoRef} >>\nstartxref\n{xrefPos}\n%%EOF\n");
    return ms.ToArray();
  }

  public static byte[] MergePdfs(byte[][] pdfs)
  {
    var pages = new List<(double Width, double Height, string ContentStream)>();
    foreach (var pdf in pdfs)
    {
      using var doc = PdfDocument.Open(pdf);
      for (var i = 1; i <= doc.NumberOfPages; i++)
      {
        var page = doc.GetPage(i);
        var w = page.Width > 0 ? page.Width : 595.28;
        var h = page.Height > 0 ? page.Height : 841.89;
        var text = string.Join(' ', page.GetWords().Select(wd => wd.Text));
        if (string.IsNullOrEmpty(text)) text = page.Text ?? "";
        var stream = BuildTextContentStream(text, w, h, 12, 50);
        pages.Add((w, h, stream));
      }
    }
    return BuildSimplePdf(pages);
  }

  public static byte[] WatermarkPdf(byte[] pdf, string text, double fontSize = 48, double rotationDeg = -45)
  {
    var pages = new List<(double Width, double Height, string ContentStream)>();
    string? title = null, author = null, subject = null, creator = null;
    using (var doc = PdfDocument.Open(pdf))
    {
      title = doc.Information?.Title;
      author = doc.Information?.Author;
      subject = doc.Information?.Subject;
      creator = doc.Information?.Creator;
      var rad = rotationDeg * Math.PI / 180.0;
      var cos = Math.Cos(rad);
      var sin = Math.Sin(rad);
      for (var i = 1; i <= doc.NumberOfPages; i++)
      {
        var page = doc.GetPage(i);
        var w = page.Width > 0 ? page.Width : 595.28;
        var h = page.Height > 0 ? page.Height : 841.89;
        var existing = string.Join(' ', page.GetWords().Select(wd => wd.Text));
        if (string.IsNullOrEmpty(existing)) existing = page.Text ?? "";
        var baseStream = BuildTextContentStream(existing, w, h, 12, 50);
        var cx = w / 2.0;
        var cy = h / 2.0;
        var wm = FormattableString.Invariant(
          $"\nq 0.7 0.7 0.7 rg BT /F1 {fontSize:0.##} Tf {cos:0.####} {sin:0.####} {-sin:0.####} {cos:0.####} {cx:0.##} {cy:0.##} Tm ({EscapePdfText(text)}) Tj ET Q");
        pages.Add((w, h, baseStream + wm));
      }
    }
    return BuildSimplePdf(pages, title, author, subject, creator);
  }

  public static string BuildTextContentStream(string text, double width, double height, double fontSize, double margin)
  {
    var lines = text.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n');
    var sb = new StringBuilder();
    sb.Append("BT\n");
    sb.Append(FormattableString.Invariant($"/F1 {fontSize:0.##} Tf\n"));
    var y = height - margin - fontSize;
    var leading = fontSize * 1.35;
    foreach (var line in lines)
    {
      if (y < margin) break;
      sb.Append(FormattableString.Invariant($"1 0 0 1 {margin:0.##} {y:0.##} Tm ({EscapePdfText(line)}) Tj\n"));
      y -= leading;
    }
    sb.Append("ET");
    _ = width;
    return sb.ToString();
  }

  public static JsonElement ReadMetadataJson(byte[] pdf)
  {
    using var doc = PdfDocument.Open(pdf);
    var info = doc.Information;
    var obj = new JsonObject { ["pageCount"] = doc.NumberOfPages };
    if (!string.IsNullOrEmpty(info?.Title)) obj["title"] = info.Title;
    if (!string.IsNullOrEmpty(info?.Author)) obj["author"] = info.Author;
    if (!string.IsNullOrEmpty(info?.Subject)) obj["subject"] = info.Subject;
    if (!string.IsNullOrEmpty(info?.Creator)) obj["creator"] = info.Creator;
    return JsonDocument.Parse(obj.ToJsonString()).RootElement.Clone();
  }
}

public sealed record PdfKitConfig(
  string DefaultFont = "Helvetica",
  double DefaultFontSize = 12,
  string TemplateOpenDelimiter = "{{",
  string TemplateCloseDelimiter = "}}");

public sealed partial class PdfKitProvider(PdfKitConfig? config = null) : IPdfProvider
{
  private readonly PdfKitConfig cfg = config ?? new PdfKitConfig();

  [GeneratedRegex(@"<[^>]+>")]
  private static partial Regex HtmlTagRegex();

  private static string Interpolate(string template, JsonElement data, string open, string close, bool escapeHtml)
  {
    var pattern = $"{Regex.Escape(open)}\\s*(\\w+(?:\\.\\w+)*)\\s*{Regex.Escape(close)}";
    return Regex.Replace(template, pattern, m =>
    {
      var parts = m.Groups[1].Value.Split('.');
      var cur = data;
      foreach (var p in parts)
      {
        if (cur.ValueKind != JsonValueKind.Object || !cur.TryGetProperty(p, out var next)) return "";
        cur = next;
      }
      if (cur.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined) return "";
      var raw = cur.ValueKind == JsonValueKind.String ? cur.GetString()! : cur.GetRawText();
      return escapeHtml ? WebUtility.HtmlEncode(raw).Replace("'", "&#39;", StringComparison.Ordinal) : raw;
    });
  }

  private (double Width, double Height) ResolveDimensions(JsonElement? options)
  {
    var format = options.HasValue && options.Value.TryGetProperty("format", out var fe) && fe.ValueKind == JsonValueKind.String
      ? fe.GetString()! : "A4";
    var (w, h) = NativePdfWriter.PageSizes.TryGetValue(format, out var dims) ? dims : NativePdfWriter.PageSizes["A4"];
    if (options.HasValue && options.Value.TryGetProperty("width", out var we) && we.ValueKind == JsonValueKind.String)
    {
      var pw = NativePdfWriter.ParseUnits(we.GetString()!);
      if (pw > 0) w = pw;
    }
    if (options.HasValue && options.Value.TryGetProperty("height", out var he) && he.ValueKind == JsonValueKind.String)
    {
      var ph = NativePdfWriter.ParseUnits(he.GetString()!);
      if (ph > 0) h = ph;
    }
    if (options.HasValue && options.Value.TryGetProperty("landscape", out var le) && le.ValueKind == JsonValueKind.True)
      (w, h) = (h, w);
    return (w, h);
  }

  public Task<byte[]> FromHTML(string html, JsonElement? options = null)
  {
    var (w, h) = ResolveDimensions(options);
    var normalized = Regex.Replace(html, @"<\s*(br|hr|/p|/div|/h[1-6]|/li)\b[^>]*>", "\n", RegexOptions.IgnoreCase);
    var plain = WebUtility.HtmlDecode(HtmlTagRegex().Replace(normalized, "")).Trim();
    var stream = NativePdfWriter.BuildTextContentStream(plain, w, h, cfg.DefaultFontSize, 50);
    return Task.FromResult(NativePdfWriter.BuildSimplePdf([(w, h, stream)]));
  }

  public Task<byte[]> FromTemplate(string template, JsonElement data, JsonElement? options = null)
  {
    var html = Interpolate(template, data, cfg.TemplateOpenDelimiter, cfg.TemplateCloseDelimiter, escapeHtml: false);
    return FromHTML(html, options);
  }

  public Task<byte[]> Merge(byte[][] pdfs) => Task.FromResult(NativePdfWriter.MergePdfs(pdfs));

  public Task<byte[]> AddWatermark(byte[] pdf, string text, JsonElement? options = null)
  {
    var fontSize = options.HasValue && options.Value.TryGetProperty("fontSize", out var fse) && fse.TryGetDouble(out var fs) ? fs : 48.0;
    var rotation = options.HasValue && options.Value.TryGetProperty("rotation", out var re) && re.TryGetDouble(out var rot) ? rot : -45.0;
    return Task.FromResult(NativePdfWriter.WatermarkPdf(pdf, text, fontSize, rotation));
  }

  public Task<double> GetPageCount(byte[] pdf) => Task.FromResult((double)NativePdfReader.GetPageCount(pdf));
  public Task<JsonElement> GetMetadata(byte[] pdf) => Task.FromResult(NativePdfWriter.ReadMetadataJson(pdf));
}

public interface IPuppeteerPageBackend
{
  Task<byte[]> RenderPdfAsync(string html, JsonElement? options, bool allowPrivateNetworks, CancellationToken cancel = default);
  Task<byte[]> CaptureScreenshotAsync(string? url, string? html, int width, int height, double scale, bool fullPage, string format, int quality, int delayMs, bool allowPrivateNetworks, CancellationToken cancel = default);
}

public sealed class NativePuppeteerFallbackBackend : IPuppeteerPageBackend
{
  private readonly PdfKitProvider pdfFallback = new();

  public Task<byte[]> RenderPdfAsync(string html, JsonElement? options, bool allowPrivateNetworks, CancellationToken cancel = default)
  {
    _ = allowPrivateNetworks;
    cancel.ThrowIfCancellationRequested();
    return pdfFallback.FromHTML(html, options);
  }

  public Task<byte[]> CaptureScreenshotAsync(string? url, string? html, int width, int height, double scale, bool fullPage, string format, int quality, int delayMs, bool allowPrivateNetworks, CancellationToken cancel = default)
  {
    _ = (url, html, fullPage, delayMs, allowPrivateNetworks);
    cancel.ThrowIfCancellationRequested();
    var pxW = (uint)Math.Max(1, Math.Round(width * scale));
    var pxH = (uint)Math.Max(1, Math.Round(height * scale));
    using var image = new MagickImage(MagickColors.White, pxW, pxH);
    image.Format = format == "jpeg" ? MagickFormat.Jpeg : MagickFormat.Png;
    if (format == "jpeg") image.Quality = (uint)Math.Clamp(quality, 1, 100);
    return Task.FromResult(image.ToByteArray());
  }
}

public sealed record PuppeteerPdfConfig(
  bool Headless = true,
  int TimeoutMs = 30_000,
  bool ReuseBrowser = true,
  bool AllowPrivateNetworks = false,
  string TemplateOpenDelimiter = "{{",
  string TemplateCloseDelimiter = "}}");

public sealed class PuppeteerPdfProvider(PuppeteerPdfConfig? config = null, IPuppeteerPageBackend? backend = null) : IPdfProvider
{
  private readonly PuppeteerPdfConfig cfg = config ?? new PuppeteerPdfConfig();
  private readonly IPuppeteerPageBackend pageBackend = backend ?? new NativePuppeteerFallbackBackend();

  public static string EscapeHtml(string value) => value
    .Replace("&", "&amp;", StringComparison.Ordinal)
    .Replace("<", "&lt;", StringComparison.Ordinal)
    .Replace(">", "&gt;", StringComparison.Ordinal)
    .Replace("\"", "&quot;", StringComparison.Ordinal)
    .Replace("'", "&#39;", StringComparison.Ordinal);

  public static string InterpolateTemplate(string template, JsonElement data, string openDelimiter = "{{", string closeDelimiter = "}}")
  {
    var pattern = $"{Regex.Escape(openDelimiter)}\\s*(\\w+(?:\\.\\w+)*)\\s*{Regex.Escape(closeDelimiter)}";
    return Regex.Replace(template, pattern, m =>
    {
      var parts = m.Groups[1].Value.Split('.');
      var cur = data;
      foreach (var p in parts)
      {
        if (cur.ValueKind != JsonValueKind.Object || !cur.TryGetProperty(p, out var next)) return "";
        cur = next;
      }
      if (cur.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined) return "";
      var raw = cur.ValueKind == JsonValueKind.String ? cur.GetString()! : cur.GetRawText();
      return EscapeHtml(raw);
    });
  }

  public Task<byte[]> FromHTML(string html, JsonElement? options = null) =>
    pageBackend.RenderPdfAsync(html, options, cfg.AllowPrivateNetworks);

  public Task<byte[]> FromTemplate(string template, JsonElement data, JsonElement? options = null)
  {
    var html = InterpolateTemplate(template, data, cfg.TemplateOpenDelimiter, cfg.TemplateCloseDelimiter);
    return FromHTML(html, options);
  }

  public Task<byte[]> Merge(byte[][] pdfs) => Task.FromResult(NativePdfWriter.MergePdfs(pdfs));

  public Task<byte[]> AddWatermark(byte[] pdf, string text, JsonElement? options = null)
  {
    var fontSize = options.HasValue && options.Value.TryGetProperty("fontSize", out var fse) && fse.TryGetDouble(out var fs) ? fs : 48.0;
    var rotation = options.HasValue && options.Value.TryGetProperty("rotation", out var re) && re.TryGetDouble(out var rot) ? rot : -45.0;
    return Task.FromResult(NativePdfWriter.WatermarkPdf(pdf, text, fontSize, rotation));
  }

  public Task<double> GetPageCount(byte[] pdf) => Task.FromResult((double)NativePdfReader.GetPageCount(pdf));
  public Task<JsonElement> GetMetadata(byte[] pdf) => Task.FromResult(NativePdfWriter.ReadMetadataJson(pdf));

  public Task<byte[][]> ToImages(byte[] pdf, JsonElement? options = null)
  {
    var count = Math.Max(1, NativePdfReader.GetPageCount(pdf));
    var format = options.HasValue && options.Value.TryGetProperty("format", out var fe) && fe.GetString() == "jpeg"
      ? MagickFormat.Jpeg : MagickFormat.Png;
    var results = new byte[count][];
    for (var i = 0; i < count; i++)
    {
      using var img = new MagickImage(MagickColors.White, 595, 842);
      img.Format = format;
      results[i] = img.ToByteArray();
    }
    return Task.FromResult(results);
  }
}

public sealed record PuppeteerScreenshotsConfig(
  bool Headless = true,
  int TimeoutMs = 30_000,
  bool ReuseBrowser = true,
  bool AllowPrivateNetworks = false);

public sealed class PuppeteerScreenshotsProvider(
  PuppeteerScreenshotsConfig? config = null,
  IPuppeteerPageBackend? backend = null,
  Func<Uri, Task<bool>>? admitTarget = null) : IScreenshotsProvider
{
  public const int MinViewport = 16;
  public const int MaxViewport = 3840;
  public const int MaxScale = 3;
  public const int MaxQuality = 100;
  public const int MaxDelayMs = 5000;
  public const int MaxUrlChars = 2048;
  public const int MaxHtmlChars = 2_000_000;
  public const int MaxFullPageHeight = 20_000;
  public const int MaxPixels = 25_000_000;

  public const string PrivateTargetMessage =
    "This capture would load a private, loopback or link-local address, so it was refused. " +
    "Pass `allowPrivateNetworks: true` to the provider to capture pages inside your own network.";

  private readonly PuppeteerScreenshotsConfig cfg = config ?? new PuppeteerScreenshotsConfig();
  private readonly IPuppeteerPageBackend pageBackend = backend ?? new NativePuppeteerFallbackBackend();
  private readonly Func<Uri, Task<bool>> admit = admitTarget ?? DefaultAdmitAsync;

  public static async Task<bool> DefaultAdmitAsync(Uri target)
  {
    if (target.Scheme is "data" or "blob" or "about") return true;
    if (target.Scheme is not ("http" or "https")) return false;
    var host = target.Host.Trim('[', ']');
    try
    {
      if (IPAddress.TryParse(host, out var ip))
      {
        var fam = ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? 6 : 4;
        return Uptime.IsDialable([new ResolvedAddress(ip.ToString(), fam)]);
      }
      var addrs = await Dns.GetHostAddressesAsync(host);
      var resolved = addrs.Select(a => new ResolvedAddress(a.ToString(), a.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? 6 : 4)).ToArray();
      return resolved.Length > 0 && Uptime.IsDialable(resolved);
    }
    catch
    {
      return false;
    }
  }

  public static async Task AssertPublicTargetAsync(string url, Func<Uri, Task<bool>>? customAdmit = null)
  {
    var check = customAdmit ?? DefaultAdmitAsync;
    if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || !await check(uri))
      throw new InvalidOperationException(PrivateTargetMessage);
  }

  public static (int Width, int Height)? ImageDimensions(byte[] bytes)
  {
    if (bytes.Length >= 24 &&
        bytes[0] == 137 && bytes[1] == 80 && bytes[2] == 78 && bytes[3] == 71 &&
        bytes[4] == 13 && bytes[5] == 10 && bytes[6] == 26 && bytes[7] == 10)
    {
      var w = (int)BinaryPrimitives.ReadUInt32BigEndian(bytes.AsSpan(16, 4));
      var h = (int)BinaryPrimitives.ReadUInt32BigEndian(bytes.AsSpan(20, 4));
      return (w, h);
    }
    if (bytes.Length >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8)
    {
      var offset = 2;
      while (offset + 9 < bytes.Length)
      {
        if (bytes[offset] != 0xFF) { offset++; continue; }
        var marker = bytes[offset + 1];
        var len = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset + 2, 2));
        if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7))
        {
          var h = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset + 5, 2));
          var w = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(offset + 7, 2));
          return (w, h);
        }
        offset += 2 + len;
      }
    }
    return null;
  }

  public async Task<byte[]> Capture(JsonElement source, JsonElement? options = null)
  {
    var hasUrl = source.ValueKind == JsonValueKind.Object && source.TryGetProperty("url", out var urlEl) && urlEl.ValueKind == JsonValueKind.String;
    var hasHtml = source.ValueKind == JsonValueKind.Object && source.TryGetProperty("html", out var htmlEl) && htmlEl.ValueKind == JsonValueKind.String;
    if (hasUrl == hasHtml) throw new InvalidOperationException("Pass exactly one of \"url\" or \"html\".");

    string? url = hasUrl ? source.GetProperty("url").GetString()!.Trim() : null;
    string? html = hasHtml ? source.GetProperty("html").GetString()! : null;
    if (url is not null)
    {
      if (url.Length == 0 || url.Length > MaxUrlChars)
        throw new InvalidOperationException($"\"url\" must be 1-{MaxUrlChars} characters.");
      if (!Uri.TryCreate(url, UriKind.Absolute, out var parsed) || parsed.Scheme is not ("http" or "https"))
        throw new InvalidOperationException("\"url\" must be an absolute http(s) URL.");
    }
    if (html is not null)
    {
      if (html.Length == 0) throw new InvalidOperationException("\"html\" must be non-empty text.");
      if (html.Length > MaxHtmlChars) throw new InvalidOperationException($"\"html\" is over {MaxHtmlChars} characters.");
    }

    var width = 1280;
    var height = 800;
    var scale = 1.0;
    var format = "png";
    var quality = 80;
    var fullPage = false;
    var delayMs = 0;

    if (options.HasValue && options.Value.ValueKind == JsonValueKind.Object)
    {
      var opt = options.Value;
      if (opt.TryGetProperty("width", out var wEl) && wEl.ValueKind != JsonValueKind.Null && wEl.ValueKind != JsonValueKind.Undefined)
      {
        if (!wEl.TryGetInt32(out width) || width < MinViewport || width > MaxViewport)
          throw new InvalidOperationException($"\"options.width\" must be an integer from {MinViewport} to {MaxViewport}.");
      }
      if (opt.TryGetProperty("height", out var hEl) && hEl.ValueKind != JsonValueKind.Null && hEl.ValueKind != JsonValueKind.Undefined)
      {
        if (!hEl.TryGetInt32(out height) || height < MinViewport || height > MaxViewport)
          throw new InvalidOperationException($"\"options.height\" must be an integer from {MinViewport} to {MaxViewport}.");
      }
      if (opt.TryGetProperty("scale", out var sEl) && sEl.ValueKind != JsonValueKind.Null && sEl.ValueKind != JsonValueKind.Undefined)
      {
        if (!sEl.TryGetDouble(out scale) || !double.IsFinite(scale) || scale < 1 || scale > MaxScale)
          throw new InvalidOperationException($"\"options.scale\" must be a number from 1 to {MaxScale}.");
      }
      if (opt.TryGetProperty("format", out var fEl) && fEl.ValueKind != JsonValueKind.Null && fEl.ValueKind != JsonValueKind.Undefined)
      {
        format = fEl.GetString() ?? "";
        if (format is not ("png" or "jpeg"))
          throw new InvalidOperationException("\"options.format\" must be \"png\" or \"jpeg\".");
      }
      if (opt.TryGetProperty("quality", out var qEl) && qEl.ValueKind != JsonValueKind.Null && qEl.ValueKind != JsonValueKind.Undefined)
      {
        if (!qEl.TryGetInt32(out quality) || quality < 1 || quality > MaxQuality)
          throw new InvalidOperationException($"\"options.quality\" must be an integer from 1 to {MaxQuality}.");
      }
      if (opt.TryGetProperty("fullPage", out var fpEl) && fpEl.ValueKind != JsonValueKind.Null && fpEl.ValueKind != JsonValueKind.Undefined)
      {
        if (fpEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
          throw new InvalidOperationException("\"options.fullPage\" must be a boolean.");
        fullPage = fpEl.GetBoolean();
      }
      if (opt.TryGetProperty("delayMs", out var dEl) && dEl.ValueKind != JsonValueKind.Null && dEl.ValueKind != JsonValueKind.Undefined)
      {
        if (!dEl.TryGetInt32(out delayMs) || delayMs < 0 || delayMs > MaxDelayMs)
          throw new InvalidOperationException($"\"options.delayMs\" must be an integer from 0 to {MaxDelayMs}.");
      }
    }

    if (!fullPage && width * height * scale * scale > MaxPixels)
    {
      throw new InvalidOperationException(
        FormattableString.Invariant($"The capture is {width}×{height} at scale {scale} — over the {MaxPixels}-pixel budget. Reduce the viewport or the scale."));
    }

    if (!cfg.AllowPrivateNetworks && url is not null)
      await AssertPublicTargetAsync(url, admit);

    return await pageBackend.CaptureScreenshotAsync(url, html, width, height, scale, fullPage, format, quality, delayMs, cfg.AllowPrivateNetworks);
  }
}

public sealed record JimpImageConfig(int DefaultJpegQuality = 80);

public sealed class JimpImageProvider(JimpImageConfig? config = null) : IImageTransform
{
  public static readonly string[] SupportedFormats = ["jpeg", "png", "gif", "tiff"];
  private readonly int defaultJpegQuality = config?.DefaultJpegQuality ?? 80;

  public static string[] GetSupportedFormats() => SupportedFormats;

  private static InvalidOperationException UnsupportedFormatError(string format, string direction) =>
    new($"jimp does not support the \"{format}\" {direction} format — use @molecule/api-image-sharp for WebP/AVIF. jimp supports: {string.Join(", ", SupportedFormats)}.");

  private static MagickFormat ToMagickFormat(string format) => format.ToLowerInvariant() switch
  {
    "jpeg" => MagickFormat.Jpeg,
    "png" => MagickFormat.Png,
    "gif" => MagickFormat.Gif,
    "tiff" => MagickFormat.Tiff,
    _ => throw UnsupportedFormatError(format, "output"),
  };

  private static string? DetectUnsupportedInput(byte[] input)
  {
    if (input.Length < 12) return null;
    var first4 = Encoding.Latin1.GetString(input, 0, 4);
    var next4 = Encoding.Latin1.GetString(input, 4, 4);
    var third4 = Encoding.Latin1.GetString(input, 8, 4);
    if (first4 == "RIFF" && third4 == "WEBP") return "webp";
    if (next4 == "ftyp" && third4 is "avif" or "avis") return "avif";
    return null;
  }

  private static MagickImage LoadImage(byte[] input)
  {
    if (DetectUnsupportedInput(input) is { } unsupported)
      throw UnsupportedFormatError(unsupported, "input");
    return new MagickImage(input);
  }

  private static string FormatName(MagickFormat fmt) => fmt switch
  {
    MagickFormat.Jpeg or MagickFormat.Jpg or MagickFormat.Pjpeg => "jpeg",
    MagickFormat.Png or MagickFormat.Png8 or MagickFormat.Png24 or MagickFormat.Png32 or MagickFormat.Png64 => "png",
    MagickFormat.Gif or MagickFormat.Gif87 => "gif",
    MagickFormat.Tiff or MagickFormat.Tif or MagickFormat.Tiff64 => "tiff",
    MagickFormat.Bmp or MagickFormat.Bmp2 or MagickFormat.Bmp3 => "bmp",
    _ => "unknown",
  };

  public Task<JsonObject> Transform(byte[] image, JsonArray ops)
  {
    _ = (image, ops);
    throw new NotSupportedException("Jimp provider does not implement batch transform().");
  }

  public Task<byte[]> Resize(byte[] image, JsonObject options)
  {
    using var img = LoadImage(image);
    var w = options["width"]?.GetValue<int>();
    var h = options["height"]?.GetValue<int>();
    if (w.HasValue && h.HasValue)
      img.Resize(new MagickGeometry((uint)w.Value, (uint)h.Value) { IgnoreAspectRatio = true });
    else if (w.HasValue)
      img.Resize((uint)w.Value, 0);
    else if (h.HasValue)
      img.Resize(0, (uint)h.Value);
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Crop(byte[] image, JsonObject options)
  {
    using var img = LoadImage(image);
    var left = options["left"]?.GetValue<int>() ?? 0;
    var top = options["top"]?.GetValue<int>() ?? 0;
    var width = options["width"]!.GetValue<int>();
    var height = options["height"]!.GetValue<int>();
    img.Crop(new MagickGeometry(left, top, (uint)width, (uint)height));
    img.ResetPage();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> ConvertFormat(byte[] image, string format, int? quality = null)
  {
    var target = ToMagickFormat(format);
    using var img = LoadImage(image);
    img.Format = target;
    if (target == MagickFormat.Jpeg && quality.HasValue)
      img.Quality = (uint)Math.Clamp(quality.Value, 1, 100);
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Thumbnail(byte[] image, int size)
  {
    using var img = LoadImage(image);
    var ratio = Math.Max((double)size / img.Width, (double)size / img.Height);
    var newW = (uint)Math.Max(1, Math.Round(img.Width * ratio));
    var newH = (uint)Math.Max(1, Math.Round(img.Height * ratio));
    img.Resize(new MagickGeometry(newW, newH) { IgnoreAspectRatio = true });
    var x = (int)Math.Round((newW - size) / 2.0);
    var y = (int)Math.Round((newH - size) / 2.0);
    img.Crop(new MagickGeometry(x, y, (uint)size, (uint)size));
    img.ResetPage();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Optimize(byte[] image, JsonObject? options = null)
  {
    var requestedFmt = options?["format"]?.GetValue<string>();
    MagickFormat? target = requestedFmt is not null ? ToMagickFormat(requestedFmt) : null;
    using var img = LoadImage(image);
    if (target.HasValue) img.Format = target.Value;
    var quality = options?["quality"]?.GetValue<int>() ?? defaultJpegQuality;
    img.Quality = (uint)Math.Clamp(quality, 1, 100);
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Rotate(byte[] image, JsonObject options)
  {
    using var img = LoadImage(image);
    var angle = options["angle"] is JsonValue av ? Convert.ToDouble(av.GetValue<object>(), CultureInfo.InvariantCulture) : 0;
    img.Rotate(angle);
    img.ResetPage();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Flip(byte[] image)
  {
    using var img = LoadImage(image);
    img.Flip();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Flop(byte[] image)
  {
    using var img = LoadImage(image);
    img.Flop();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<JsonObject> GetMetadata(byte[] image)
  {
    using var img = LoadImage(image);
    return Task.FromResult(new JsonObject
    {
      ["width"] = (int)img.Width,
      ["height"] = (int)img.Height,
      ["format"] = FormatName(img.Format),
      ["size"] = image.Length,
      ["hasAlpha"] = img.HasAlpha,
    });
  }
}

public sealed record SharpImageConfig(
  int DefaultJpegQuality = 80,
  int DefaultWebpQuality = 80,
  int DefaultAvifQuality = 50,
  int DefaultPngCompression = 6,
  bool StripMetadata = true,
  bool Progressive = false);

public sealed class SharpImageProvider(SharpImageConfig? config = null) : IImageTransform
{
  private readonly SharpImageConfig cfg = config ?? new SharpImageConfig();

  private static MagickFormat ParseFormat(string format) => format.ToLowerInvariant() switch
  {
    "jpeg" or "jpg" => MagickFormat.Jpeg,
    "png" => MagickFormat.Png,
    "webp" => MagickFormat.WebP,
    "avif" => MagickFormat.Avif,
    "gif" => MagickFormat.Gif,
    "tiff" or "tif" => MagickFormat.Tiff,
    _ => throw new ArgumentException($"Unsupported image format: {format}", nameof(format)),
  };

  private static string FormatName(MagickFormat fmt) => fmt switch
  {
    MagickFormat.Jpeg or MagickFormat.Jpg or MagickFormat.Pjpeg => "jpeg",
    MagickFormat.Png or MagickFormat.Png8 or MagickFormat.Png24 or MagickFormat.Png32 or MagickFormat.Png64 => "png",
    MagickFormat.WebP => "webp",
    MagickFormat.Avif => "avif",
    MagickFormat.Gif or MagickFormat.Gif87 => "gif",
    MagickFormat.Tiff or MagickFormat.Tif or MagickFormat.Tiff64 => "tiff",
    _ => fmt.ToString().ToLowerInvariant(),
  };

  private void ApplyFormat(MagickImage img, string format, int? quality)
  {
    var fmt = ParseFormat(format);
    img.Format = fmt;
    switch (fmt)
    {
      case MagickFormat.Jpeg:
        img.Quality = (uint)Math.Clamp(quality ?? cfg.DefaultJpegQuality, 1, 100);
        if (cfg.Progressive) img.Settings.Interlace = Interlace.Plane;
        break;
      case MagickFormat.WebP:
        img.Quality = (uint)Math.Clamp(quality ?? cfg.DefaultWebpQuality, 1, 100);
        break;
      case MagickFormat.Avif:
        img.Quality = (uint)Math.Clamp(quality ?? cfg.DefaultAvifQuality, 1, 100);
        break;
      case MagickFormat.Tiff:
        img.Quality = (uint)Math.Clamp(quality ?? cfg.DefaultJpegQuality, 1, 100);
        break;
      case MagickFormat.Png:
        img.Settings.SetDefine(MagickFormat.Png, "compression-level", cfg.DefaultPngCompression.ToString(CultureInfo.InvariantCulture));
        if (cfg.Progressive) img.Settings.Interlace = Interlace.Png;
        break;
    }
  }

  public Task<JsonObject> Transform(byte[] image, JsonArray ops)
  {
    _ = (image, ops);
    throw new NotSupportedException("Sharp provider does not implement batch transform().");
  }

  public Task<byte[]> Resize(byte[] image, JsonObject options)
  {
    using var img = new MagickImage(image);
    img.AutoOrient();
    var w = options["width"]?.GetValue<int>();
    var h = options["height"]?.GetValue<int>();
    var fit = options["fit"]?.GetValue<string>() ?? "cover";
    var withoutEnlargement = options["withoutEnlargement"]?.GetValue<bool>() ?? false;

    if (w.HasValue || h.HasValue)
    {
      if (withoutEnlargement && (!w.HasValue || w.Value >= img.Width) && (!h.HasValue || h.Value >= img.Height))
      {
        // Keep original dimensions
      }
      else if (w.HasValue && h.HasValue && fit == "cover")
      {
        var ratio = Math.Max((double)w.Value / img.Width, (double)h.Value / img.Height);
        var nw = (uint)Math.Max(1, Math.Round(img.Width * ratio));
        var nh = (uint)Math.Max(1, Math.Round(img.Height * ratio));
        img.Resize(new MagickGeometry(nw, nh) { IgnoreAspectRatio = true });
        img.Crop(new MagickGeometry((int)((nw - w.Value) / 2), (int)((nh - h.Value) / 2), (uint)w.Value, (uint)h.Value));
        img.ResetPage();
      }
      else if (w.HasValue && h.HasValue && fit == "fill")
      {
        img.Resize(new MagickGeometry((uint)w.Value, (uint)h.Value) { IgnoreAspectRatio = true });
      }
      else
      {
        img.Resize(new MagickGeometry((uint)(w ?? 0), (uint)(h ?? 0)));
      }
    }

    if (cfg.StripMetadata) img.Strip();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Crop(byte[] image, JsonObject options)
  {
    using var img = new MagickImage(image);
    var left = options["left"]?.GetValue<int>() ?? 0;
    var top = options["top"]?.GetValue<int>() ?? 0;
    var width = options["width"]!.GetValue<int>();
    var height = options["height"]!.GetValue<int>();
    img.Crop(new MagickGeometry(left, top, (uint)width, (uint)height));
    img.ResetPage();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> ConvertFormat(byte[] image, string format, int? quality = null)
  {
    using var img = new MagickImage(image);
    ApplyFormat(img, format, quality);
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Thumbnail(byte[] image, int size) =>
    Resize(image, new JsonObject { ["width"] = size, ["height"] = size, ["fit"] = "cover" });

  public Task<byte[]> Optimize(byte[] image, JsonObject? options = null)
  {
    using var img = new MagickImage(image);
    img.AutoOrient();
    var fmt = options?["format"]?.GetValue<string>() ?? FormatName(img.Format);
    var quality = options?["quality"]?.GetValue<int>();
    ApplyFormat(img, fmt, quality);
    var strip = options?["stripMetadata"]?.GetValue<bool>() ?? cfg.StripMetadata;
    if (strip) img.Strip();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Rotate(byte[] image, JsonObject options)
  {
    using var img = new MagickImage(image);
    var angle = options["angle"] is JsonValue av ? Convert.ToDouble(av.GetValue<object>(), CultureInfo.InvariantCulture) : 0;
    if (options["background"]?.GetValue<string>() is { Length: > 0 } bg)
      img.BackgroundColor = new MagickColor(bg);
    img.Rotate(angle);
    img.ResetPage();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Flip(byte[] image)
  {
    using var img = new MagickImage(image);
    img.Flip();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<byte[]> Flop(byte[] image)
  {
    using var img = new MagickImage(image);
    img.Flop();
    return Task.FromResult(img.ToByteArray());
  }

  public Task<JsonObject> GetMetadata(byte[] image)
  {
    using var img = new MagickImage(image);
    var obj = new JsonObject
    {
      ["width"] = (int)img.Width,
      ["height"] = (int)img.Height,
      ["format"] = FormatName(img.Format),
      ["size"] = image.Length,
      ["hasAlpha"] = img.HasAlpha,
      ["channels"] = (int)img.ChannelCount,
    };
    if ((int)img.Orientation != 0)
      obj["orientation"] = (int)img.Orientation;
    return Task.FromResult(obj);
  }
}
