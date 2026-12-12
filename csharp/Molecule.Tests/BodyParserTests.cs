using Microsoft.AspNetCore.Http;
using Molecule.Core;
using System.Text;
using System.Text.Json.Nodes;
namespace Molecule.Tests;

public class BodyParserTests
{
  [Fact]
  public async Task PublishedBodies()
  {
    var cases = JsonNode.Parse(await Published.Run("body.mjs"))!.AsArray();
    Assert.Equal(1008, cases.Count);
    foreach (var row in cases)
    {
      var parser = new BodyParser(row!["kind"]!.ToString() == "hono" ? MiddlewareFlavor.Hono : MiddlewareFlavor.Express);
      var handler = row["options"] is JsonObject opts ? parser.Create(opts) : parser.Default();
      var ctx = new DefaultHttpContext();
      var bytes = Encoding.UTF8.GetBytes(row["body"]!.ToString());
      ctx.Request.ContentType = row["type"]!.ToString();
      ctx.Request.ContentLength = bytes.Length;
      await using var input = new MemoryStream(bytes);
      await using var output = new MemoryStream();
      ctx.Request.Body = input; ctx.Response.Body = output;
      var observed = new JsonObject();
      try
      {
        await handler(ctx, _ => { observed["next"] = true; return Task.CompletedTask; });
        if (output.Length > 0) { observed["status"] = ctx.Response.StatusCode; observed["payload"] = JsonNode.Parse(output.ToArray()); }
      }
      catch (BodyParserError error)
      {
        if (error.ErrorKey == null) observed["error"] = error.Message;
        else { observed["status"] = error.StatusCode; observed["errorKey"] = error.ErrorKey; }
      }
      if (ctx.Items.ContainsKey(BodyParser.BodyKey)) observed["body"] = BodyParser.Body(ctx);
      if (BodyParser.RawBody(ctx) is { } raw) observed["rawBody"] = raw;
      Assert.True(JsonNode.DeepEquals(row["expected"], observed), $"expected {row}, got {observed}");
    }
  }
}
