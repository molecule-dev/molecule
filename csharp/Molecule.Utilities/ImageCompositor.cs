using System.Buffers.Binary;
using System.Globalization;
using System.IO.Compression;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public readonly record struct RgbaColor(byte R, byte G, byte B, byte A);

public sealed record RawImage(byte[] Data, int Width, int Height);

public sealed record LayerPosition(double X, double Y, int? Width = null, int? Height = null);

public sealed record GradientStop(double Offset, string Color);

public sealed record GradientSpec(
  string Type,
  IReadOnlyList<GradientStop> Stops,
  double X0 = 0,
  double Y0 = 0,
  double X1 = 1,
  double Y1 = 0,
  double Cx = 0.5,
  double Cy = 0.5,
  double R = 0.5);

public sealed record LayerMask(byte[] Data, int Width, int Height);

public sealed record CompositeLayer(
  string Kind,
  LayerPosition Position,
  double Opacity = 1.0,
  string BlendMode = "normal",
  LayerMask? Mask = null,
  string? Color = null,
  GradientSpec? Gradient = null,
  byte[]? Src = null);

public sealed record LayeredImage(
  int Width,
  int Height,
  IReadOnlyList<CompositeLayer> Layers,
  string? Background = null);

public interface IRasterCodec
{
  Task<RawImage> DecodeAsync(byte[] buffer);
  Task<byte[]> EncodeAsync(RawImage raw, string format, int? quality = null);
  Task<RawImage> ResizeRawAsync(RawImage raw, int width, int height);
}

public static class ImageCompositor
{
  static readonly Regex HexPattern = new(@"^#([0-9a-f]{3,8})$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex RgbPattern = new(@"^rgba?\(\s*([^)]+)\)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  public static double Clamp(double value, double lo, double hi) => value < lo ? lo : value > hi ? hi : value;

  public static int ClampByte(double value) => (int)Clamp(Math.Floor(value + 0.5), 0, 255);

  static int JsRound(double value) => (int)Math.Floor(value + 0.5);

  public static RgbaColor? ParseCssColor(string? input)
  {
    if (string.IsNullOrEmpty(input)) return null;
    var value = input.Trim().ToLowerInvariant();
    if (value == "transparent") return new(0, 0, 0, 0);
    if (value == "black") return new(0, 0, 0, 255);
    if (value == "white") return new(255, 255, 255, 255);

    var hex = HexPattern.Match(value);
    if (hex.Success)
    {
      var body = hex.Groups[1].Value;
      if (body.Length is 3 or 4)
      {
        byte r = Convert.ToByte(new string(body[0], 2), 16);
        byte g = Convert.ToByte(new string(body[1], 2), 16);
        byte b = Convert.ToByte(new string(body[2], 2), 16);
        byte a = body.Length == 4 ? Convert.ToByte(new string(body[3], 2), 16) : (byte)255;
        return new(r, g, b, a);
      }
      if (body.Length is 6 or 8)
      {
        byte r = Convert.ToByte(body[..2], 16);
        byte g = Convert.ToByte(body[2..4], 16);
        byte b = Convert.ToByte(body[4..6], 16);
        byte a = body.Length == 8 ? Convert.ToByte(body[6..8], 16) : (byte)255;
        return new(r, g, b, a);
      }
      return null;
    }

    var rgb = RgbPattern.Match(value);
    if (rgb.Success)
    {
      var parts = Regex.Split(rgb.Groups[1].Value, @"[\s,/]+").Where(p => p.Length > 0).ToArray();
      if (parts.Length is < 3 or > 4) return null;
      var r = ParseChannel(parts[0]);
      var g = ParseChannel(parts[1]);
      var b = ParseChannel(parts[2]);
      var a = parts.Length == 4 ? ParseAlpha(parts[3]) : (byte?)255;
      if (r is null || g is null || b is null || a is null) return null;
      return new(r.Value, g.Value, b.Value, a.Value);
    }

    return null;
  }

