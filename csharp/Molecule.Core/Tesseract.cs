using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record TesseractOptions(string Language = "eng", string? LangPath = null, bool Gzip = false, string Binary = "tesseract", int TimeoutSeconds = 30);
public sealed class Tesseract(TesseractOptions? options = null) : IOcr, IAsyncDisposable
{
  readonly TesseractOptions config = options ?? new();
  readonly SemaphoreSlim gate = new(2);
  static readonly Regex Language = new(@"\A[A-Za-z0-9_]+([+-][A-Za-z0-9_]+)*\z", RegexOptions.NonBacktracking);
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
  public ValueTask DisposeAsync() => ValueTask.CompletedTask;
  public async Task<JsonObject> Recognize(byte[] data, string mimeType, string? language = null)
  {
    language ??= config.Language;
    if (!Language.IsMatch(language)) throw new ArgumentException($"Invalid Tesseract language code: {Quote(language)}. Use traineddata code(s) like \"eng\", \"eng+deu\" or \"chi_sim\" — letters, digits and underscores joined by \"+\" or \"-\", without path separators.");
    // Native Tesseract also accepts a text file listing local paths. Never forward a non-raster payload.
    if (data.Length is < 24 or > 8388608 || !data.AsSpan(0, 8).SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }) || !data.AsSpan(12, 4).SequenceEqual("IHDR"u8)) throw new InvalidDataException("Expected a PNG image.");
    var pixels = (ulong)BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(16)) * BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(20));
    if (pixels is 0 or > 20000000) throw new InvalidDataException("Invalid image dimensions.");
    await gate.WaitAsync();
    DirectoryInfo? temp = null;
    try
    {
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(config.TimeoutSeconds));
      var token = timeout.Token;
      var start = new ProcessStartInfo(config.Binary) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
      start.Environment.Clear(); start.Environment["OMP_THREAD_LIMIT"] = "1";
      foreach (var arg in new[] { "stdin", "stdout", "--oem", "1", "-l", language, "-c", "tessedit_create_tsv=1" }) start.ArgumentList.Add(arg);
      if (config.LangPath is { } path)
      {
        if (config.Gzip)
        {
          temp = Directory.CreateTempSubdirectory();
          foreach (var code in language.Split('+').Distinct())
          {
            var file = code + ".traineddata";
            await using var compressed = File.OpenRead(Path.Combine(path, file + ".gz"));
            await using var input = new GZipStream(compressed, CompressionMode.Decompress);
            await using var output = File.Create(Path.Combine(temp.FullName, file));
            await input.CopyToAsync(output, token);
          }
          path = temp.FullName;
        }
        start.ArgumentList.Add("--tessdata-dir"); start.ArgumentList.Add(path);
      }
      using var process = Process.Start(start) ?? throw new InvalidOperationException("Tesseract is unavailable.");
      try
      {
        var output = process.StandardOutput.ReadToEndAsync(token);
        var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
        await using (var stream = process.StandardInput.BaseStream) await stream.WriteAsync(data, token);
        await Task.WhenAll(process.WaitForExitAsync(token), stderr, output);
        if (process.ExitCode != 0) throw new InvalidDataException("Tesseract recognition failed.");
        return Parse(await output);
      }
      finally { if (!process.HasExited) process.Kill(true); }
    }
    finally { gate.Release(); temp?.Delete(true); }
  }
  static JsonObject Parse(string tsv)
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
      if (f.Length != 12 || !double.TryParse(f[10], CultureInfo.InvariantCulture, out var confidence) || !(confidence >= 0 && confidence <= 100)) throw new InvalidDataException("Invalid Tesseract word.");
      if (previous != null) result.Append(previous[1] != f[1] || previous[2] != f[2] || previous[3] != f[3] ? "\n\n" : previous[4] != f[4] ? "\n" : " ");
      result.Append(f[11]); previous = f;
      total += (int)confidence; count++;
    }
    if (result.Length > 0) result.Append('\n');
    string text = result.ToString();
    return new JsonObject { ["text"] = text, ["pages"] = new JsonArray(new JsonObject { ["pageNumber"] = 1, ["text"] = text, ["confidence"] = count == 0 ? 0 : (total / count) / 100d }) };
  }
}
