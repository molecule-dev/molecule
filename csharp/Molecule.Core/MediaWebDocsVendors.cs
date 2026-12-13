using System.Globalization;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Extensions.Configuration;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public static partial class NativePdfReader
{
  [GeneratedRegex(@"/Type\s*/Pages\b[^>]*?/Count\s+(\d+)|/Count\s+(\d+)[^>]*?/Type\s*/Pages\b", RegexOptions.Singleline)]
  private static partial Regex PagesCountRegex();

  [GeneratedRegex(@"/Type\s*/Page(?![a-zA-Z])")]
  private static partial Regex PageLeafRegex();

  [GeneratedRegex(@"/Info\s+(\d+)\s+\d+\s+R")]
  private static partial Regex InfoRefRegex();

  [GeneratedRegex(@"^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Z+-])?(\d{2})?'?(\d{2})?'?")]
  private static partial Regex PdfDateRegex();

  public sealed record PdfMetadataResult(
    int PageCount,
    string? Title,
    string? Author,
    string? Subject,
    string? Creator,
    DateTimeOffset? CreationDate,
    DateTimeOffset? ModificationDate);

  private static string ExtractSearchableText(byte[] pdf)
  {
    var raw = Encoding.Latin1.GetString(pdf);
    var sb = new StringBuilder(raw.Length);
    sb.Append(raw);
    var idx = 0;
    while ((idx = raw.IndexOf("stream", idx, StringComparison.Ordinal)) >= 0)
    {
      var start = idx + 6;
      if (start < raw.Length && raw[start] == '\r') start++;
      if (start < raw.Length && raw[start] == '\n') start++;
      else { idx = start; continue; }
      var end = raw.IndexOf("endstream", start, StringComparison.Ordinal);
      if (end < 0) break;
      var len = end - start;
      while (len > 0 && (pdf[start + len - 1] == '\n' || pdf[start + len - 1] == '\r')) len--;
      if (len > 2 && pdf[start] == 0x78)
      {
        try
        {
          using var ms = new MemoryStream(pdf, start, len, writable: false);
          using var zs = new ZLibStream(ms, CompressionMode.Decompress);
          using var outMs = new MemoryStream();
          zs.CopyTo(outMs);
          sb.Append('\n').Append(Encoding.Latin1.GetString(outMs.ToArray()));
        }
        catch { /* Non-zlib or non-object stream; ignore */ }
      }
      idx = end + 9;
    }
    return sb.ToString();
  }

  public static int GetPageCount(byte[] pdf)
  {
    var raw = Encoding.Latin1.GetString(pdf);
    if (!raw.Contains("%PDF-", StringComparison.Ordinal))
      throw new InvalidDataException("Invalid PDF header.");
    var text = ExtractSearchableText(pdf);
    var best = 0;
    foreach (Match m in PagesCountRegex().Matches(text))
    {
      var rawCount = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
      if (int.TryParse(rawCount, NumberStyles.Integer, CultureInfo.InvariantCulture, out var count) && count > best)
        best = count;
    }
    if (best > 0) return best;
    return PageLeafRegex().Matches(text).Count;
  }

  public static PdfMetadataResult GetMetadata(byte[] pdf)
  {
    var text = ExtractSearchableText(pdf);
    var pageCount = GetPageCount(pdf);
    string? dictBlock = null;
    var infoRef = InfoRefRegex().Match(text);
    if (infoRef.Success)
    {
      var objNum = infoRef.Groups[1].Value;
      var objMatch = Regex.Match(text, $@"(?:^|\r|\n){objNum}\s+\d+\s+obj\b(.*?)endobj", RegexOptions.Singleline);
      if (objMatch.Success) dictBlock = objMatch.Groups[1].Value;
    }
    dictBlock ??= text;

    var title = ReadInfoString(dictBlock, "Title");
    var author = ReadInfoString(dictBlock, "Author");
    var subject = ReadInfoString(dictBlock, "Subject");
    var creator = ReadInfoString(dictBlock, "Creator");
    var creationDate = ParsePdfDate(ReadInfoString(dictBlock, "CreationDate"));
    var modDate = ParsePdfDate(ReadInfoString(dictBlock, "ModDate"));
    return new PdfMetadataResult(pageCount, title, author, subject, creator, creationDate, modDate);
  }

  private static string? ReadInfoString(string dict, string key)
  {
    var keyMatch = Regex.Match(dict, $@"/{key}\s*");
    if (!keyMatch.Success) return null;
    var pos = keyMatch.Index + keyMatch.Length;
    if (pos >= dict.Length) return null;
    if (dict[pos] == '(')
    {
      var sb = new StringBuilder();
      var depth = 0;
      for (var i = pos + 1; i < dict.Length; i++)
      {
        var c = dict[i];
        if (c == '\\' && i + 1 < dict.Length)
        {
          var next = dict[++i];
          sb.Append(next switch
          {
            'n' => '\n',
            'r' => '\r',
            't' => '\t',
            'b' => '\b',
            'f' => '\f',
            '(' => '(',
            ')' => ')',
            '\\' => '\\',
            _ => next,
          });
          continue;
        }
        if (c == '(') { depth++; sb.Append(c); }
        else if (c == ')')
        {
          if (depth == 0) break;
          depth--;
          sb.Append(c);
        }
        else sb.Append(c);
      }
      var rawBytes = Encoding.Latin1.GetBytes(sb.ToString());
      if (rawBytes.Length >= 2 && rawBytes[0] == 0xFE && rawBytes[1] == 0xFF)
        return Encoding.BigEndianUnicode.GetString(rawBytes, 2, rawBytes.Length - 2);
      return sb.ToString();
    }
    if (dict[pos] == '<' && (pos + 1 >= dict.Length || dict[pos + 1] != '<'))
    {
      var end = dict.IndexOf('>', pos + 1);
      if (end <= pos) return null;
      var hex = Regex.Replace(dict[(pos + 1)..end], @"\s+", "");
      if (hex.Length % 2 == 1) hex += "0";
      var bytes = Convert.FromHexString(hex);
      if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
        return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
      return Encoding.UTF8.GetString(bytes);
    }
    return null;
  }

  private static DateTimeOffset? ParsePdfDate(string? raw)
  {
    if (string.IsNullOrWhiteSpace(raw)) return null;
    var m = PdfDateRegex().Match(raw.Trim());
    if (!m.Success) return null;
    var year = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
    var month = m.Groups[2].Success ? int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) : 1;
    var day = m.Groups[3].Success ? int.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture) : 1;
    var hour = m.Groups[4].Success ? int.Parse(m.Groups[4].Value, CultureInfo.InvariantCulture) : 0;
    var min = m.Groups[5].Success ? int.Parse(m.Groups[5].Value, CultureInfo.InvariantCulture) : 0;
    var sec = m.Groups[6].Success ? int.Parse(m.Groups[6].Value, CultureInfo.InvariantCulture) : 0;
    var offset = TimeSpan.Zero;
    if (m.Groups[7].Success && m.Groups[7].Value is "+" or "-")
    {
      var oh = m.Groups[8].Success ? int.Parse(m.Groups[8].Value, CultureInfo.InvariantCulture) : 0;
      var om = m.Groups[9].Success ? int.Parse(m.Groups[9].Value, CultureInfo.InvariantCulture) : 0;
      offset = new TimeSpan(oh, om, 0);
      if (m.Groups[7].Value == "-") offset = -offset;
    }
    try { return new DateTimeOffset(year, month, day, hour, min, sec, offset); }
    catch { return null; }
  }
}

