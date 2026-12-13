using Microsoft.AspNetCore.Http;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class BodyParserError(string message, int status, string? errorKey = null, string? type = null) : Exception(message)
{
  public int StatusCode => status;
  public string? ErrorKey => errorKey;
  public string? Type => type;
}

public sealed record JsonParserOptions(
  string? Limit = null,
  string[]? Types = null,
  bool Strict = true,
  bool Inflate = true,
  Action<HttpContext, byte[], string>? Verify = null);

public sealed class BodyParser(MiddlewareFlavor flavor)
{
  public static readonly object BodyKey = new();
  public static readonly object RawBodyKey = new();
  public static readonly object RawBytesKey = new();
  public static JsonNode? Body(HttpContext ctx) => ctx.Items[BodyKey] as JsonNode;
  public static string? RawBody(HttpContext ctx) => ctx.Items[RawBodyKey] as string;
  public static byte[]? RawBytes(HttpContext ctx) => ctx.Items[RawBytesKey] as byte[];
  public static bool IsUrlEncoded(string? contentType) =>
    Regex.IsMatch(contentType ?? "", @"^application/x-www-form-urlencoded(?:\s*;|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  public static bool IsMultipartBody(string? contentType) =>
    Regex.IsMatch(contentType ?? "", @"^multipart/", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  const int FormMaxFields = 100;
  const int FormMaxFieldNameBytes = 100;
  const int FormMaxFieldBytes = 1024 * 1024;
  const long FormMaxTotalBytes = 2 * 1024 * 1024;

  static long ByteLimit(string limit)
  {
    var m = Regex.Match(limit, @"\A([0-9.]+)\s*(b|kb|mb|gb)?\z", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    if (m.Success && double.TryParse(m.Groups[1].Value, System.Globalization.NumberStyles.AllowDecimalPoint, System.Globalization.CultureInfo.InvariantCulture, out var number))
    {
      var bytes = Math.Floor(number * (m.Groups[2].Value.ToLowerInvariant() switch { "gb" => 1073741824, "mb" => 1048576, "kb" => 1024, _ => 1 }));
      if (bytes is >= 1 and <= 9007199254740991) return (long)bytes;
    }
    throw new ArgumentOutOfRangeException(null, "Invalid request body limit.");
  }
  static bool Matches(string actual, string pattern)
  {
    var expected = pattern.ToLowerInvariant().Split('/');
    var parts = actual.Split('/');
    if (expected.Length < 2 || parts.Length < 2) return actual == pattern.ToLowerInvariant();
    if (expected[0] != "*" && expected[0] != parts[0]) return false;
    return expected[1].StartsWith("*+", StringComparison.Ordinal) ? parts[1].EndsWith(expected[1][1..], StringComparison.Ordinal) : expected[1] == "*" || expected[1] == parts[1];
  }
  static string? ExtractCharset(string contentType)
  {
    var m = Regex.Match(contentType, @";\s*charset\s*=\s*""?([^"";\s]+)""?", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    return m.Success ? m.Groups[1].Value : null;
  }
  sealed class TooLarge : Exception;
  static async Task<byte[]> ReadStreamBytes(Stream source, long limit, CancellationToken cancel)
  {
    using var bytes = new MemoryStream();
    var chunk = new byte[8192];
    while (await source.ReadAsync(chunk, cancel) is var n && n > 0)
    {
      if (limit > 0 && bytes.Length + n > limit) throw new TooLarge();
      bytes.Write(chunk, 0, n);
    }
    return bytes.ToArray();
  }
  static async Task<byte[]> ReadBodyBytes(HttpRequest req, long limit, string encoding, CancellationToken cancel)
  {
    if (encoding == "identity")
    {
      if (limit > 0 && req.ContentLength > limit) throw new TooLarge();
      return await ReadStreamBytes(req.Body, limit, cancel);
    }
    if (encoding == "gzip")
    {
      await using var gz = new GZipStream(req.Body, CompressionMode.Decompress, leaveOpen: true);
      return await ReadStreamBytes(gz, limit, cancel);
    }
    if (encoding == "br")
    {
      await using var br = new BrotliStream(req.Body, CompressionMode.Decompress, leaveOpen: true);
      return await ReadStreamBytes(br, limit, cancel);
    }
    if (encoding == "deflate")
    {
      var compressed = await ReadStreamBytes(req.Body, limit > 0 ? Math.Max(limit * 4, 65536) : 0, cancel);
      if (compressed.Length == 0) return [];
      bool isZlib = compressed.Length >= 2 && (compressed[0] & 0x0f) == 8 && ((compressed[0] << 8) + compressed[1]) % 31 == 0;
      using var input = new MemoryStream(compressed, false);
      if (isZlib)
      {
        await using var zlib = new ZLibStream(input, CompressionMode.Decompress, leaveOpen: false);
        return await ReadStreamBytes(zlib, limit, cancel);
      }
      await using var deflate = new DeflateStream(input, CompressionMode.Decompress, leaveOpen: false);
      return await ReadStreamBytes(deflate, limit, cancel);
    }
    throw new BodyParserError($"unsupported content encoding \"{encoding}\"", 415, "middleware.error.badRequest", "encoding.unsupported");
  }
  static JsonNode? ParseJson(string text)
  {
    using var doc = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 256 });
    return ConvertNode(doc.RootElement);
  }
  static JsonNode? ConvertNode(JsonElement element)
  {
    if (element.ValueKind == JsonValueKind.Object)
    {
      var result = new JsonObject();
      foreach (var field in element.EnumerateObject()) result[field.Name] = ConvertNode(field.Value);
      return result;
    }
    if (element.ValueKind == JsonValueKind.Array) return new JsonArray(element.EnumerateArray().Select(ConvertNode).ToArray());
    return JsonSerializer.SerializeToNode(element);
  }
  static void Form(string text, JsonObject result, bool expressLimits, bool totalLimit = false)
  {
    var count = 0;
    long totalBytes = 0;
    foreach (var pair in text.Split('&', StringSplitOptions.RemoveEmptyEntries))
    {
      var parts = pair.Split('=', 2);
      var key = WebUtility.UrlDecode(parts[0]);
      var value = parts.Length == 2 ? WebUtility.UrlDecode(parts[1]) : "";
      int keyBytes = Encoding.UTF8.GetByteCount(key);
      int valueBytes = Encoding.UTF8.GetByteCount(value);
      if (++count > FormMaxFields || valueBytes > FormMaxFieldBytes) throw new TooLarge();
      if (expressLimits && keyBytes > FormMaxFieldNameBytes) throw new TooLarge();
      if (expressLimits || totalLimit)
      {
        totalBytes += keyBytes + valueBytes;
        if (totalBytes > FormMaxTotalBytes) throw new TooLarge();
      }
      try { result[key] = ParseJson(value); } catch (JsonException) { result[key] = value; }
    }
  }
  public HttpMiddleware Default() => Build(new JsonParserOptions("2mb"), true);
  public HttpMiddleware Create(JsonObject? options = null)
  {
    options ??= new();
    var types = options["type"] is JsonArray list ? list.Select(v => v!.ToString()).ToArray()
      : options["type"] is { } single ? new[] { single.ToString() } : null;
    var strict = options["strict"]?.GetValueKind() != JsonValueKind.False;
    var inflate = options["inflate"]?.GetValueKind() != JsonValueKind.False;
    return Build(new JsonParserOptions(options["limit"]?.ToString(), types, strict, inflate), false);
  }
  public HttpMiddleware Create(JsonParserOptions options) => Build(options, false);
  public HttpMiddleware CreateRaw(string? limit = null, string[]? types = null)
  {
    var byteLimit = ByteLimit(limit ?? "100kb");
    var rawTypes = types is { Length: > 0 } configured ? configured : ["application/octet-stream"];
    return async (ctx, next) =>
    {
      var req = ctx.Request;
      var contentType = req.ContentType ?? "";
      var type = contentType.Split(';')[0].Trim().ToLowerInvariant();
      if (ctx.Items.ContainsKey(BodyKey) || ctx.Items.ContainsKey(RawBytesKey) || !rawTypes.Any(t => Matches(type, t)))
      {
        await next(ctx); return;
      }
      try
      {
        var buffer = await ReadBodyBytes(req, byteLimit, "identity", ctx.RequestAborted);
        ctx.Items[RawBytesKey] = buffer;
        if (buffer.Length > 0) ctx.Items[RawBodyKey] = Encoding.UTF8.GetString(buffer);
      }
      catch (Exception e) when (e is TooLarge or IOException or InvalidDataException)
      {
        var large = e is TooLarge;
        throw new BodyParserError(
          large ? "The request is too large." : "Bad request.",
          large ? 413 : 400,
          large ? "middleware.error.payloadTooLarge" : "middleware.error.badRequest");
      }
      await next(ctx);
    };
  }
  HttpMiddleware Build(JsonParserOptions options, bool defaults)
  {
    var hono = flavor == MiddlewareFlavor.Hono;
    var fastifyOrNest = flavor is MiddlewareFlavor.Fastify or MiddlewareFlavor.NestJs;
    var limit = ByteLimit(options.Limit ?? (defaults ? "2mb" : "100kb"));
    var types = options.Types is { Length: > 0 } configured ? configured : ["application/json"];
    var strict = options.Strict;
    var inflate = options.Inflate;
    var verify = options.Verify;
    return async (ctx, next) =>
    {
      var req = ctx.Request;
      var contentType = req.ContentType ?? "";
      var type = contentType.Split(';')[0].Trim().ToLowerInvariant();
      if (fastifyOrNest && IsMultipartBody(contentType))
      {
        if (ctx.Items[BodyKey] == null) ctx.Items[BodyKey] = new JsonObject();
        await next(ctx); return;
      }
      bool form = defaults && IsUrlEncoded(contentType);
      if (ctx.Items.ContainsKey(BodyKey) || !form && !types.Any(t => Matches(type, t)))
      {
        if ((hono || fastifyOrNest || defaults) && ctx.Items[BodyKey] == null) ctx.Items[BodyKey] = new JsonObject();
        await next(ctx); return;
      }
      try
      {
        if (form)
        {
          if (flavor == MiddlewareFlavor.Express)
          {
            var fields = new JsonObject();
            ctx.Items[BodyKey] = fields;
            byte[] formBytes;
            try { formBytes = await ReadStreamBytes(req.Body, 0, ctx.RequestAborted); }
            catch (OperationCanceledException) when (ctx.RequestAborted.IsCancellationRequested) { return; }
            Form(Encoding.Latin1.GetString(formBytes), fields, expressLimits: true);
            ctx.Items[BodyKey] = fields;
          }
          else
          {
            var formBytes = await ReadBodyBytes(req, limit, "identity", ctx.RequestAborted);
            var formText = Encoding.UTF8.GetString(formBytes);
            if (formText.StartsWith('\ufeff')) formText = formText[1..];
            var fields = new JsonObject();
            Form(formText, fields, expressLimits: false, totalLimit: fastifyOrNest);
            ctx.Items[BodyKey] = fields;
          }
        }
        else
        {
          var charset = ExtractCharset(contentType);
          if (flavor == MiddlewareFlavor.Express && charset != null && !charset.Equals("utf-8", StringComparison.OrdinalIgnoreCase) && !charset.Equals("utf8", StringComparison.OrdinalIgnoreCase))
            throw new BodyParserError($"unsupported charset \"{charset.ToUpperInvariant()}\"", 415, "middleware.error.badRequest", "charset.unsupported");

          var encoding = req.Headers.ContentEncoding.ToString().Trim().ToLowerInvariant();
          if (string.IsNullOrEmpty(encoding)) encoding = "identity";
          if (flavor == MiddlewareFlavor.Express)
          {
            if (!inflate && encoding != "identity")
              throw new BodyParserError("content encoding unsupported", 415, "middleware.error.badRequest", "encoding.unsupported");
            if (encoding is not ("identity" or "gzip" or "deflate" or "br"))
              throw new BodyParserError($"unsupported content encoding \"{encoding}\"", 415, "middleware.error.badRequest", "encoding.unsupported");
          }

          var rawBytes = await ReadBodyBytes(req, limit, flavor == MiddlewareFlavor.Express ? encoding : "identity", ctx.RequestAborted);
          if (rawBytes.Length == 0)
          {
            ctx.Items[BodyKey] = new JsonObject();
          }
          else
          {
            var raw = Encoding.UTF8.GetString(rawBytes);
            if (raw.StartsWith('\ufeff')) raw = raw[1..];
            if (defaults) ctx.Items[RawBodyKey] = raw;
            if (verify != null)
            {
              try { verify(ctx, rawBytes, "utf-8"); }
              catch (BodyParserError) { throw; }
              catch (Exception ve) { throw new BodyParserError(ve.Message, 403, null, "entity.verify.failed"); }
            }
            if (strict && raw.TrimStart(' ', '\t', '\r', '\n').FirstOrDefault() is not ('{' or '[')) throw new JsonException();
            ctx.Items[BodyKey] = ParseJson(raw);
          }
        }
      }
      catch (BodyParserError) when (!form) { throw; }
      catch (Exception e) when (e is JsonException or TooLarge or IOException or InvalidDataException)
      {
        var large = e is TooLarge;
        var key = large ? "middleware.error.payloadTooLarge" : "middleware.error.badRequest";
        var status = large ? 413 : 400;
        var message = large ? "The request is too large." : "Bad request.";
        if (!form) throw hono ? new BodyParserError("Invalid JSON request body.", 400) : new BodyParserError(message, status, key);
        ctx.Response.StatusCode = status;
        await ctx.Response.WriteAsJsonAsync(new { error = message, errorKey = key }); return;
      }
      await next(ctx);
    };
  }
}
