using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record CanvasLayer(
  string Kind,
  double X = 0,
  double Y = 0,
  double Width = 0,
  double Height = 0,
  double Radius = 0,
  double X1 = 0,
  double Y1 = 0,
  double X2 = 0,
  double Y2 = 0,
  string? D = null,
  string? Text = null,
  string? FontFamily = null,
  double? FontSize = null,
  string? FontWeight = null,
  bool Italic = false,
  string? Align = null,
  string? Baseline = null,
  string? Src = null,
  string? Data = null,
  byte[]? Buffer = null,
  string? MimeType = null,
  string? Fill = null,
  string? Stroke = null,
  double? StrokeWidth = null,
  double? Rotation = null,
  double? ScaleX = null,
  double? ScaleY = null,
  double? Opacity = null,
  IReadOnlyList<CanvasLayer>? Children = null);

public sealed record CanvasDocument(double Width, double Height, IReadOnlyList<CanvasLayer> Layers, string? Background = null);

public sealed record CanvasRenderOptions(string Format, double? Width = null, double? Height = null, double? Dpi = null);

public sealed record CanvasRenderResult(byte[] Buffer, string ContentType, string Extension);

public static class CanvasRender
{
  public const string PngContentType = "image/png";
  public const string SvgContentType = "image/svg+xml";
  public const string PdfContentType = "application/pdf";

  public static CanvasRenderResult RenderDocument(CanvasDocument doc, CanvasRenderOptions options) => options.Format switch
  {
    "svg" => new(RenderSvg(doc, options), SvgContentType, "svg"),
    "pdf" => new(RenderPdf(doc, options), PdfContentType, "pdf"),
    "png" => new(RenderPng(doc, options), PngContentType, "png"),
    _ => throw new ArgumentException($"Unsupported format: {options.Format}"),
  };

  public static byte[] RenderSvg(CanvasDocument doc, CanvasRenderOptions options)
  {
    var targetWidth = options.Width ?? doc.Width;
    var targetHeight = options.Height ?? doc.Height;
    var sb = new StringBuilder();
    sb.Append($"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{Num(targetWidth)}\" height=\"{Num(targetHeight)}\" viewBox=\"0 0 {Num(doc.Width)} {Num(doc.Height)}\">");
    if (!string.IsNullOrEmpty(doc.Background))
      sb.Append($"<rect x=\"0\" y=\"0\" width=\"{Num(doc.Width)}\" height=\"{Num(doc.Height)}\" fill=\"{EscapeAttr(doc.Background)}\"/>");
    foreach (var layer in doc.Layers) sb.Append(LayerToSvg(layer));
    sb.Append("</svg>");
    return Encoding.UTF8.GetBytes(sb.ToString());
  }