public sealed class MoleculePdfServiceException(string message, int status, string? errorKey = null, Exception? inner = null)
  : Exception(message, inner)
{
  public int Status { get; } = status;
  public string? ErrorKey { get; } = errorKey;
}

public sealed record HostedPdfResult(string Data, string MimeType, int PageCount, int Bytes);

public sealed record MoleculePdfConfig(string? ApiKey = null, string? ServicesUrl = null, int TimeoutMs = 60_000);

public sealed partial class MoleculePdfProvider : IPdfProvider
{
  public const string DefaultServicesUrl = "https://api.molecule.dev/api/v1/services";
  public const int MaxHtmlChars = 2_000_000;
  public const int MaxDocumentBytes = 8 * 1024 * 1024;
  public const int MaxMergeInputs = 20;
  public const int MaxMergeTotalBytes = 24 * 1024 * 1024;
  public const int MaxWatermarkTextChars = 200;

  private static readonly Dictionary<int, string> Hints = new()
  {
    [401] = "Check MOLECULE_API_KEY: it must be a molecule project API key with the \"broker\" or \"broker:pdf\" scope, and not revoked.",
    [402] = "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond your own PDF provider (e.g. @molecule/api-pdf-puppeteer).",
    [413] = "HTML is limited to 2,000,000 characters, documents to 8 MB, merges to 20 documents.",
    [429] = "Too many requests for this project right now. Slow down and retry.",
    [503] = "molecule.dev has paused this service briefly. Retry after the Retry-After delay.",
  };

  [GeneratedRegex(@"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")]
  private static partial Regex Ipv4Regex();

  private readonly HttpClient http;
  private readonly string apiKey;
  private readonly string servicesUrl;
  private readonly int timeoutMs;

  public string Name => "molecule";

  public MoleculePdfProvider(HttpClient http, MoleculePdfConfig? config = null, IConfiguration? configuration = null)
  {
    this.http = http;
    apiKey = config?.ApiKey ?? configuration?["MOLECULE_API_KEY"] ?? "";
    var rawUrl = config?.ServicesUrl ?? configuration?["MOLECULE_SERVICES_URL"] ?? DefaultServicesUrl;
    servicesUrl = ResolveServicesUrl(rawUrl);
    timeoutMs = config?.TimeoutMs ?? 60_000;
  }

