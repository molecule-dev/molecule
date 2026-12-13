using System.Buffers.Binary;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using QRCoder;

namespace Molecule.Core;

public sealed record QrMatrix(int ModuleCount, int Margin, Func<int, int, bool> IsDark);

public sealed record GenerateQrCodeOptions(
  string Format = "svg",
  int Size = 200,
  string ErrorCorrection = "M",
  int Margin = 2,
  string FgColor = "#000",
  string BgColor = "#fff");

public sealed record QrCodeHandlerOptions(
  Func<string, Task>? Validate = null,
  int MaxSize = 1024,
  int DefaultSize = 200,
  string DefaultFormat = "png");

public sealed record QrCodeHttpResponse(
  int Status,
  Dictionary<string, string> Headers,
  byte[]? BufferBody = null,
  string? TextBody = null,
  JsonObject? JsonBody = null);

public static class QrCode
{
  public const string SvgContentType = "image/svg+xml";
  public const string PngContentType = "image/png";

  private static readonly byte[] PngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  private static readonly Regex HexColor = new(@"^#?([0-9a-f]{3}|[0-9a-f]{6})$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
  private static readonly uint[] CrcTable = BuildCrcTable();

  private static uint[] BuildCrcTable()
  {
    var table = new uint[256];
    for (uint n = 0; n < 256; n++)
    {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
      table[n] = c;
    }
    return table;
  }

  private static uint Crc32(ReadOnlySpan<byte> data)
  {
    var crc = 0xFFFFFFFFu;
    foreach (var b in data) crc = CrcTable[(crc ^ b) & 0xFF] ^ (crc >> 8);
    return crc ^ 0xFFFFFFFFu;
  }

  public static QrMatrix BuildMatrix(string? value, string errorCorrection = "M", int margin = 2)
  {
    if (string.IsNullOrEmpty(value)) throw new ArgumentException("value must be a non-empty string");
    if (margin < 0) throw new ArgumentException("margin must be a non-negative finite number");
    var ecc = errorCorrection switch
    {
      "L" => QRCodeGenerator.ECCLevel.L,
      "M" => QRCodeGenerator.ECCLevel.M,
      "Q" => QRCodeGenerator.ECCLevel.Q,
      "H" => QRCodeGenerator.ECCLevel.H,
      _ => throw new ArgumentException("errorCorrection must be one of: L, M, Q, H"),
    };
    using var gen = new QRCodeGenerator();
    using var data = gen.CreateQrCode(value, ecc);
    var matrix = data.ModuleMatrix;
    // QRCoder adds a 4-module quiet zone around the raw QR symbol.
    const int quiet = 4;
    var count = matrix.Count - quiet * 2;
    var grid = new bool[count, count];
    for (var r = 0; r < count; r++)
      for (var c = 0; c < count; c++)
        grid[r, c] = matrix[r + quiet][c + quiet];
    return new(count, margin, (r, c) => grid[r, c]);
  }

  public static string BuildSvgPath(QrMatrix matrix)
  {
    var sb = new StringBuilder();
    for (var row = 0; row < matrix.ModuleCount; row++)
    {
      var col = 0;
      while (col < matrix.ModuleCount)
      {
        if (matrix.IsDark(row, col))
        {
          var runStart = col;
          while (col < matrix.ModuleCount && matrix.IsDark(row, col)) col++;
          var runLen = col - runStart;
          sb.Append(CultureInfo.InvariantCulture, $"M{runStart + matrix.Margin} {row + matrix.Margin}h{runLen}v1h-{runLen}z");
        }
        else
        {
          col++;
        }
      }
    }
    return sb.ToString();
  }

  private static string EscapeAttr(string value) =>
    value.Replace("&", "&amp;", StringComparison.Ordinal)
      .Replace("\"", "&quot;", StringComparison.Ordinal)
      .Replace("<", "&lt;", StringComparison.Ordinal)
      .Replace(">", "&gt;", StringComparison.Ordinal);

  public static string RenderSvg(QrMatrix matrix, int size, string fgColor, string bgColor)
  {
    var total = matrix.ModuleCount + matrix.Margin * 2;
    var path = BuildSvgPath(matrix);
    return string.Create(CultureInfo.InvariantCulture,
      $"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{size}\" height=\"{size}\" viewBox=\"0 0 {total} {total}\" shape-rendering=\"crispEdges\"><rect x=\"0\" y=\"0\" width=\"{total}\" height=\"{total}\" fill=\"{EscapeAttr(bgColor)}\"/><path d=\"{path}\" fill=\"{EscapeAttr(fgColor)}\"/></svg>");
  }

  public static (byte R, byte G, byte B) ParseColor(string input)
  {
    var m = HexColor.Match(input.Trim());
    if (!m.Success)
      throw new ArgumentException($"Unsupported color: {input}. Use 3- or 6-digit hex (e.g. \"#000\" or \"#ff0000\").");
    var hex = m.Groups[1].Value;
    if (hex.Length == 3)
      hex = string.Concat(hex[0], hex[0], hex[1], hex[1], hex[2], hex[2]);
    return (
      byte.Parse(hex[..2], NumberStyles.HexNumber, CultureInfo.InvariantCulture),
      byte.Parse(hex[2..4], NumberStyles.HexNumber, CultureInfo.InvariantCulture),
      byte.Parse(hex[4..6], NumberStyles.HexNumber, CultureInfo.InvariantCulture));
  }

  public static byte[] RenderPng(QrMatrix matrix, int size, string fgColor, string bgColor)
  {
    if (size <= 0) throw new ArgumentException("size must be a positive finite number");
    var totalModules = matrix.ModuleCount + matrix.Margin * 2;
    var moduleSize = Math.Max(1, size / totalModules);
    var drawnSize = moduleSize * totalModules;
    var finalSize = Math.Max(size, drawnSize);
    var padding = (finalSize - drawnSize) / 2;

    var fg = ParseColor(fgColor);
    var bg = ParseColor(bgColor);

    var stride = finalSize * 3;
    var raw = new byte[finalSize * stride];
    for (var y = 0; y < finalSize; y++)
    {
      var rowOffset = y * stride;
      for (var x = 0; x < finalSize; x++)
      {
        var px = rowOffset + x * 3;
        raw[px] = bg.R;
        raw[px + 1] = bg.G;
        raw[px + 2] = bg.B;
      }
    }
    for (var row = 0; row < matrix.ModuleCount; row++)
    {
      for (var col = 0; col < matrix.ModuleCount; col++)
      {
        if (!matrix.IsDark(row, col)) continue;
        var xStart = padding + (col + matrix.Margin) * moduleSize;
        var yStart = padding + (row + matrix.Margin) * moduleSize;
        for (var dy = 0; dy < moduleSize; dy++)
        {
          var rowOffset = (yStart + dy) * stride;
          for (var dx = 0; dx < moduleSize; dx++)
          {
            var px = rowOffset + (xStart + dx) * 3;
            raw[px] = fg.R;
            raw[px + 1] = fg.G;
            raw[px + 2] = fg.B;
          }
        }
      }
    }

    var filtered = new byte[finalSize * (stride + 1)];
    for (var y = 0; y < finalSize; y++)
    {
      filtered[y * (stride + 1)] = 0;
      Buffer.BlockCopy(raw, y * stride, filtered, y * (stride + 1) + 1, stride);
    }

    using var deflated = new MemoryStream();
    using (var zlib = new ZLibStream(deflated, CompressionLevel.Optimal, leaveOpen: true))
      zlib.Write(filtered);
    var idatData = deflated.ToArray();

    var ihdr = new byte[13];
    BinaryPrimitives.WriteUInt32BigEndian(ihdr.AsSpan(0, 4), (uint)finalSize);
    BinaryPrimitives.WriteUInt32BigEndian(ihdr.AsSpan(4, 4), (uint)finalSize);
    ihdr[8] = 8;
    ihdr[9] = 2;

    using var png = new MemoryStream();
    png.Write(PngSignature);
    WriteChunk(png, "IHDR", ihdr);
    WriteChunk(png, "IDAT", idatData);
    WriteChunk(png, "IEND", []);
    return png.ToArray();
  }

  private static void WriteChunk(Stream output, string type, byte[] data)
  {
    var len = new byte[4];
    BinaryPrimitives.WriteUInt32BigEndian(len, (uint)data.Length);
    var typeBytes = Encoding.ASCII.GetBytes(type);
    var combined = new byte[4 + data.Length];
    Buffer.BlockCopy(typeBytes, 0, combined, 0, 4);
    Buffer.BlockCopy(data, 0, combined, 4, data.Length);
    var crc = new byte[4];
    BinaryPrimitives.WriteUInt32BigEndian(crc, Crc32(combined));
    output.Write(len);
    output.Write(combined);
    output.Write(crc);
  }

  public static object GenerateQrCode(string value, GenerateQrCodeOptions? options = null)
  {
    var opts = options ?? new();
    var matrix = BuildMatrix(value, opts.ErrorCorrection, opts.Margin);
    return opts.Format switch
    {
      "svg" => RenderSvg(matrix, opts.Size, opts.FgColor, opts.BgColor),
      "png" => RenderPng(matrix, opts.Size, opts.FgColor, opts.BgColor),
      "dataUrl" => "data:image/svg+xml;base64," + Convert.ToBase64String(Encoding.UTF8.GetBytes(RenderSvg(matrix, opts.Size, opts.FgColor, opts.BgColor))),
      _ => throw new ArgumentException($"Unsupported format: {opts.Format}. Expected 'svg' | 'png' | 'dataUrl'."),
    };
  }

  private static string? DecodeRouteValue(string? raw)
  {
    if (string.IsNullOrEmpty(raw)) return null;
    try { return Uri.UnescapeDataString(raw); }
    catch (UriFormatException) { return raw; }
  }

  public static Func<string?, IReadOnlyDictionary<string, string[]>?, Task<QrCodeHttpResponse>> CreateHandler(QrCodeHandlerOptions? handlerOptions = null)
  {
    var maxSize = handlerOptions?.MaxSize ?? 1024;
    var defaultSize = handlerOptions?.DefaultSize ?? 200;
    var defaultFormat = handlerOptions?.DefaultFormat ?? "png";

    return async (rawValue, query) =>
    {
      static QrCodeHttpResponse BadRequest(string error) =>
        new(400, [], JsonBody: new JsonObject { ["error"] = error });

      var value = DecodeRouteValue(rawValue);
      if (string.IsNullOrEmpty(value)) return BadRequest("Missing path parameter `:value`.");
      if (handlerOptions?.Validate is { } validate)
      {
        try { await validate(value); }
        catch (Exception err) { return BadRequest(err.Message); }
      }

      string? First(string key) => query is not null && query.TryGetValue(key, out var arr) && arr.Length > 0 ? arr[0] : null;

      var format = First("format") ?? defaultFormat;
      if (format is not ("svg" or "png" or "dataUrl"))
        return BadRequest($"format must be one of: svg, png, dataUrl (got \"{format}\")");

      var size = defaultSize;
      if (First("size") is { } sizeRaw)
      {
        var parsed = Config.ParseNumber(sizeRaw);
        if (parsed is null || !double.IsFinite(parsed.Value) || parsed.Value <= 0)
          return BadRequest("size must be a positive number");
        if (parsed.Value > maxSize)
          return BadRequest($"size must be ≤ {maxSize}");
        size = (int)parsed.Value;
      }

      var ec = "M";
      if (First("errorCorrection") is { } ecRaw)
      {
        if (ecRaw is not ("L" or "M" or "Q" or "H"))
          return BadRequest("errorCorrection must be one of: L, M, Q, H");
        ec = ecRaw;
      }

      var margin = 2;
      if (First("margin") is { } marginRaw)
      {
        var parsed = Config.ParseNumber(marginRaw);
        if (parsed is null || !double.IsFinite(parsed.Value) || parsed.Value < 0)
          return BadRequest("margin must be a non-negative number");
        margin = (int)parsed.Value;
      }

      var fg = First("fgColor") ?? "#000";
      var bg = First("bgColor") ?? "#fff";
      var output = GenerateQrCode(value, new(format, size, ec, margin, fg, bg));

      if (format == "png")
      {
        var buf = (byte[])output;
        return new(200, new() { ["Content-Type"] = PngContentType, ["Content-Length"] = buf.Length.ToString(CultureInfo.InvariantCulture) }, BufferBody: buf);
      }
      var ct = format == "dataUrl" ? "text/plain; charset=utf-8" : SvgContentType;
      return new(200, new() { ["Content-Type"] = ct }, TextBody: (string)output);
    };
  }
}
