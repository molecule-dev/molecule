using System.IO.Compression;
using System.Security;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record SlideElement(
  string Kind,
  double X = 0.5,
  double Y = 0.5,
  double W = 4.0,
  double H = 1.0,
  string? Body = null,
  string? Text = null,
  string? Shape = null,
  string? Fill = null,
  string? Src = null,
  byte[]? Bytes = null,
  string? MimeType = null);

public sealed record PptxSlide(
  IReadOnlyList<SlideElement>? Elements = null,
  string? Layout = null,
  string? Background = null,
  string? Notes = null);

public sealed record PptxDeck(
  IReadOnlyList<PptxSlide> Slides,
  string? Title = null,
  string? Author = null,
  string? Subject = null,
  string? Company = null);

public sealed record ExportPptxResult(byte[] Buffer, string Filename, string ContentType);

public static class ExportPptx
{
  public const string PptxContentType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

  static readonly HashSet<string> HeifBrands = new(StringComparer.Ordinal)
  {
    "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1",
  };

  static string LabelFor(string id) => id switch
  {
    "icns" => "ICNS (macOS icon bundle)",
    "jxl" => "JPEG XL",
    "heif" => "HEIF/HEIC",
    _ => id,
  };

  public static string? SniffBlockedFormat(ReadOnlySpan<byte> bytes)
  {
    if (bytes.Length >= 4)
    {
      if (bytes[0] == 0x69 && bytes[1] == 0x63 && bytes[2] == 0x6E && bytes[3] == 0x73) return "icns";
      if (bytes[0] == 0xFF && bytes[1] == 0x0A) return "jxl";
    }
    if (bytes.Length >= 12)
    {
      var box = Encoding.ASCII.GetString(bytes.Slice(4, 4));
      var brand = Encoding.ASCII.GetString(bytes.Slice(8, 4));
      if (box == "ftyp")
      {
        if (brand == "jxl ") return "jxl";
        if (HeifBrands.Contains(brand)) return "heif";
      }
    }
    return null;
  }

  public static string? BlockedFormatFromLabel(string? label)
  {
    if (string.IsNullOrEmpty(label)) return null;
    var l = label.ToLowerInvariant();
    if (Regex.IsMatch(l, @"(^|[./])icns\b") || l.Contains("image/x-icns", StringComparison.Ordinal)) return "icns";
    if (Regex.IsMatch(l, @"(^|[./])jxl\b") || l.Contains("image/jxl", StringComparison.Ordinal)) return "jxl";
    if (Regex.IsMatch(l, @"(^|[./])(heic|heif)\b") || l.Contains("image/heic", StringComparison.Ordinal) || l.Contains("image/heif", StringComparison.Ordinal)) return "heif";
    return null;
  }

  public static void AssertSafeImageFormat(byte[]? bytes = null, string? mimeType = null, string? src = null)
  {
    var found = (bytes != null ? SniffBlockedFormat(bytes) : null)
      ?? BlockedFormatFromLabel(mimeType)
      ?? BlockedFormatFromLabel(src);
    if (found == null) return;
    throw new InvalidOperationException(
      $"Unsupported image format: {LabelFor(found)}. Deck export refuses it because the " +
      "image measurement library has an unpatched denial-of-service flaw in that parser " +
      "(GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq). Convert the image to PNG or JPEG.");
  }

  public static string? SniffImageMime(ReadOnlySpan<byte> bytes)
  {
    if (bytes.Length >= 4 && bytes[0] == 0x89 && Encoding.ASCII.GetString(bytes.Slice(1, 3)) == "PNG") return "image/png";
    if (bytes.Length >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF) return "image/jpeg";
    if (bytes.Length >= 6 && Encoding.ASCII.GetString(bytes.Slice(0, 6)) is "GIF87a" or "GIF89a") return "image/gif";
    if (bytes.Length >= 12 && Encoding.ASCII.GetString(bytes.Slice(0, 4)) == "RIFF" && Encoding.ASCII.GetString(bytes.Slice(8, 4)) == "WEBP") return "image/webp";
    if (bytes.Length >= 2 && Encoding.ASCII.GetString(bytes.Slice(0, 2)) == "BM") return "image/bmp";
    var headLen = Math.Min(bytes.Length, 256);
    var head = Encoding.ASCII.GetString(bytes.Slice(0, headLen)).TrimStart();
    if (head.StartsWith('<') && Regex.IsMatch(head, @"<svg[\s>]")) return "image/svg+xml";
    return null;
  }