  public static string ResolveServicesUrl(string raw)
  {
    var trimmed = raw.TrimEnd('/');
    if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var parsed) || parsed.Scheme is not ("http" or "https"))
      throw new InvalidOperationException($"Invalid MOLECULE_SERVICES_URL \"{raw}\" — it must be an absolute https URL (default {DefaultServicesUrl}).");
    var host = parsed.Host.ToLowerInvariant();
    if (parsed.Scheme == "https" || (parsed.Scheme == "http" && IsPrivateHttpHost(host)))
      return trimmed;
    throw new InvalidOperationException(
      $"MOLECULE_SERVICES_URL \"{raw}\" must use https: the project API key is sent as a Bearer token on every request and must not cross the public internet in cleartext. " +
      $"Point it at {DefaultServicesUrl} or a private https endpoint; only loopback and private-network (RFC 1918 / *.docker.internal) http is allowed, for a local services instance or an in-sandbox app reaching its own platform.");
  }

  private static bool IsPrivateHttpHost(string host)
  {
    if (host is "localhost" or "[::1]" or "::1" || host.StartsWith("127.", StringComparison.Ordinal)) return true;
    if (host == "host.docker.internal" || host.EndsWith(".docker.internal", StringComparison.Ordinal)) return true;
    var m = Ipv4Regex().Match(host);
    if (!m.Success) return false;
    var a = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
    var b = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
    var c = int.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture);
    var d = int.Parse(m.Groups[4].Value, CultureInfo.InvariantCulture);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    return a == 10 || (a == 172 && b is >= 16 and <= 31) || (a == 192 && b == 168);
  }

  public async Task<HostedPdfResult> RenderAsync(string html, JsonElement? options = null)
  {
    if (string.IsNullOrEmpty(html))
      throw new MoleculePdfServiceException("\"html\" must be non-empty text.", 400, "hostedServices.error.invalidInput");
    if (html.Length > MaxHtmlChars)
      throw new MoleculePdfServiceException($"The HTML is {html.Length} characters; the limit is {MaxHtmlChars}.", 413, "hostedServices.error.inputTooLarge");
    var body = new JsonObject { ["html"] = html };
    if (options.HasValue && options.Value.ValueKind != JsonValueKind.Undefined && options.Value.ValueKind != JsonValueKind.Null)
      body["options"] = JsonNode.Parse(options.Value.GetRawText());
    return await RequestAsync("pdf/from-html", body);
  }

  public async Task<byte[]> FromHTML(string html, JsonElement? options = null)
  {
    var res = await RenderAsync(html, options);
    return Convert.FromBase64String(res.Data);
  }

  public Task<byte[]> FromTemplate(string template, JsonElement data, JsonElement? options = null) =>
    Task.FromException<byte[]>(new MoleculePdfServiceException(
      "The hosted PDF service does not serve template interpolation — build the HTML yourself (HTML-escape every interpolated value) and call fromHTML.",
      400,
      "hostedServices.error.invalidInput"));

  public async Task<byte[]> Merge(byte[][] pdfs)
  {
    if (pdfs is null || pdfs.Length == 0)
      throw new MoleculePdfServiceException("\"pdfs\" must be a non-empty array of PDF buffers.", 400, "hostedServices.error.invalidInput");
    if (pdfs.Length > MaxMergeInputs)
      throw new MoleculePdfServiceException($"{pdfs.Length} documents is over the limit of {MaxMergeInputs}.", 413, "hostedServices.error.inputTooLarge");
    long total = 0;
    foreach (var pdf in pdfs)
    {
      if (pdf is null || pdf.Length == 0)
        throw new MoleculePdfServiceException("Every entry of \"pdfs\" must be non-empty PDF bytes.", 400, "hostedServices.error.invalidInput");
      if (pdf.Length > MaxDocumentBytes)
        throw new MoleculePdfServiceException($"A document is {pdf.Length} bytes; the per-document limit is {MaxDocumentBytes}.", 413, "hostedServices.error.inputTooLarge");
      total += pdf.Length;
    }
    if (total > MaxMergeTotalBytes)
      throw new MoleculePdfServiceException($"The merge totals {total} bytes; the limit is {MaxMergeTotalBytes}.", 413, "hostedServices.error.inputTooLarge");
    var arr = new JsonArray(pdfs.Select(p => JsonValue.Create(Convert.ToBase64String(p))).ToArray());
    var res = await RequestAsync("pdf/merge", new JsonObject { ["pdfs"] = arr });
    return Convert.FromBase64String(res.Data);
  }

  public async Task<byte[]> AddWatermark(byte[] pdf, string text, JsonElement? options = null)
  {
    if (pdf is null || pdf.Length == 0)
      throw new MoleculePdfServiceException("\"pdf\" must be non-empty PDF bytes.", 400, "hostedServices.error.invalidInput");
    if (pdf.Length > MaxDocumentBytes)
      throw new MoleculePdfServiceException($"The document is {pdf.Length} bytes; the limit is {MaxDocumentBytes}.", 413, "hostedServices.error.inputTooLarge");
    if (string.IsNullOrWhiteSpace(text) || text.Length > MaxWatermarkTextChars)
      throw new MoleculePdfServiceException($"\"text\" must be 1-{MaxWatermarkTextChars} characters.", 400, "hostedServices.error.invalidInput");
    var body = new JsonObject { ["pdf"] = Convert.ToBase64String(pdf), ["text"] = text };
    if (options.HasValue && options.Value.ValueKind != JsonValueKind.Undefined && options.Value.ValueKind != JsonValueKind.Null)
      body["options"] = JsonNode.Parse(options.Value.GetRawText());
    var res = await RequestAsync("pdf/watermark", body);
    return Convert.FromBase64String(res.Data);
  }

  public Task<double> GetPageCount(byte[] pdf) => Task.FromResult((double)NativePdfReader.GetPageCount(pdf));

  public Task<JsonElement> GetMetadata(byte[] pdf)
  {
    var meta = NativePdfReader.GetMetadata(pdf);
    var obj = new JsonObject { ["pageCount"] = meta.PageCount };
    if (meta.Title is not null) obj["title"] = meta.Title;
    if (meta.Author is not null) obj["author"] = meta.Author;
    if (meta.Subject is not null) obj["subject"] = meta.Subject;
    if (meta.Creator is not null) obj["creator"] = meta.Creator;
    if (meta.CreationDate.HasValue) obj["creationDate"] = meta.CreationDate.Value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    if (meta.ModificationDate.HasValue) obj["modificationDate"] = meta.ModificationDate.Value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    return Task.FromResult(JsonDocument.Parse(obj.ToJsonString()).RootElement.Clone());
  }

  private async Task<HostedPdfResult> RequestAsync(string path, JsonObject body)
  {
    if (string.IsNullOrEmpty(apiKey))
      throw new MoleculePdfServiceException("MOLECULE_API_KEY is not set. Create a project API key on molecule.dev (or with `mlcl apikey create`) and put it in the API .env.", 401, "hostedServices.error.tokenInvalid");
    using var req = new HttpRequestMessage(HttpMethod.Post, $"{servicesUrl}/{path}")
    {
      Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
    };
    req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {apiKey}");
    using var cts = new CancellationTokenSource(timeoutMs);
    using var res = await http.SendAsync(req, cts.Token);
    var text = await res.Content.ReadAsStringAsync(cts.Token);
    JsonObject data;
    try
    {
      data = string.IsNullOrEmpty(text) ? new JsonObject() : (JsonNode.Parse(text) as JsonObject ?? new JsonObject());
    }
    catch (Exception ex)
    {
      throw new MoleculePdfServiceException($"molecule.dev returned {(int)res.StatusCode} with a non-JSON body.", (int)res.StatusCode, null, ex);
    }
    if (!res.IsSuccessStatusCode)
    {
      var errMsg = data["error"]?.GetValue<string>() ?? "error";
      var errKey = data["errorKey"]?.GetValue<string>();
      var hint = Hints.TryGetValue((int)res.StatusCode, out var h) ? $" {h}" : "";
      throw new MoleculePdfServiceException($"molecule.dev {path} failed ({(int)res.StatusCode}): {errMsg}{hint}", (int)res.StatusCode, errKey);
    }
    return new HostedPdfResult(
      data["data"]?.GetValue<string>() ?? "",
      data["mimeType"]?.GetValue<string>() ?? "application/pdf",
      data["pageCount"]?.GetValue<int>() ?? 0,
      data["bytes"]?.GetValue<int>() ?? 0);
  }
}

public sealed record HlsStreamSegment(int Index, double Duration, string Uri);
public sealed record HlsTranscodeVariant(string Profile, string Uri, int Width, int Height, int Bitrate);
public sealed record HlsConfig(string FfmpegPath = "ffmpeg", string? OutputBasePath = null, int SegmentDuration = 6, int HlsVersion = 3);

public delegate Task FfmpegRunner(string executable, string[] args);

public sealed partial class HlsStreamingProvider : IMediaStreamingProvider
{
  [GeneratedRegex(@"^[A-Za-z0-9._-]+$")]
  private static partial Regex SafeComponentRegex();

  [GeneratedRegex(@"^[a-z][a-z0-9+.-]*:", RegexOptions.IgnoreCase)]
  private static partial Regex UrlSchemePrefixRegex();

  private static int streamCounter;
  private readonly string ffmpegPath;
  private readonly string outputBasePath;
  private readonly int defaultSegmentDuration;
  private readonly int hlsVersion;
  private readonly FfmpegRunner runner;
  private readonly Dictionary<string, byte[]> segmentStore = new(StringComparer.Ordinal);

  public HlsStreamingProvider(HlsConfig? config = null, FfmpegRunner? runner = null)
  {
    var cfg = config ?? new HlsConfig();
    ffmpegPath = cfg.FfmpegPath;
    outputBasePath = cfg.OutputBasePath ?? Path.GetTempPath();
    defaultSegmentDuration = cfg.SegmentDuration;
    hlsVersion = cfg.HlsVersion;
    this.runner = runner ?? DefaultFfmpegRunner;
  }

  private static async Task DefaultFfmpegRunner(string exe, string[] args)
  {
    var psi = new System.Diagnostics.ProcessStartInfo(exe)
    {
      UseShellExecute = false,
      RedirectStandardOutput = true,
      RedirectStandardError = true,
    };
    foreach (var arg in args) psi.ArgumentList.Add(arg);
    using var proc = System.Diagnostics.Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start {exe}");
    var stderr = await proc.StandardError.ReadToEndAsync();
    await proc.WaitForExitAsync();
    if (proc.ExitCode != 0) throw new InvalidOperationException($"{exe} exited with {proc.ExitCode}: {stderr}");
  }

