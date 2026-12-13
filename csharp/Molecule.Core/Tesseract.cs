using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record TesseractOptions(
  string Language = "eng",
  string? LangPath = null,
  bool Gzip = true,
  string Binary = "tesseract",
  int TimeoutSeconds = 30,
  string? CachePath = null);

public sealed class Tesseract(TesseractOptions? options = null) : IOcr, IAsyncDisposable
{
  readonly TesseractOptions config = options ?? new();
  readonly SemaphoreSlim gate = new(2);
  readonly Lock cacheGate = new();
  static readonly Regex Language = new(@"\A[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*\z", RegexOptions.NonBacktracking);

  public string Name => "tesseract";

  public static string Quote(string language)
  {
    var result = new StringBuilder("\"");
    foreach (var ch in language.EnumerateRunes())
    {
      if (ch.Value < 32 || ch.Value is 34 or 92) result.Append(JsonSerializer.Serialize(ch.ToString(), new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping })[1..^1].ToLowerInvariant());
      else result.Append(ch.ToString());
    }
    return result.Append('"').ToString();
  }

  public static string NormalizeLangPath(string path)
  {
    if (path.StartsWith("file://", StringComparison.OrdinalIgnoreCase) && Uri.TryCreate(path, UriKind.Absolute, out var uri) && uri.IsFile)
      return uri.LocalPath;
    return path;
  }

  static string DetectImageExtension(byte[] data)
  {
    if (data.Length is < 7 or > 8388608)
      throw new InvalidDataException("Expected a supported image (PNG, JPEG, WebP, BMP, TIFF, or PNM).");
    if (data.Length >= 24 && data.AsSpan(0, 8).SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }) && data.AsSpan(12, 4).SequenceEqual("IHDR"u8))
    {
      var pixels = (ulong)BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(16)) * BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(20));
      if (pixels is 0 or > 20000000) throw new InvalidDataException("Invalid image dimensions.");
      return ".png";
    }
    if (data.Length >= 4 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF)
      return ".jpg";
    if (data.Length >= 12 && data.AsSpan(0, 4).SequenceEqual("RIFF"u8) && data.AsSpan(8, 4).SequenceEqual("WEBP"u8))
      return ".webp";
    if (data.Length >= 26 && data[0] == (byte)'B' && data[1] == (byte)'M')
    {
      var width = BinaryPrimitives.ReadInt32LittleEndian(data.AsSpan(18));
      var height = Math.Abs((long)BinaryPrimitives.ReadInt32LittleEndian(data.AsSpan(22)));
      if (width <= 0 || height <= 0 || (ulong)width * (ulong)height > 20000000)
        throw new InvalidDataException("Invalid image dimensions.");
      return ".bmp";
    }
    if (data.Length >= 8 &&
      ((data[0] == (byte)'I' && data[1] == (byte)'I' && data[2] == 42 && data[3] == 0) ||
       (data[0] == (byte)'M' && data[1] == (byte)'M' && data[2] == 0 && data[3] == 42)))
      return ".tif";
    if (data[0] == (byte)'P' && data[1] is >= (byte)'1' and <= (byte)'6' &&
      data[2] is (byte)' ' or (byte)'\t' or (byte)'\r' or (byte)'\n' or (byte)'#')
      return data[1] is (byte)'1' or (byte)'4' ? ".pbm" : data[1] is (byte)'2' or (byte)'5' ? ".pgm" : ".ppm";
    throw new InvalidDataException("Expected a supported image (PNG, JPEG, WebP, BMP, TIFF, or PNM).");
  }

  private async Task<(string? TessdataDir, DirectoryInfo? TempDir)> ResolveTessdataAsync(string language, CancellationToken token)
  {
    if (config.LangPath is not { Length: > 0 } rawPath) return (null, null);
    var langDir = NormalizeLangPath(rawPath);
    var codes = language.Split('+').Distinct().ToArray();

    // Reuse already-cached decompressed traineddata in CachePath when present
    if (config.CachePath is { Length: > 0 } existingCache &&
      codes.All(code => File.Exists(Path.Combine(existingCache, code + ".traineddata"))))
    {
      return (existingCache, null);
    }

    if (!config.Gzip) return (langDir, null);

    // Auto-detect uncompressed traineddata in LangPath when Gzip defaults to true
    var hasAnyGzip = codes.Any(code => File.Exists(Path.Combine(langDir, code + ".traineddata.gz")));
    var allUncompressed = codes.All(code => File.Exists(Path.Combine(langDir, code + ".traineddata")));
    if (!hasAnyGzip && allUncompressed) return (langDir, null);

    DirectoryInfo? temp = null;
    string targetDir;
    if (config.CachePath is { Length: > 0 } cacheDir)
    {
      Directory.CreateDirectory(cacheDir);
      targetDir = cacheDir;
    }
    else
    {
      temp = Directory.CreateTempSubdirectory("mol-tessdata-");
      targetDir = temp.FullName;
    }

    try
    {
      foreach (var code in codes)
      {
        var file = code + ".traineddata";
        var destination = Path.Combine(targetDir, file);
        if (File.Exists(destination)) continue;
        var gzSource = Path.Combine(langDir, file + ".gz");
        var plainSource = Path.Combine(langDir, file);
        var staging = Path.Combine(targetDir, $".{file}.{Guid.NewGuid():N}.tmp");
        try
        {
          if (File.Exists(gzSource))
          {
            await using var compressed = File.OpenRead(gzSource);
            await using var input = new GZipStream(compressed, CompressionMode.Decompress);
            await using var output = File.Create(staging);
            await input.CopyToAsync(output, token);
          }
          else
          {
            File.Copy(plainSource, staging, overwrite: true);
          }
          lock (cacheGate)
          {
            if (!File.Exists(destination)) File.Move(staging, destination);
            else File.Delete(staging);
          }
        }
        catch
        {
          if (File.Exists(staging)) File.Delete(staging);
          throw;
        }
      }
      return (targetDir, temp);
    }
    catch
    {
      temp?.Delete(true);
      throw;
    }
  }

  public ValueTask DisposeAsync() => ValueTask.CompletedTask;

  public async Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null)
  {
    language ??= config.Language;
    if (!Language.IsMatch(language)) throw new ArgumentException($"Invalid Tesseract language code: {Quote(language)}. Use traineddata code(s) like \"eng\", \"eng+deu\" or \"chi_sim\" — letters, digits and underscores joined by \"+\" or \"-\", without path separators.");
    // Native Tesseract also accepts a text file listing local paths. Never forward a non-raster payload.
    var ext = DetectImageExtension(data);
    await gate.WaitAsync();
    DirectoryInfo? tessdataTemp = null;
    DirectoryInfo? workTemp = null;
    try
    {
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(config.TimeoutSeconds));
      var token = timeout.Token;
      (var tessdataDir, tessdataTemp) = await ResolveTessdataAsync(language, token);
      workTemp = Directory.CreateTempSubdirectory("mol-ocr-");
      var imagePath = Path.Combine(workTemp.FullName, "input" + ext);
      await File.WriteAllBytesAsync(imagePath, data, token);

      var outBase = Path.Combine(workTemp.FullName, "out");
      var start = new ProcessStartInfo(config.Binary)
      {
        UseShellExecute = false,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
      };
      start.Environment.Clear();
      start.Environment["OMP_THREAD_LIMIT"] = "1";
      foreach (var arg in new[] { imagePath, outBase, "--oem", "1", "--psm", "6", "-l", language, "-c", "tessedit_create_txt=1", "-c", "tessedit_create_tsv=1", "-c", "page_separator=" })
        start.ArgumentList.Add(arg);
      if (tessdataDir is not null)
      {
        start.ArgumentList.Add("--tessdata-dir");
        start.ArgumentList.Add(tessdataDir);
      }
      using var process = Process.Start(start) ?? throw new InvalidOperationException("Tesseract is unavailable.");
      try
      {
        var stdout = process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, token);
        var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
        await Task.WhenAll(process.WaitForExitAsync(token), stderr, stdout);
        if (process.ExitCode != 0) throw new InvalidDataException("Tesseract recognition failed.");
        var parsed = ParseTsv(await File.ReadAllTextAsync(outBase + ".tsv", Encoding.UTF8, token));
        var txtPath = outBase + ".txt";
        if (File.Exists(txtPath))
        {
          var text = (await File.ReadAllTextAsync(txtPath, Encoding.UTF8, token)).Replace("\r\n", "\n").TrimEnd('\f');
          parsed["text"] = text;
          parsed["pages"]![0]!["text"] = text;
        }
        return parsed;
      }
      finally { if (!process.HasExited) process.Kill(true); }
    }
    finally
    {
      gate.Release();
      workTemp?.Delete(true);
      tessdataTemp?.Delete(true);
    }
  }

  public static JsonObject ParseTsv(string tsv)
  {
    using var reader = new StringReader(tsv);
    if (reader.ReadLine() != "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext") throw new InvalidDataException("Unexpected Tesseract output.");
    StringBuilder result = new();
    string[]? previous = null;
    long total = 0, count = 0;
    while (reader.ReadLine() is { } row)
    {
      if (!row.StartsWith("5\t", StringComparison.Ordinal)) continue;
      var f = row.Split('\t', 12);
      if (f.Length != 12 || !double.TryParse(f[10], CultureInfo.InvariantCulture, out var confidence)) throw new InvalidDataException("Invalid Tesseract word.");
      if (confidence < 0 && string.IsNullOrWhiteSpace(f[11])) continue;
      if (!(confidence >= 0 && confidence <= 100)) throw new InvalidDataException("Invalid Tesseract word.");
      if (previous != null) result.Append(previous[1] != f[1] || previous[2] != f[2] || previous[3] != f[3] ? "\n\n" : previous[4] != f[4] ? "\n" : " ");
      result.Append(f[11]); previous = f;
      total += (int)confidence; count++;
    }
    if (result.Length > 0) result.Append('\n');
    string text = result.ToString();
    return new JsonObject { ["text"] = text, ["pages"] = new JsonArray(new JsonObject { ["pageNumber"] = 1, ["text"] = text, ["confidence"] = count == 0 ? 0 : (total / count) / 100d }) };
  }
}
