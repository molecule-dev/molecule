using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
namespace Molecule.Tests;

public class CorsBondTests
{
  [Fact]
  public async Task PublishedCorsResponses()
  {
    var rows = JsonNode.Parse(await Published.Run("cors-bonds.mjs"))!.AsArray();
    Assert.Equal(1728, rows.Count);
    var config = new ConfigurationBuilder().Build();
    foreach (var entry in rows)
    {
      var factory = new CorsMiddleware(entry!["kind"]!.ToString() == "hono" ? MiddlewareFlavor.Hono : MiddlewareFlavor.Express, config);
      HttpMiddleware Create() => entry["options"] is JsonObject opts ? factory.Create(opts) : factory.Default();
      if (entry["error"] is { } error) { Assert.Equal(error.ToString(), Assert.Throws<ArgumentException>(() => Create()).Message); continue; }
      var ctx = new DefaultHttpContext();
      ctx.Request.Method = entry["method"]!.ToString();
      if (entry["origin"] is { } origin) ctx.Request.Headers.Origin = origin.ToString();
      if (entry["request"] is { } request) ctx.Request.Headers.AccessControlRequestHeaders = request.ToString();
      if (entry["vary"] is { } vary) ctx.Response.Headers.Vary = vary.ToString();
      int next = 0;
      await Create()(ctx, _ => { next++; return Task.CompletedTask; });
      var actual = JsonSerializer.SerializeToNode(new { next, ended = next == 0, status = ctx.Response.StatusCode, headers = ctx.Response.Headers.ToDictionary(p => p.Key.ToLowerInvariant(), p => p.Value.ToString()) });
      Assert.True(JsonNode.DeepEquals(entry["result"], actual), $"expected {entry}, got {actual}");
    }
  }
}