  public static string AssertSafePathComponent(string value, string label)
  {
    if (string.IsNullOrEmpty(value) || value is "." or ".." || value.Contains('\0') || !SafeComponentRegex().IsMatch(value))
      throw new InvalidOperationException($"Invalid {label}: must be a non-empty path component matching [A-Za-z0-9._-] (got {JsonSerializer.Serialize(value)})");
    return value;
  }

  public static int AssertSegmentIndex(double index)
  {
    if (double.IsNaN(index) || double.IsInfinity(index) || index < 0 || Math.Floor(index) != index)
      throw new InvalidOperationException($"Invalid segment index: must be a non-negative integer (got {JsonSerializer.Serialize(index)})");
    return (int)index;
  }

  public static string ResolveWithinBase(string baseDir, params string[] parts)
  {
    var resolvedBase = Path.GetFullPath(baseDir).TrimEnd(Path.DirectorySeparatorChar);
    var combined = resolvedBase;
    foreach (var part in parts) combined = Path.GetFullPath(Path.Combine(combined, part));
    if (combined != resolvedBase && !combined.StartsWith(resolvedBase + Path.DirectorySeparatorChar, StringComparison.Ordinal))
      throw new InvalidOperationException($"Resolved path escapes the output directory: {JsonSerializer.Serialize(combined)}");
    return combined;
  }

  public static string AssertLocalInputPath(string inputPath)
  {
    if (inputPath.Contains("://", StringComparison.Ordinal) || UrlSchemePrefixRegex().IsMatch(inputPath) || !Path.IsPathRooted(inputPath))
    {
      throw new InvalidOperationException(
        $"Invalid media input: string inputs must be local absolute file paths (got {JsonSerializer.Serialize(inputPath)}). " +
        "Fetch remote media yourself (with an SSRF guard) and pass a Buffer instead — ffmpeg URLs are rejected to prevent server-side request forgery.");
    }
    return inputPath;
  }

  public static string GenerateMediaPlaylist(IReadOnlyList<HlsStreamSegment> segments, int version = 3, int? targetDuration = null, string playlistType = "vod", int mediaSequence = 0)
  {
    var target = targetDuration ?? (segments.Count == 0 ? 0 : (int)Math.Ceiling(segments.Max(s => s.Duration)));
    var lines = new List<string>
    {
      "#EXTM3U",
      $"#EXT-X-VERSION:{version}",
      $"#EXT-X-TARGETDURATION:{target}",
      $"#EXT-X-MEDIA-SEQUENCE:{mediaSequence}",
      $"#EXT-X-PLAYLIST-TYPE:{playlistType.ToUpperInvariant()}",
    };
    foreach (var seg in segments)
    {
      lines.Add($"#EXTINF:{seg.Duration.ToString("F6", CultureInfo.InvariantCulture)},");
      lines.Add(seg.Uri);
    }
    lines.Add("#EXT-X-ENDLIST");
    lines.Add("");
    return string.Join('\n', lines);
  }

  public static string GenerateMasterPlaylist(IReadOnlyList<HlsTranscodeVariant> variants)
  {
    var lines = new List<string> { "#EXTM3U" };
    foreach (var v in variants)
    {
      lines.Add($"#EXT-X-STREAM-INF:BANDWIDTH={v.Bitrate},RESOLUTION={v.Width}x{v.Height},NAME=\"{v.Profile}\"");
      lines.Add(v.Uri);
    }
    lines.Add("");
    return string.Join('\n', lines);
  }

  private static string NextStreamId() =>
    $"hls-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{Interlocked.Increment(ref streamCounter)}";

  private static async Task<string> PrepareInputAsync(JsonElement input, string dir)
  {
    if (input.ValueKind == JsonValueKind.String)
      return AssertLocalInputPath(input.GetString()!);
    byte[] bytes;
    if (input.ValueKind == JsonValueKind.Object && input.TryGetProperty("base64", out var b64))
      bytes = Convert.FromBase64String(b64.GetString() ?? "");
    else
      bytes = Encoding.UTF8.GetBytes(input.GetRawText());
    var path = Path.Combine(dir, "input.tmp");
    await File.WriteAllBytesAsync(path, bytes);
    return path;
  }

  public async Task<JsonElement> CreateStream(JsonElement input, JsonElement? options = null)
  {
    var streamId = NextStreamId();
    var segDur = options.HasValue && options.Value.TryGetProperty("segmentDuration", out var sd) ? sd.GetInt32() : defaultSegmentDuration;
    var outBase = options.HasValue && options.Value.TryGetProperty("outputPath", out var op) && op.ValueKind == JsonValueKind.String ? op.GetString()! : outputBasePath;
    var outputDir = Path.Combine(outBase, streamId);
    Directory.CreateDirectory(outputDir);
    var inputPath = await PrepareInputAsync(input, outputDir);

    await runner(ffmpegPath,
    [
      "-protocol_whitelist", "file,crypto",
      "-i", inputPath,
      "-codec", "copy",
      "-start_number", "0",
      "-hls_time", segDur.ToString(CultureInfo.InvariantCulture),
      "-hls_list_size", "0",
      "-hls_segment_filename", Path.Combine(outputDir, "seg-%03d.ts"),
      "-f", "hls",
      Path.Combine(outputDir, "index.m3u8"),
    ]);

    var tsFiles = Directory.GetFiles(outputDir, "*.ts").Select(Path.GetFileName).Cast<string>().Order(StringComparer.Ordinal).ToArray();
    var segs = new JsonArray();
    for (var i = 0; i < tsFiles.Length; i++)
    {
      var data = await File.ReadAllBytesAsync(Path.Combine(outputDir, tsFiles[i]));
      segmentStore[$"{streamId}:{i}"] = data;
      segs.Add(new JsonObject { ["index"] = i, ["duration"] = segDur, ["uri"] = $"/{streamId}/{tsFiles[i]}" });
    }
    var result = new JsonObject
    {
      ["id"] = streamId,
      ["protocol"] = "hls",
      ["manifestUri"] = $"/{streamId}/index.m3u8",
      ["duration"] = tsFiles.Length * segDur,
      ["segments"] = segs,
    };
    return JsonDocument.Parse(result.ToJsonString()).RootElement.Clone();
  }

