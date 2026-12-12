using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class MiddlewareTests
{
  private static void Compare(JsonNode? reference, object actual) => Assert.True(JsonNode.DeepEquals(reference, JsonSerializer.SerializeToNode(actual)), $"Expected {reference}, got {JsonSerializer.Serialize(actual)}");

  [Fact]
  public async Task PublishedParserFactoriesAndOrigins()
  {
    var expected = JsonNode.Parse(await Published.Run("middleware.mjs"))!;
    var parsers = new HttpParsers(new Bonds([]));
    var context = new DefaultHttpContext();
    var i = 0;
    foreach (var (slot, args) in new (MiddlewareSlot, object[])[]{
      (parsers.Json,[new {strict=true}]),(parsers.Cookies,[new[]{"a","b"},new{}]),(parsers.Cors,[new{credentials=true}])})
    {
      List<object?> trace = [slot.Has(), Assert.Throws<InvalidOperationException>(() => slot.Get()).Message, slot.GetFactory(), Assert.Throws<InvalidOperationException>(() => slot.Create(args)).Message];
      Task Next(HttpContext ctx) { Assert.Same(context, ctx); trace.Add("next"); return Task.CompletedTask; }
      context.Request.Path = "/example";
      foreach (var id in new[] { 1, 2 })
      {
        HttpMiddleware handler = (ctx, next) => { trace.Add(new object[] { id, ctx.Request.Path.ToString() }); return next(ctx); };
        slot.Set(handler);
        trace.Add(slot.Has());
        trace.Add(handler == slot.Get());
        await slot.Invoke(context, Next);
      }
      ParserFactory factory = options => { trace.Add(options); return slot.Get(); };
      slot.SetFactory(factory);
      trace.Add(factory == slot.GetFactory());
      context.Request.Path = "/factory";
      await slot.Create(args)(context, Next);
      Compare(expected["result"]![i++], trace);
    }
    List<object?> uploads = [HttpParsers.DefaultMaxFileBytes, HttpParsers.DefaultMaxFields, HttpParsers.DefaultMaxFieldBytes, parsers.GetUploadParserFactory()];
    var parser = parsers.CreateUploadParser(new { field = "docs" });
    Task Continue(HttpContext ctx) { uploads.Add("next"); return Task.CompletedTask; }
    uploads.Add((await Assert.ThrowsAsync<InvalidOperationException>(() => parser(context, Continue))).Message);
    ParserFactory upload = options => { uploads.Add(Assert.Single(options)); return (ctx, next) => next(ctx); };
    parsers.SetUploadParserFactory(upload);
    uploads.Add(upload == parsers.GetUploadParserFactory());
    await parser(context, Continue);
    await parser(context, Continue);
    uploads.Add(HttpParsers.GetParsedUploads<object>(context));
    HttpParsers.SetParsedUploads(context, "docs", new[] { new { id = "one" } });
    HttpParsers.SetParsedUploads(context, "photos", new[] { new { id = "two" } });
    HttpParsers.SetParsedUploads(context, "docs", new[] { new { id = "three" } });
    uploads.Add(HttpParsers.GetParsedUploads<object>(context));
    uploads.Add(HttpParsers.GetParsedUploads<object>(context, "docs"));
    uploads.Add(HttpParsers.GetParsedUploads<object>(context, "missing"));
    Compare(expected["uploads"], uploads);
    Compare(expected["capacitor"], CorsDefaults.CapacitorOrigins);
    var origins = expected["origins"]!.Deserialize<string[]>()!;
    Assert.Equal(6, expected["policies"]!.AsArray().Count);
    foreach (var test in expected["policies"]!.AsArray())
    {
      var values = test![0]!.Deserialize<Dictionary<string, string?>>()!;
      var policy = new CorsDefaults(new ConfigurationBuilder().AddInMemoryCollection(values).Build());
      Compare(test, new object[] { values, policy.Credentials, policy.ExposedHeaders, policy.Origins, origins.Select(policy.Allows).ToArray() });
    }
  }
}