  public static byte[] RenderPdf(CanvasDocument doc, CanvasRenderOptions options)
  {
    var targetWidth = options.Width ?? doc.Width;
    var targetHeight = options.Height ?? doc.Height;
    var svgBuffer = RenderSvg(doc, options);

    var lines = new List<string>();
    if (!string.IsNullOrEmpty(doc.Background))
    {
      var (r, g, b) = ParsePdfColor(doc.Background);
      lines.Add($"{Num(r)} {Num(g)} {Num(b)} rg");
      lines.Add($"0 0 {Num(targetWidth)} {Num(targetHeight)} re f");
    }
    lines.Add("BT");
    lines.Add("/F1 12 Tf");
    lines.Add($"1 0 0 1 12 {Num(targetHeight - 24)} Tm");
    lines.Add($"({EscapePdfString($"canvas ({doc.Layers.Count} layers)")}) Tj");
    lines.Add("ET");
    var contentStream = string.Join('\n', lines);

    var objects = new List<string>();
    var offsets = new List<int>();
    var body = new StringBuilder("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n");

    int PushObject(string content)
    {
      var id = objects.Count + 1;
      offsets.Add(Encoding.Latin1.GetByteCount(body.ToString()));
      var wrapped = $"{id} 0 obj\n{content}\nendobj\n";
      objects.Add(wrapped);
      body.Append(wrapped);
      return id;
    }

    var catalogId = PushObject("<< /Type /Catalog /Pages 2 0 R >>");
    var pagesId = PushObject("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    PushObject($"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {Num(targetWidth)} {Num(targetHeight)}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>");
    PushObject($"<< /Length {Encoding.Latin1.GetByteCount(contentStream)} >>\nstream\n{contentStream}\nendstream");
    PushObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    PushObject($"<< /Type /EmbeddedFile /Subtype /image#2Bsvg+xml /Length {svgBuffer.Length} >>\nstream\n{Encoding.Latin1.GetString(svgBuffer)}\nendstream");

    var xrefStart = Encoding.Latin1.GetByteCount(body.ToString());
    body.Append($"xref\n0 {objects.Count + 1}\n");
    body.Append("0000000000 65535 f \n");
    foreach (var offset in offsets) body.Append($"{offset:D10} 00000 n \n");
    body.Append($"trailer\n<< /Size {objects.Count + 1} /Root {catalogId} 0 R /Info {pagesId} 0 R >>\n");
    body.Append($"startxref\n{xrefStart}\n%%EOF\n");
    return Encoding.Latin1.GetBytes(body.ToString());
  }

  public static byte[] RenderPng(CanvasDocument doc, CanvasRenderOptions options)
  {
    var w = Math.Max(1, (int)Math.Round(options.Width ?? doc.Width));
    var h = Math.Max(1, (int)Math.Round(options.Height ?? doc.Height));
    var scaleX = doc.Width > 0 ? w / doc.Width : 1.0;
    var scaleY = doc.Height > 0 ? h / doc.Height : 1.0;
    var raw = new RawImage(new byte[w * h * 4], w, h);

    if (!string.IsNullOrEmpty(doc.Background))
    {
      var bg = ImageCompositor.ParseCssColor(doc.Background) ?? new RgbaColor(255, 255, 255, 255);
      for (int i = 0; i < w * h; i++)
      {
        raw.Data[i * 4] = bg.R;
        raw.Data[i * 4 + 1] = bg.G;
        raw.Data[i * 4 + 2] = bg.B;
        raw.Data[i * 4 + 3] = bg.A;
      }
    }

    void DrawLayer(CanvasLayer layer, double ox, double oy)
    {
      if (layer.Kind == "group" && layer.Children != null)
      {
        foreach (var child in layer.Children) DrawLayer(child, ox + layer.X, oy + layer.Y);
        return;
      }
      if (layer.Kind == "rect" && !string.IsNullOrEmpty(layer.Fill))
      {
        var c = ImageCompositor.ParseCssColor(layer.Fill) ?? new RgbaColor(0, 0, 0, 255);
        var px = new[] { c.R, c.G, c.B, c.A };
        int x0 = Math.Max(0, (int)Math.Floor((ox + layer.X) * scaleX));
        int y0 = Math.Max(0, (int)Math.Floor((oy + layer.Y) * scaleY));
        int x1 = Math.Min(w, (int)Math.Ceiling((ox + layer.X + layer.Width) * scaleX));
        int y1 = Math.Min(h, (int)Math.Ceiling((oy + layer.Y + layer.Height) * scaleY));
        for (int y = y0; y < y1; y++)
          for (int x = x0; x < x1; x++)
            ImageCompositor.ComposePixel("normal", layer.Opacity ?? 1.0, raw.Data, (y * w + x) * 4, px, 0);
      }
    }

    foreach (var layer in doc.Layers) DrawLayer(layer, 0, 0);
    return ImageCompositor.EncodePng(raw);
  }

  static string LayerToSvg(CanvasLayer layer) => layer.Kind switch
  {
    "rect" => RectSvg(layer),
    "ellipse" => EllipseSvg(layer),
    "line" => LineSvg(layer),
    "path" => $"<path d=\"{EscapeAttr(layer.D ?? "")}\"{ShapeAttrs(layer.Fill, layer.Stroke, layer.StrokeWidth)}{TransformAttr(layer)}/>",
    "text" => TextSvg(layer),
    "image" => ImageSvg(layer),
    "group" => $"<g{TransformAttr(layer)}>{string.Concat((layer.Children ?? []).Select(LayerToSvg))}</g>",
    _ => throw new ArgumentException($"Unknown layer kind: {layer.Kind}"),
  };

  static string RectSvg(CanvasLayer layer)
  {
    var radius = layer.Radius > 0 ? $" rx=\"{Num(layer.Radius)}\" ry=\"{Num(layer.Radius)}\"" : "";
    return $"<rect x=\"{Num(layer.X)}\" y=\"{Num(layer.Y)}\" width=\"{Num(layer.Width)}\" height=\"{Num(layer.Height)}\"{radius}{ShapeAttrs(layer.Fill, layer.Stroke, layer.StrokeWidth)}{TransformAttr(layer)}/>";
  }

  static string EllipseSvg(CanvasLayer layer)
  {
    var cx = layer.X + layer.Width / 2.0;
    var cy = layer.Y + layer.Height / 2.0;
    return $"<ellipse cx=\"{Num(cx)}\" cy=\"{Num(cy)}\" rx=\"{Num(layer.Width / 2.0)}\" ry=\"{Num(layer.Height / 2.0)}\"{ShapeAttrs(layer.Fill, layer.Stroke, layer.StrokeWidth)}{TransformAttr(layer)}/>";
  }

  static string LineSvg(CanvasLayer layer) =>
    $"<line x1=\"{Num(layer.X1)}\" y1=\"{Num(layer.Y1)}\" x2=\"{Num(layer.X2)}\" y2=\"{Num(layer.Y2)}\"{ShapeAttrs(null, layer.Stroke, layer.StrokeWidth)}{TransformAttr(layer)}/>";

  static string TextSvg(CanvasLayer layer)
  {
    var family = layer.FontFamily ?? "sans-serif";
    var size = layer.FontSize ?? 16;
    var weight = layer.FontWeight ?? "normal";
    var style = layer.Italic ? " font-style=\"italic\"" : "";
    var fill = $" fill=\"{EscapeAttr(layer.Fill ?? "#000000")}\"";
    var stroke = !string.IsNullOrEmpty(layer.Stroke)
      ? $" stroke=\"{EscapeAttr(layer.Stroke)}\" stroke-width=\"{Num(layer.StrokeWidth ?? 1)}\""
      : "";
    var align = layer.Align switch { "center" => "middle", "right" => "end", _ => "start" };
    var baseline = layer.Baseline switch { "top" => "hanging", "middle" => "middle", "bottom" => "text-after-edge", _ => "alphabetic" };
    return $"<text x=\"{Num(layer.X)}\" y=\"{Num(layer.Y)}\" font-family=\"{EscapeAttr(family)}\" font-size=\"{Num(size)}\" font-weight=\"{EscapeAttr(weight)}\"{style}{fill}{stroke} text-anchor=\"{align}\" dominant-baseline=\"{baseline}\"{TransformAttr(layer)}>{EscapeText(layer.Text ?? "")}</text>";
  }

  static string ImageSvg(CanvasLayer layer)
  {
    var count = (layer.Src != null ? 1 : 0) + (layer.Data != null ? 1 : 0) + (layer.Buffer != null ? 1 : 0);
    if (count == 0) throw new ArgumentException("image layer requires one of: src, data, buffer");
    if (count > 1) throw new ArgumentException("image layer accepts only one of: src, data, buffer");
    string href = layer.Src != null
      ? layer.Src
      : layer.Data != null
        ? (layer.Data.StartsWith("data:", StringComparison.Ordinal) ? layer.Data : "data:" + layer.Data)
        : $"data:{layer.MimeType ?? "image/png"};base64,{Convert.ToBase64String(layer.Buffer!)}";
    return $"<image x=\"{Num(layer.X)}\" y=\"{Num(layer.Y)}\" width=\"{Num(layer.Width)}\" height=\"{Num(layer.Height)}\" href=\"{EscapeAttr(href)}\"{TransformAttr(layer)}/>";
  }

  static string ShapeAttrs(string? fill, string? stroke, double? strokeWidth)
  {
    var outStr = !string.IsNullOrEmpty(fill) ? $" fill=\"{EscapeAttr(fill)}\"" : " fill=\"none\"";
    if (!string.IsNullOrEmpty(stroke))
      outStr += $" stroke=\"{EscapeAttr(stroke)}\" stroke-width=\"{Num(strokeWidth ?? 1)}\"";
    return outStr;
  }

  static string TransformAttr(CanvasLayer t)
  {
    var parts = new List<string>();
    if (t.X != 0 || t.Y != 0) parts.Add($"translate({Num(t.X)},{Num(t.Y)})");
    if (t.Rotation is { } rot && rot != 0) parts.Add($"rotate({Num(rot)})");
    if (t.ScaleX.HasValue || t.ScaleY.HasValue) parts.Add($"scale({Num(t.ScaleX ?? 1)},{Num(t.ScaleY ?? 1)})");
    var attr = parts.Count > 0 ? $" transform=\"{string.Join(' ', parts)}\"" : "";
    if (t.Opacity is { } op && op != 1) attr += $" opacity=\"{Num(op)}\"";
    return attr;
  }

  static (double R, double G, double B) ParsePdfColor(string color)
  {
    if (Regex.IsMatch(color, @"^#(?:[\da-f]{3}|[\da-f]{6})$", RegexOptions.IgnoreCase))
    {
      var hex = color[1..];
      if (hex.Length == 3)
        return (Convert.ToInt32(new string(hex[0], 2), 16) / 255.0, Convert.ToInt32(new string(hex[1], 2), 16) / 255.0, Convert.ToInt32(new string(hex[2], 2), 16) / 255.0);
      return (Convert.ToInt32(hex[..2], 16) / 255.0, Convert.ToInt32(hex[2..4], 16) / 255.0, Convert.ToInt32(hex[4..6], 16) / 255.0);
    }
    var m = Regex.Match(color, @"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)");
    if (m.Success)
      return (double.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) / 255.0, double.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) / 255.0, double.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture) / 255.0);
    return (1, 1, 1);
  }

  static string Num(double value)
  {
    if (Math.Floor(value) == value && double.IsFinite(value))
      return ((long)value).ToString(CultureInfo.InvariantCulture);
    return value.ToString("0.####", CultureInfo.InvariantCulture);
  }

  static string EscapeAttr(string value) => value.Replace("&", "&amp;").Replace("\"", "&quot;").Replace("<", "&lt;");
  static string EscapeText(string value) => value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");
  static string EscapePdfString(string value) => value.Replace("\\", "\\\\").Replace("(", "\\(").Replace(")", "\\)");
}