  public async Task<JsonElement> Transcode(JsonElement input, JsonElement[] profiles)
  {
    var streamId = NextStreamId();
    var outputDir = Path.Combine(outputBasePath, streamId);
    Directory.CreateDirectory(outputDir);
    var inputPath = await PrepareInputAsync(input, outputDir);
    var variants = new List<HlsTranscodeVariant>();

    foreach (var p in profiles)
    {
      var name = p.GetProperty("name").GetString() ?? "";
      AssertSafePathComponent(name, "profile name");
      var profileDir = ResolveWithinBase(outputDir, name);
      Directory.CreateDirectory(profileDir);
      var codec = p.TryGetProperty("codec", out var cp) && cp.ValueKind == JsonValueKind.String ? cp.GetString()! : "h264";
      var vBitrate = p.GetProperty("videoBitrate").GetInt32();
      var aBitrate = p.GetProperty("audioBitrate").GetInt32();
      var width = p.GetProperty("width").GetInt32();
      var height = p.GetProperty("height").GetInt32();

      await runner(ffmpegPath,
      [
        "-protocol_whitelist", "file,crypto",
        "-i", inputPath,
        "-c:v", codec == "h264" ? "libx264" : codec,
        "-b:v", vBitrate.ToString(CultureInfo.InvariantCulture),
        "-c:a", "aac",
        "-b:a", aBitrate.ToString(CultureInfo.InvariantCulture),
        "-vf", $"scale={width}:{height}",
        "-start_number", "0",
        "-hls_time", defaultSegmentDuration.ToString(CultureInfo.InvariantCulture),
        "-hls_list_size", "0",
        "-hls_segment_filename", Path.Combine(profileDir, "seg-%03d.ts"),
        "-f", "hls",
        Path.Combine(profileDir, "index.m3u8"),
      ]);
      variants.Add(new HlsTranscodeVariant(name, $"/{streamId}/{name}/index.m3u8", width, height, vBitrate));
    }

    var master = GenerateMasterPlaylist(variants);
    await File.WriteAllTextAsync(Path.Combine(outputDir, "master.m3u8"), master);
    var res = new JsonObject
    {
      ["id"] = streamId,
      ["masterManifestUri"] = $"/{streamId}/master.m3u8",
      ["variants"] = new JsonArray(variants.Select(v => (JsonNode)new JsonObject
      {
        ["profile"] = v.Profile,
        ["uri"] = v.Uri,
        ["width"] = v.Width,
        ["height"] = v.Height,
        ["bitrate"] = v.Bitrate,
      }).ToArray()),
    };
    return JsonDocument.Parse(res.ToJsonString()).RootElement.Clone();
  }

  public string GenerateManifest(JsonElement[] segments, JsonElement? options = null)
  {
    var parsed = segments.Select(s => new HlsStreamSegment(
      s.GetProperty("index").GetInt32(),
      s.GetProperty("duration").GetDouble(),
      s.GetProperty("uri").GetString() ?? "")).ToArray();
    var targetDur = options.HasValue && options.Value.TryGetProperty("segmentDuration", out var sd) ? sd.GetInt32() : defaultSegmentDuration;
    return GenerateMediaPlaylist(parsed, hlsVersion, targetDur);
  }

  public async Task<byte[]> GetSegment(string streamId, double segmentIndex)
  {
    AssertSafePathComponent(streamId, "stream id");
    var idx = AssertSegmentIndex(segmentIndex);
    var key = $"{streamId}:{idx}";
    if (segmentStore.TryGetValue(key, out var cached)) return cached;
    var path = ResolveWithinBase(outputBasePath, streamId, $"seg-{idx:D3}.ts");
    return await File.ReadAllBytesAsync(path);
  }
}

public sealed record MjmlTemplateConfig(
  string ValidationLevel = "soft",
  bool Minify = false,
  bool Beautify = false,
  string? FilePath = null,
  IReadOnlyDictionary<string, TemplateHelper>? Helpers = null,
  IReadOnlyDictionary<string, string>? Partials = null);

public sealed class MjmlTemplates : ITemplatingProvider
{
  private static readonly HashSet<string> KnownTags = new(StringComparer.OrdinalIgnoreCase)
  {
    "mjml", "mj-head", "mj-title", "mj-preview", "mj-style", "mj-attributes", "mj-all", "mj-class", "mj-font", "mj-breakpoint",
    "mj-body", "mj-section", "mj-column", "mj-wrapper", "mj-group", "mj-text", "mj-button", "mj-image", "mj-divider",
    "mj-spacer", "mj-raw", "mj-table", "mj-social", "mj-social-element", "mj-hero", "mj-navbar", "mj-navbar-link",
  };

  private static long counter;
  private readonly HandlebarsTemplates handlebars = new(null, isolatedCounter: true);
  private readonly MjmlTemplateConfig config;

  public MjmlTemplates(MjmlTemplateConfig? config = null)
  {
    this.config = config ?? new MjmlTemplateConfig();
    if (this.config.Helpers is not null)
      foreach (var (name, fn) in this.config.Helpers) handlebars.RegisterHelper(name, fn);
    if (this.config.Partials is not null)
      foreach (var (name, partial) in this.config.Partials) handlebars.RegisterPartial(name, partial);
  }

  public void RegisterHelper(string name, TemplateHelper fn) => handlebars.RegisterHelper(name, fn);
  public void RegisterPartial(string name, string template) => handlebars.RegisterPartial(name, template);

  public async Task<string> Render(string template, JsonElement data, TemplateOptions? options = null)
  {
    var interpolated = await handlebars.Render(template, data, options);
    return CompileMjmlToHtml(interpolated, config.ValidationLevel, config.Minify);
  }

  public async Task<CompiledTemplate> Compile(string template)
  {
    var inner = await handlebars.Compile(template);
    return new CompiledTemplate("mjml-" + Interlocked.Increment(ref counter), template, inner);
  }

  public async Task<string> RenderCompiled(CompiledTemplate compiled, JsonElement data)
  {
    var interpolated = compiled.Compiled is CompiledTemplate inner
      ? await handlebars.RenderCompiled(inner, data)
      : await handlebars.Render(compiled.Source, data);
    var level = config.ValidationLevel == "strict" ? "soft" : config.ValidationLevel;
    return CompileMjmlToHtml(interpolated, level, config.Minify);
  }