  static byte? ParseChannel(string token)
  {
    if (token.EndsWith('%'))
    {
      if (!double.TryParse(token[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var pct) || !double.IsFinite(pct)) return null;
      return (byte)ClampByte(pct / 100.0 * 255.0);
    }
    if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) || !double.IsFinite(n)) return null;
    return (byte)ClampByte(n);
  }

  static byte? ParseAlpha(string token)
  {
    if (token.EndsWith('%'))
    {
      if (!double.TryParse(token[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var pct) || !double.IsFinite(pct)) return null;
      return (byte)ClampByte(pct / 100.0 * 255.0);
    }
    if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) || !double.IsFinite(n)) return null;
    return (byte)ClampByte(n * 255.0);
  }

  public static RgbaColor LerpRgba(RgbaColor a, RgbaColor b, double t)
  {
    var k = Clamp(t, 0, 1);
    return new(
      (byte)JsRound(a.R + (b.R - a.R) * k),
      (byte)JsRound(a.G + (b.G - a.G) * k),
      (byte)JsRound(a.B + (b.B - a.B) * k),
      (byte)JsRound(a.A + (b.A - a.A) * k));
  }

  public static int BlendChannel(string mode, int s, int d) => mode switch
  {
    "normal" => s,
    "multiply" => JsRound(s * d / 255.0),
    "screen" => JsRound(255.0 - (255 - s) * (255 - d) / 255.0),
    "overlay" => d < 128
      ? JsRound(2.0 * s * d / 255.0)
      : JsRound(255.0 - 2.0 * (255 - s) * (255 - d) / 255.0),
    _ => s,
  };

  public static void ComposePixel(string mode, double srcOpacity, byte[] dst, int dstOffset, byte[] src, int srcOffset)
  {
    int sR = src[srcOffset];
    int sG = src[srcOffset + 1];
    int sB = src[srcOffset + 2];
    int sAByte = src[srcOffset + 3];

    var sA = (sAByte / 255.0) * Clamp(srcOpacity, 0, 1);
    if (sA <= 0) return;

    int dR = dst[dstOffset];
    int dG = dst[dstOffset + 1];
    int dB = dst[dstOffset + 2];
    var dA = dst[dstOffset + 3] / 255.0;

    int bR = BlendChannel(mode, sR, dR);
    int bG = BlendChannel(mode, sG, dG);
    int bB = BlendChannel(mode, sB, dB);

    var outA = sA + dA * (1.0 - sA);
    if (outA <= 0)
    {
      dst[dstOffset] = dst[dstOffset + 1] = dst[dstOffset + 2] = dst[dstOffset + 3] = 0;
      return;
    }

    var outR = (bR * sA + dR * dA * (1.0 - sA)) / outA;
    var outG = (bG * sA + dG * dA * (1.0 - sA)) / outA;
    var outB = (bB * sA + dB * dA * (1.0 - sA)) / outA;

    dst[dstOffset] = (byte)ClampByte(outR);
    dst[dstOffset + 1] = (byte)ClampByte(outG);
    dst[dstOffset + 2] = (byte)ClampByte(outB);
    dst[dstOffset + 3] = (byte)ClampByte(outA * 255.0);
  }

  public static async Task<RawImage> CompositeRgbaAsync(LayeredImage doc, IRasterCodec? raster = null)
  {
    if (doc.Width <= 0) throw new ArgumentException("LayeredImage.width must be a positive integer");
    if (doc.Height <= 0) throw new ArgumentException("LayeredImage.height must be a positive integer");

    var baseImg = new RawImage(new byte[doc.Width * doc.Height * 4], doc.Width, doc.Height);
    if (!string.IsNullOrEmpty(doc.Background))
      FillRect(baseImg, ParseCssColor(doc.Background) ?? new(0, 0, 0, 0), 0, 0, doc.Width, doc.Height);

    foreach (var layer in doc.Layers)
    {
      var layerRaster = await RasterizeLayerAsync(layer, raster);
      if (layerRaster == null) continue;
      if (layer.Mask != null) ApplyMask(layerRaster, layer.Mask);
      PaintLayer(baseImg, layerRaster, layer);
    }

    return baseImg;
  }

  static async Task<RawImage?> RasterizeLayerAsync(CompositeLayer layer, IRasterCodec? raster)
  {
    if (layer.Kind == "image")
    {
      if (layer.Src == null || raster == null) return null;
      var decoded = await raster.DecodeAsync(layer.Src);
      var targetW = layer.Position.Width ?? decoded.Width;
      var targetH = layer.Position.Height ?? decoded.Height;
      if (targetW <= 0 || targetH <= 0) return null;
      return targetW == decoded.Width && targetH == decoded.Height
        ? decoded
        : await raster.ResizeRawAsync(decoded, targetW, targetH);
    }
    var width = Math.Max(0, layer.Position.Width ?? 0);
    var height = Math.Max(0, layer.Position.Height ?? 0);
    if (width <= 0 || height <= 0) return null;
    var outImg = new RawImage(new byte[width * height * 4], width, height);
    if (layer.Kind == "fill")
    {
      FillRect(outImg, ParseCssColor(layer.Color) ?? new(0, 0, 0, 0), 0, 0, width, height);
      return outImg;
    }
    if (layer.Kind == "gradient" && layer.Gradient != null)
    {
      PaintGradient(outImg, layer.Gradient);
      return outImg;
    }
    return null;
  }

  static void PaintGradient(RawImage img, GradientSpec gradient)
  {
    var stops = gradient.Stops
      .OrderBy(s => s.Offset)
      .Select(s => (Offset: Clamp(s.Offset, 0, 1), Color: ParseCssColor(s.Color) ?? new RgbaColor(0, 0, 0, 0)))
      .ToArray();
    if (stops.Length == 0) return;

    for (int y = 0; y < img.Height; y++)
    {
      for (int x = 0; x < img.Width; x++)
      {
        var t = SampleGradient(gradient, x, y, img.Width, img.Height);
        var color = ColorAtOffset(stops, t);
        var off = (y * img.Width + x) * 4;
        img.Data[off] = color.R;
        img.Data[off + 1] = color.G;
        img.Data[off + 2] = color.B;
        img.Data[off + 3] = color.A;
      }
    }
  }

  static double SampleGradient(GradientSpec g, int x, int y, int width, int height)
  {
    if (g.Type == "linear")
    {
      var x0 = g.X0 * width;
      var y0 = g.Y0 * height;
      var dx = g.X1 * width - x0;
      var dy = g.Y1 * height - y0;
      var len2 = dx * dx + dy * dy;
      if (len2 == 0) return 0;
      return Clamp(((x - x0) * dx + (y - y0) * dy) / len2, 0, 1);
    }
    var cx = g.Cx * width;
    var cy = g.Cy * height;
    var r = g.R * Math.Max(width, height);
    if (r <= 0) return 1;
    var rdx = x - cx;
    var rdy = y - cy;
    return Clamp(Math.Sqrt(rdx * rdx + rdy * rdy) / r, 0, 1);
  }

  static RgbaColor ColorAtOffset((double Offset, RgbaColor Color)[] stops, double t)
  {
    if (stops.Length == 1 || t <= stops[0].Offset) return stops[0].Color;
    if (t >= stops[^1].Offset) return stops[^1].Color;
    for (int i = 0; i < stops.Length - 1; i++)
    {
      var a = stops[i];
      var b = stops[i + 1];
      if (t >= a.Offset && t <= b.Offset)
      {
        var span = b.Offset - a.Offset;
        var k = span == 0 ? 0 : (t - a.Offset) / span;
        return LerpRgba(a.Color, b.Color, k);
      }
    }
    return stops[^1].Color;
  }

  static void ApplyMask(RawImage raster, LayerMask mask)
  {
    var same = mask.Width == raster.Width && mask.Height == raster.Height;
    for (int y = 0; y < raster.Height; y++)
    {
      for (int x = 0; x < raster.Width; x++)
      {
        var off = (y * raster.Width + x) * 4;
        var mx = same ? x : Math.Min(mask.Width - 1, (int)Math.Floor((double)x / raster.Width * mask.Width));
        var my = same ? y : Math.Min(mask.Height - 1, (int)Math.Floor((double)y / raster.Height * mask.Height));
        var m = mask.Data[my * mask.Width + mx] / 255.0;
        raster.Data[off + 3] = (byte)ClampByte(raster.Data[off + 3] * m);
      }
    }
  }

  static void PaintLayer(RawImage baseImg, RawImage layerImg, CompositeLayer layer)
  {
    var dx = JsRound(layer.Position.X);
    var dy = JsRound(layer.Position.Y);
    var startX = Math.Max(0, dx);
    var startY = Math.Max(0, dy);
    var endX = Math.Min(baseImg.Width, dx + layerImg.Width);
    var endY = Math.Min(baseImg.Height, dy + layerImg.Height);
    for (int y = startY; y < endY; y++)
    {
      for (int x = startX; x < endX; x++)
      {
        var sx = x - dx;
        var sy = y - dy;
        ComposePixel(layer.BlendMode, layer.Opacity, baseImg.Data, (y * baseImg.Width + x) * 4, layerImg.Data, (sy * layerImg.Width + sx) * 4);
      }
    }
  }

  static void FillRect(RawImage img, RgbaColor color, int rx, int ry, int rw, int rh)
  {
    var x0 = Math.Max(0, rx);
    var y0 = Math.Max(0, ry);
    var x1 = Math.Min(img.Width, rx + rw);
    var y1 = Math.Min(img.Height, ry + rh);
    for (int y = y0; y < y1; y++)
    {
      for (int x = x0; x < x1; x++)
      {
        var off = (y * img.Width + x) * 4;
        img.Data[off] = color.R;
        img.Data[off + 1] = color.G;
        img.Data[off + 2] = color.B;
        img.Data[off + 3] = color.A;
      }
    }
  }

  public static byte[] EncodePng(RawImage raw)
  {
    using var output = new MemoryStream();
    output.Write([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

    var ihdr = new byte[13];
    BinaryPrimitives.WriteInt32BigEndian(ihdr.AsSpan(0, 4), raw.Width);
    BinaryPrimitives.WriteInt32BigEndian(ihdr.AsSpan(4, 4), raw.Height);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    WriteChunk(output, "IHDR", ihdr);

    var scanlines = new byte[raw.Height * (1 + raw.Width * 4)];
    for (int y = 0; y < raw.Height; y++)
    {
      var dst = y * (1 + raw.Width * 4);
      scanlines[dst] = 0;
      Buffer.BlockCopy(raw.Data, y * raw.Width * 4, scanlines, dst + 1, raw.Width * 4);
    }

    byte[] compressed;
    using (var ms = new MemoryStream())
    {
      using (var zlib = new ZLibStream(ms, CompressionLevel.Optimal, leaveOpen: true))
        zlib.Write(scanlines);
      compressed = ms.ToArray();
    }
    WriteChunk(output, "IDAT", compressed);
    WriteChunk(output, "IEND", []);
    return output.ToArray();
  }

  static void WriteChunk(Stream output, string type, byte[] data)
  {
    var header = new byte[8];
    BinaryPrimitives.WriteInt32BigEndian(header.AsSpan(0, 4), data.Length);
    for (int i = 0; i < 4; i++) header[4 + i] = (byte)type[i];
    output.Write(header);
    output.Write(data);

    var crc = Crc32(header.AsSpan(4, 4), data);
    var crcBytes = new byte[4];
    BinaryPrimitives.WriteUInt32BigEndian(crcBytes, crc);
    output.Write(crcBytes);
  }

  static uint Crc32(ReadOnlySpan<byte> a, ReadOnlySpan<byte> b)
  {
    uint crc = 0xFFFFFFFF;
    crc = UpdateCrc(crc, a);
    crc = UpdateCrc(crc, b);
    return ~crc;
  }

  static uint UpdateCrc(uint crc, ReadOnlySpan<byte> bytes)
  {
    foreach (var v in bytes)
    {
      crc ^= v;
      for (int i = 0; i < 8; i++)
        crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xEDB88320u : crc >> 1;
    }
    return crc;
  }
}
