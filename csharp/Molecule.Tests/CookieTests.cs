using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CookieTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(1780000000123); }
  [Fact]
  public async Task PublishedParserAndSerialization()
  {
    var data = JsonNode.Parse(await Published.Run("cookies.mjs"))!;
    Assert.Equal(756, data["parse"]!.AsArray().Count);
    foreach (var entry in data["parse"]!.AsArray())
    {
      var kind = entry!["kind"]!.ToString() == "hono" ? MiddlewareFlavor.Hono : MiddlewareFlavor.Express;
      var parser = new CookieParser(kind);
      var keys = entry["keys"]?.Deserialize<string[]>();
      if (entry["error"] is { } error)
      {
        Assert.Equal(error.ToString(), Assert.Throws<ArgumentException>(() => parser.Create(keys)).Message);
        continue;
      }
      var handler = parser.Create(keys);
      var ctx = new DefaultHttpContext();
      ctx.Request.Headers.Cookie = entry["cookie"]!.ToString();
      int next = 0;
      Task Next(HttpContext _) { next++; return Task.CompletedTask; }
      await handler(ctx, Next);
      ctx.Request.Headers.Cookie = "override=yes";
      await handler(ctx, Next);
      var state = CookieParser.Get(ctx)!;
      var value = JsonSerializer.SerializeToNode(new { state.Cookies, state.SignedCookies, state.HasKey, next }, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(entry["result"], value), $"{kind} expected {entry}, got {value}");
    }
    var serializer = new CookieParser(MiddlewareFlavor.Hono, new Clock());
    Assert.Equal(168, data["serialize"]!.AsArray().Count);
    foreach (var entry in data["serialize"]!.AsArray())
    {
      try
      {
        var actual = serializer.SerializeCookie(entry!["name"]!.ToString(), entry["value"]!.ToString(), entry["options"]!.AsObject(), entry["secret"]?.ToString());
        Assert.Null(entry["error"]);
        Assert.Equal(entry["result"]!.ToString(), actual);
      }
      catch (Exception e) when (e is InvalidOperationException or ArgumentException) { Assert.Equal(entry!["error"]?.ToString(), e.Message); }
    }
  }
}