  public static string CompileMjmlToHtml(string mjmlSource, string validationLevel = "soft", bool minify = false)
  {
    XDocument doc;
    try
    {
      doc = XDocument.Parse(mjmlSource, LoadOptions.PreserveWhitespace);
    }
    catch (Exception ex)
    {
      if (validationLevel == "strict")
        throw new InvalidOperationException($"MJML validation errors: {ex.Message}", ex);
      return mjmlSource;
    }

    var errors = new List<string>();
    var root = doc.Root;
    if (root is null || !root.Name.LocalName.Equals("mjml", StringComparison.OrdinalIgnoreCase))
      errors.Add("Root element must be <mjml>");
    else
    {
      foreach (var el in root.Descendants())
      {
        var tag = el.Name.LocalName;
        if (tag.StartsWith("mj-", StringComparison.OrdinalIgnoreCase) && !KnownTags.Contains(tag))
          errors.Add($"Element {tag} doesn't exist or is not registered");
      }
      if (root.Element("mj-body") is null)
        errors.Add("Missing <mj-body> inside <mjml>");
    }

    if (errors.Count > 0 && validationLevel == "strict")
      throw new InvalidOperationException($"MJML validation errors: {string.Join("; ", errors)}");

    var head = root?.Element("mj-head");
    var title = head?.Element("mj-title")?.Value.Trim() ?? "";
    var preview = head?.Element("mj-preview")?.Value.Trim();
    var styles = string.Join('\n', head?.Elements("mj-style").Select(e => e.Value) ?? []);
    var bodyEl = root?.Element("mj-body");
    var bgColor = bodyEl?.Attribute("background-color")?.Value;

    var sb = new StringBuilder();
    sb.Append("<!doctype html>\n<html xmlns=\"http://www.w3.org/1999/xhtml\">\n<head>\n");
    sb.Append($"<title>{WebUtility.HtmlEncode(title)}</title>\n");
    sb.Append("<meta http-equiv=\"Content-Type\" content=\"text/html; charset=UTF-8\">\n");
    sb.Append("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n");
    if (!string.IsNullOrEmpty(styles)) sb.Append($"<style type=\"text/css\">{styles}</style>\n");
    sb.Append("</head>\n");
    sb.Append(string.IsNullOrEmpty(bgColor) ? "<body>\n" : $"<body style=\"background-color:{WebUtility.HtmlEncode(bgColor)};\">\n");
    if (!string.IsNullOrEmpty(preview))
      sb.Append($"<div style=\"display:none;font-size:1px;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;\">{WebUtility.HtmlEncode(preview)}</div>\n");
    if (bodyEl is not null)
    {
      sb.Append("<div>\n");
      foreach (var child in bodyEl.Elements()) RenderElement(child, sb);
      sb.Append("</div>\n");
    }
    sb.Append("</body>\n</html>\n");
    var html = sb.ToString();
    return minify ? Regex.Replace(html, @">\s+<", "><").Trim() : html;
  }

  private static void RenderElement(XElement el, StringBuilder sb)
  {
    switch (el.Name.LocalName.ToLowerInvariant())
    {
      case "mj-section":
      case "mj-wrapper":
      case "mj-group":
        var secBg = el.Attribute("background-color")?.Value;
        sb.Append(string.IsNullOrEmpty(secBg) ? "<div style=\"margin:0px auto;max-width:600px;\"><table role=\"presentation\" style=\"width:100%;\"><tbody><tr><td>" : $"<div style=\"background:{WebUtility.HtmlEncode(secBg)};margin:0px auto;max-width:600px;\"><table role=\"presentation\" style=\"width:100%;\"><tbody><tr><td>");
        foreach (var child in el.Elements()) RenderElement(child, sb);
        sb.Append("</td></tr></tbody></table></div>\n");
        break;
      case "mj-column":
        sb.Append("<div class=\"mj-column-per-100\" style=\"display:inline-block;width:100%;vertical-align:top;\">");
        foreach (var child in el.Elements()) RenderElement(child, sb);
        sb.Append("</div>");
        break;
      case "mj-text":
        var color = el.Attribute("color")?.Value ?? "#000000";
        var fontSize = el.Attribute("font-size")?.Value ?? "13px";
        sb.Append($"<div style=\"font-size:{WebUtility.HtmlEncode(fontSize)};color:{WebUtility.HtmlEncode(color)};\">");
        sb.Append(InnerXml(el));
        sb.Append("</div>");
        break;
      case "mj-button":
        var href = el.Attribute("href")?.Value ?? "#";
        var btnBg = el.Attribute("background-color")?.Value ?? "#414141";
        var btnColor = el.Attribute("color")?.Value ?? "#ffffff";
        sb.Append($"<a href=\"{WebUtility.HtmlEncode(href)}\" style=\"display:inline-block;background:{WebUtility.HtmlEncode(btnBg)};color:{WebUtility.HtmlEncode(btnColor)};padding:10px 25px;text-decoration:none;\">{InnerXml(el)}</a>");
        break;
      case "mj-image":
        var src = el.Attribute("src")?.Value ?? "";
        var alt = el.Attribute("alt")?.Value ?? "";
        sb.Append($"<img src=\"{WebUtility.HtmlEncode(src)}\" alt=\"{WebUtility.HtmlEncode(alt)}\" style=\"border:0;display:block;outline:none;width:100%;\" />");
        break;
      case "mj-divider":
        var border = el.Attribute("border-color")?.Value ?? "#000000";
        sb.Append($"<p style=\"border-top:solid 4px {WebUtility.HtmlEncode(border)};font-size:1px;margin:0px auto;width:100%;\"></p>");
        break;
      case "mj-spacer":
        var h = el.Attribute("height")?.Value ?? "20px";
        sb.Append($"<div style=\"height:{WebUtility.HtmlEncode(h)};line-height:{WebUtility.HtmlEncode(h)};\">&#8202;</div>");
        break;
      case "mj-raw":
        sb.Append(InnerXml(el));
        break;
      case "mj-table":
        sb.Append("<table role=\"presentation\" style=\"width:100%;\">");
        sb.Append(InnerXml(el));
        sb.Append("</table>");
        break;
      default:
        sb.Append(el.ToString(SaveOptions.DisableFormatting));
        break;
    }
  }

  private static string InnerXml(XElement el)
  {
    var sb = new StringBuilder();
    foreach (var node in el.Nodes()) sb.Append(node.ToString(SaveOptions.DisableFormatting));
    return sb.ToString();
  }
}

public sealed record ReadabilityWebContentConfig(
  int TimeoutMs = 30_000,
  int MaxFetchBytes = ReadabilityWebContentProvider.MaxFetchBytesLimit,
  string UserAgent = "molecule-web-content/1.0 (+https://www.molecule.dev)",
  bool AllowPrivateNetworks = false);

public sealed partial class ReadabilityWebContentProvider : IWebContentProvider
{
  public const int MaxContentChars = 500_000;
  public const int MaxLinks = 200;
  public const int MaxLinkTextChars = 200;
  public const int MaxHtmlChars = 2_000_000;
  public const int MaxUrlChars = 2048;
  public const int MaxFetchBytesLimit = 3 * 1024 * 1024;
  public const int MaxRedirects = 20;

  public const string PrivateTargetMessage =
    "This URL points at a private, loopback or link-local address, so it was not read. " +
    "Pass `allowPrivateNetworks: true` to the provider to read pages inside your own network.";

  [GeneratedRegex(@"[ \t\r\n\f]+")]
  private static partial Regex SqueezeRegex();

  [GeneratedRegex(@"<(script|style|noscript|svg)\b[^>]*>[\s\S]*?</\1>", RegexOptions.IgnoreCase)]
  private static partial Regex StripNonContentTagsRegex();

  [GeneratedRegex(@"<title\b[^>]*>([\s\S]*?)</title>", RegexOptions.IgnoreCase)]
  private static partial Regex TitleRegex();

