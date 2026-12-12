using Microsoft.AspNetCore.Http;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed class BodyParserError(string message, int status, string? errorKey = null) : Exception(message)
{
  public int StatusCode => status;
  public string? ErrorKey => errorKey;
}
public sealed class BodyParser(MiddlewareFlavor flavor)
{
  public static readonly object BodyKey = new();
  public static readonly object RawBodyKey = new();
  public static JsonNode? Body(HttpContext ctx) => ctx.Items[BodyKey] as JsonNode;
  public static string? RawBody(HttpContext ctx) => ctx.Items[RawBodyKey] as string;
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
  sealed class TooLarge : Exception;
  static async Task<string> Read(HttpRequest req, long limit, CancellationToken cancel)
  {
    if (req.ContentLength > limit) throw new TooLarge();
    using var bytes = new MemoryStream();
    var chunk = new byte[8192];
    while (await req.Body.ReadAsync(chunk, cancel) is var n && n > 0)
    {
      if (bytes.Length + n > limit) throw new TooLarge();
      bytes.Write(chunk, 0, n);
    }
    var text = Encoding.UTF8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length);
    return text.StartsWith('\ufeff') ? text[1..] : text;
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
  static void Form(string text, JsonObject result)
  {
    var count = 0;
    foreach (var pair in text.Split('&', StringSplitOptions.RemoveEmptyEntries))
    {
      var parts = pair.Split('=', 2);
      var key = System.Net.WebUtility.UrlDecode(parts[0]);
      var value = parts.Length == 2 ? System.Net.WebUtility.UrlDecode(parts[1]) : "";
      if (++count > 100 || Encoding.UTF8.GetByteCount(value) > 1048576) throw new TooLarge();
      try { result[key] = ParseJson(value); } catch (JsonException) { result[key] = value; }
    }
  }
  public HttpMiddleware Default() => Build(new(), true);
  public HttpMiddleware Create(JsonObject? options = null) => Build(options ?? new(), false);
  HttpMiddleware Build(JsonObject options, bool defaults)
  {
    var hono = flavor == MiddlewareFlavor.Hono;
    var limit = ByteLimit(options["limit"]?.ToString() ?? (defaults ? "2mb" : "100kb"));
    var types = options["type"] is JsonArray list ? list.Select(v => v!.ToString()).ToArray() : [options["type"]?.ToString() ?? "application/json"];
    var strict = options["strict"]?.GetValueKind() != JsonValueKind.False;
    return async (ctx, next) =>
    {
      var req = ctx.Request;
      var type = req.ContentType?.Split(';')[0].Trim().ToLowerInvariant() ?? "";
      bool form = defaults && type == "application/x-www-form-urlencoded";
      if (ctx.Items.ContainsKey(BodyKey) || !form && !types.Any(t => Matches(type, t)))
      {
        if ((hono || defaults) && ctx.Items[BodyKey] == null) ctx.Items[BodyKey] = new JsonObject();
        await next(ctx); return;
      }
      try
      {
        var raw = await Read(req, limit, ctx.RequestAborted);
        if (form)
        {
          var fields = new JsonObject();
          if (!hono) ctx.Items[BodyKey] = fields;
          Form(hono ? raw : Encoding.Latin1.GetString(Encoding.UTF8.GetBytes(raw)), fields); ctx.Items[BodyKey] = fields;
        }
        else if (raw.Length == 0) ctx.Items[BodyKey] = new JsonObject();
        else
        {
          if (defaults) ctx.Items[RawBodyKey] = raw;
          if (strict && raw.TrimStart(' ', '\t', '\r', '\n').FirstOrDefault() is not ('{' or '[')) throw new JsonException();
          ctx.Items[BodyKey] = ParseJson(raw);
        }
      }
      catch (Exception e) when (e is JsonException or TooLarge or IOException)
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