  public static string SanitizeFilename(string name)
  {
    var cleaned = Regex.Replace(name, @"[\x00-\x1f\x7f<>:""/\\|?*]+", " ");
    cleaned = Regex.Replace(cleaned, @"\s+", " ").Trim();
    if (cleaned.Length == 0) cleaned = "deck";
    if (!cleaned.EndsWith(".pptx", StringComparison.OrdinalIgnoreCase)) cleaned += ".pptx";
    return cleaned;
  }

  public static ExportPptxResult Export(PptxDeck deck, string? filename = null)
  {
    if (deck.Slides == null) throw new ArgumentException("exportPptx: deck.slides must be an array");
    foreach (var slide in deck.Slides)
    {
      if (slide.Elements == null) continue;
      foreach (var el in slide.Elements)
      {
        if (el.Kind == "image")
          AssertSafeImageFormat(el.Bytes, el.MimeType, el.Src);
      }
    }

    var layoutHint = deck.Slides.FirstOrDefault(s => !string.IsNullOrEmpty(s.Layout))?.Layout ?? "widescreen";
    var cx = layoutHint == "standard" ? 9144000 : 12192000;
    var cy = 6858000;

    using var ms = new MemoryStream();
    using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
    {
      var slideOverrides = new StringBuilder();
      var presRels = new StringBuilder();
      var sldIdLst = new StringBuilder();

      for (int i = 0; i < deck.Slides.Count; i++)
      {
        var num = i + 1;
        slideOverrides.Append($"<Override PartName=\"/ppt/slides/slide{num}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>");
        presRels.Append($"<Relationship Id=\"rId{num}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide{num}.xml\"/>");
        sldIdLst.Append($"<p:sldId id=\"{256 + i}\" r:id=\"rId{num}\"/>");

        var slide = deck.Slides[i];
        var shapesXml = new StringBuilder();
        var spId = 2;
        foreach (var el in slide.Elements ?? [])
        {
          if (el.Kind == "text")
          {
            var text = SecurityElement.Escape(el.Body ?? el.Text ?? "") ?? "";
            shapesXml.Append($"<p:sp><p:nvSpPr><p:cNvPr id=\"{spId++}\" name=\"Text {spId}\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>");
          }
        }
        WriteText(zip, $"ppt/slides/slide{num}.xml",
          $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{shapesXml}</p:spTree></p:cSld></p:sld>");
      }

      WriteText(zip, "[Content_Types].xml",
        $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>{slideOverrides}</Types>");
      WriteText(zip, "_rels/.rels",
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/></Relationships>");
      WriteText(zip, "ppt/presentation.xml",
        $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:sldIdLst>{sldIdLst}</p:sldIdLst><p:sldSz cx=\"{cx}\" cy=\"{cy}\"/><p:notesSz cx=\"6858000\" cy=\"9144000\"/></p:presentation>");
      WriteText(zip, "ppt/_rels/presentation.xml.rels",
        $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">{presRels}</Relationships>");
      WriteText(zip, "docProps/core.xml",
        $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>{SecurityElement.Escape(deck.Title ?? "")}</dc:title><dc:creator>{SecurityElement.Escape(deck.Author ?? "")}</dc:creator><dc:subject>{SecurityElement.Escape(deck.Subject ?? "")}</dc:subject></cp:coreProperties>");
    }

    return new(ms.ToArray(), SanitizeFilename(filename ?? deck.Title ?? "deck"), PptxContentType);
  }

  static void WriteText(ZipArchive zip, string path, string xml)
  {
    var entry = zip.CreateEntry(path, CompressionLevel.Optimal);
    using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(false));
    writer.Write(xml);
  }
}