  [GeneratedRegex(@"<meta\b[^>]*?(?:name=""description""|property=""og:description"")[^>]*?content=""([^""]*)""|<meta\b[^>]*?content=""([^""]*)""[^>]*?(?:name=""description""|property=""og:description"")", RegexOptions.IgnoreCase)]
  private static partial Regex MetaDescRegex();

  [GeneratedRegex(@"<a\b[^>]*?href=""([^""]+)""[^>]*>([\s\S]*?)</a>", RegexOptions.IgnoreCase)]
  private static partial Regex AnchorRegex();

  [GeneratedRegex(@"<(article|main)\b[^>]*>([\s\S]*?)</\1>", RegexOptions.IgnoreCase)]
  private static partial Regex ArticleRegex();

  [GeneratedRegex(@"<body\b[^>]*>([\s\S]*?)</body>", RegexOptions.IgnoreCase)]
  private static partial Regex BodyRegex();

  [GeneratedRegex(@"<h([1-6])\b[^>]*>([\s\S]*?)</h\1>", RegexOptions.IgnoreCase)]
  private static partial Regex HeadingRegex();

  [GeneratedRegex(@"<p\b[^>]*>([\s\S]*?)</p>", RegexOptions.IgnoreCase)]
  private static partial Regex ParagraphRegex();

  [GeneratedRegex(@"<li\b[^>]*>([\s\S]*?)</li>", RegexOptions.IgnoreCase)]
  private static partial Regex ListItemRegex();

  [GeneratedRegex(@"<[^>]+>")]
  private static partial Regex AnyTagRegex();

  private readonly HttpClient http;
  private readonly ReadabilityWebContentConfig config;
  private readonly Func<string, Task<ResolvedAddress[]>>? dnsResolver;

  public ReadabilityWebContentProvider(
    HttpClient? http = null,
    ReadabilityWebContentConfig? config = null,
    Func<string, Task<ResolvedAddress[]>>? dnsResolver = null)
  {
    this.config = config ?? new ReadabilityWebContentConfig();
    this.dnsResolver = dnsResolver;
    this.http = http ?? new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
  }

  public static void AssertPublicLiteral(Uri uri)
  {
    var host = uri.Host.Trim('[', ']');
    if (IPAddress.TryParse(host, out var ip))
    {
      var family = ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? 6 : 4;
      if (!Uptime.IsDialable([new ResolvedAddress(ip.ToString(), family)]))
        throw new InvalidOperationException(PrivateTargetMessage);
    }
  }

  private async Task EnsurePublicTargetAsync(Uri uri)
  {
    if (config.AllowPrivateNetworks) return;
    AssertPublicLiteral(uri);
    var host = uri.Host.Trim('[', ']');
    if (IPAddress.TryParse(host, out _)) return;
    ResolvedAddress[] resolved;
    if (dnsResolver is not null)
    {
      resolved = await dnsResolver(host);
    }
    else
    {
      var addrs = await Dns.GetHostAddressesAsync(host);
      resolved = addrs.Select(a => new ResolvedAddress(a.ToString(), a.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? 6 : 4)).ToArray();
    }
    if (resolved.Length == 0 || !Uptime.IsDialable(resolved))
      throw new InvalidOperationException(PrivateTargetMessage);
  }

  private static string Squeeze(string text) => SqueezeRegex().Replace(text, " ").Trim();

  private static string StripTags(string html) =>
    Squeeze(WebUtility.HtmlDecode(AnyTagRegex().Replace(html, " ")));

  private static string HtmlToMarkdown(string html)
  {
    var cleaned = StripNonContentTagsRegex().Replace(html, "");
    var parts = new List<string>();
    var blockRx = new Regex(@"<(h[1-6]|p|li|pre)\b[^>]*>([\s\S]*?)</\1>", RegexOptions.IgnoreCase);
    var matches = blockRx.Matches(cleaned);
    if (matches.Count > 0)
    {
      foreach (Match m in matches)
      {
        var tag = m.Groups[1].Value.ToLowerInvariant();
        var inner = StripTags(m.Groups[2].Value);
        if (string.IsNullOrEmpty(inner)) continue;
        if (tag.StartsWith('h') && tag.Length == 2 && char.IsDigit(tag[1]))
          parts.Add(new string('#', tag[1] - '0') + " " + inner);
        else if (tag == "li")
          parts.Add("- " + inner);
        else if (tag == "pre")
          parts.Add("```\n" + WebUtility.HtmlDecode(AnyTagRegex().Replace(m.Groups[2].Value, "")).Trim() + "\n```");
        else
          parts.Add(inner);
      }
    }
    if (parts.Count > 0) return string.Join("\n\n", parts);
    return StripTags(cleaned);
  }

  public static JsonObject ExtractReadable(string html, string? baseUrl = null, string format = "markdown", bool includeLinks = false, int maxContentChars = MaxContentChars)
  {
    var effectiveFormat = format == "text" ? "text" : "markdown";
    var titleMatch = TitleRegex().Match(html);
    var title = titleMatch.Success ? Squeeze(WebUtility.HtmlDecode(titleMatch.Groups[1].Value)) : null;
    if (string.IsNullOrEmpty(title)) title = null;

    var descMatch = MetaDescRegex().Match(html);
    var descRaw = descMatch.Success ? (descMatch.Groups[1].Success ? descMatch.Groups[1].Value : descMatch.Groups[2].Value) : null;
    var description = string.IsNullOrWhiteSpace(descRaw) ? null : WebUtility.HtmlDecode(descRaw).Trim();

    JsonArray? linksArr = null;
    if (includeLinks)
    {
      linksArr = [];
      var seen = new HashSet<string>(StringComparer.Ordinal);
      Uri? baseUri = !string.IsNullOrEmpty(baseUrl) && Uri.TryCreate(baseUrl, UriKind.Absolute, out var bu) ? bu : null;
      foreach (Match m in AnchorRegex().Matches(html))
      {
        if (linksArr.Count >= MaxLinks) break;
        var rawHref = WebUtility.HtmlDecode(m.Groups[1].Value).Trim();
        if (string.IsNullOrEmpty(rawHref)) continue;
        Uri? resolved = null;
        if (Uri.TryCreate(rawHref, UriKind.Absolute, out var abs) && abs.Scheme is "http" or "https")
          resolved = abs;
        else if (baseUri is not null && Uri.TryCreate(baseUri, rawHref, out var rel) && rel.Scheme is "http" or "https")
          resolved = rel;
        if (resolved is null) continue;
        var hrefStr = resolved.AbsoluteUri;
        if (!seen.Add(hrefStr)) continue;
        var linkText = StripTags(m.Groups[2].Value);
        if (linkText.Length > MaxLinkTextChars) linkText = linkText[..MaxLinkTextChars];
        linksArr.Add(new JsonObject { ["url"] = hrefStr, ["text"] = linkText });
      }
    }

    var articleMatch = ArticleRegex().Match(html);
    var bodyMatch = BodyRegex().Match(html);
    var targetHtml = articleMatch.Success ? articleMatch.Groups[2].Value : (bodyMatch.Success ? bodyMatch.Groups[1].Value : html);
    targetHtml = StripNonContentTagsRegex().Replace(targetHtml, "");

    var content = effectiveFormat == "markdown" ? HtmlToMarkdown(targetHtml) : StripTags(targetHtml);
    var truncated = content.Length > maxContentChars;
    if (truncated) content = content[..maxContentChars];

    var obj = new JsonObject();
    if (title is not null) obj["title"] = title;
    if (description is not null) obj["description"] = description;
    obj["content"] = content;
    obj["format"] = effectiveFormat;
    if (linksArr is not null) obj["links"] = linksArr;
    obj["truncated"] = truncated;
    return obj;
  }

  private static (string? Url, string? Html, string? BaseUrl, string Format, bool IncludeLinks) PlanRead(JsonElement source, JsonElement? options)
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
      if (html.Length > MaxHtmlChars)
        throw new InvalidOperationException($"\"html\" is {html.Length} characters; the limit is {MaxHtmlChars}.");
    }

    string? baseUrl = source.ValueKind == JsonValueKind.Object && source.TryGetProperty("baseUrl", out var buEl) && buEl.ValueKind == JsonValueKind.String && buEl.GetString()!.Length > 0
      ? buEl.GetString() : null;
    if (baseUrl is not null && (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var bu) || bu.Scheme is not ("http" or "https")))
      throw new InvalidOperationException("\"baseUrl\" must be an absolute http(s) URL.");

    var format = "markdown";
    var includeLinks = false;
    if (options.HasValue && options.Value.ValueKind == JsonValueKind.Object)
    {
      var opt = options.Value;
      if (opt.TryGetProperty("mode", out var modeEl) && modeEl.ValueKind != JsonValueKind.Null && modeEl.ValueKind != JsonValueKind.Undefined)
      {
        if (modeEl.GetString() != "raw")
          throw new InvalidOperationException("mode \"browser\" needs a browser engine; this provider never executes page JavaScript. Use a Chromium-backed provider (the hosted molecule.dev one) for script-rendered pages.");
      }
      if (opt.TryGetProperty("format", out var fmtEl) && fmtEl.ValueKind != JsonValueKind.Null && fmtEl.ValueKind != JsonValueKind.Undefined)
      {
        var f = fmtEl.GetString();
        if (f is not ("markdown" or "text"))
          throw new InvalidOperationException("\"options.format\" must be \"markdown\" or \"text\".");
        format = f;
      }
      if (opt.TryGetProperty("includeLinks", out var ilEl) && ilEl.ValueKind != JsonValueKind.Null && ilEl.ValueKind != JsonValueKind.Undefined)
      {
        if (ilEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
          throw new InvalidOperationException("\"options.includeLinks\" must be a boolean.");
        includeLinks = ilEl.GetBoolean();
      }
      if (opt.TryGetProperty("settleMs", out var sEl) && sEl.ValueKind != JsonValueKind.Null && sEl.ValueKind != JsonValueKind.Undefined)
      {
        if (!sEl.TryGetInt32(out var settleMs) || settleMs < 0 || settleMs > 5000)
          throw new InvalidOperationException("\"options.settleMs\" must be an integer from 0 to 5000.");
        if (settleMs > 0)
          throw new InvalidOperationException("\"options.settleMs\" waits for client-side rendering, which this provider never runs.");
      }
    }
    return (url, html, baseUrl, format, includeLinks);
  }

  public async Task<JsonElement> Fetch(JsonElement source, JsonElement? options = null)
  {
    var plan = PlanRead(source, options);
    if (plan.Url is null) throw new InvalidOperationException("Pass exactly one of \"url\" or \"html\".");

    using var cts = new CancellationTokenSource(config.TimeoutMs);
    var currentUrl = plan.Url;
    for (var hop = 0; ; hop++)
    {
      var uri = new Uri(currentUrl);
      await EnsurePublicTargetAsync(uri);
      using var req = new HttpRequestMessage(HttpMethod.Get, uri);
      req.Headers.TryAddWithoutValidation("User-Agent", config.UserAgent);
      req.Headers.TryAddWithoutValidation("Accept", "text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1");
      using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
      var status = (int)res.StatusCode;
      if (status is >= 300 and < 400 && res.Headers.Location is { } location)
      {
        if (hop >= MaxRedirects)
          throw new InvalidOperationException($"The page redirects more than {MaxRedirects} times.");
        var next = location.IsAbsoluteUri ? location : new Uri(uri, location);
        if (next.Scheme is not ("http" or "https"))
          throw new InvalidOperationException("\"url\" must be an absolute http(s) URL.");
        currentUrl = next.AbsoluteUri;
        continue;
      }

      await using var stream = await res.Content.ReadAsStreamAsync(cts.Token);
      using var ms = new MemoryStream();
      var buf = new byte[16384];
      int read;
      while ((read = await stream.ReadAsync(buf, cts.Token)) > 0)
      {
        if (ms.Length + read > config.MaxFetchBytes)
          throw new InvalidOperationException($"The page is over {(config.MaxFetchBytes / (1024.0 * 1024.0)).ToString("F0", CultureInfo.InvariantCulture)} MB — refused rather than read into memory.");
        ms.Write(buf, 0, read);
      }
      var bytes = ms.ToArray();
      var html = Encoding.UTF8.GetString(bytes);
      var extracted = ExtractReadable(html, currentUrl, plan.Format, plan.IncludeLinks);
      var obj = new JsonObject
      {
        ["url"] = plan.Url,
        ["finalUrl"] = currentUrl,
        ["statusCode"] = status,
      };
      if (res.Content.Headers.ContentType?.ToString() is { Length: > 0 } ct) obj["contentType"] = ct;
      foreach (var kv in extracted) obj[kv.Key] = kv.Value?.DeepClone();
      obj["bytes"] = bytes.Length;
      return JsonDocument.Parse(obj.ToJsonString()).RootElement.Clone();
    }
  }

  public Task<JsonElement> Extract(JsonElement source, JsonElement? options = null)
  {
    var plan = PlanRead(source, options);
    if (plan.Html is null) throw new InvalidOperationException("Pass exactly one of \"url\" or \"html\".");
    var extracted = ExtractReadable(plan.Html, plan.BaseUrl, plan.Format, plan.IncludeLinks);
    var obj = new JsonObject();
    if (plan.BaseUrl is not null) obj["url"] = plan.BaseUrl;
    foreach (var kv in extracted) obj[kv.Key] = kv.Value?.DeepClone();
    obj["bytes"] = Encoding.UTF8.GetByteCount(plan.Html);
    return Task.FromResult(JsonDocument.Parse(obj.ToJsonString()).RootElement.Clone());
  }
}
