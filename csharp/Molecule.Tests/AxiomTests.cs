using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class AxiomTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(1700000000123); }
  sealed class Handler(JsonArray expected, bool partial) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var headers = new JsonObject { ["authorization"] = req.Headers.Authorization!.ToString(), ["content-type"] = req.Content!.Headers.ContentType!.ToString() };
      if (req.Headers.TryGetValues("x-axiom-org-id", out var values)) headers["x-axiom-org-id"] = values.Single();
      var events = (await req.Content.ReadAsStringAsync(cancel)).Split('\n').Select(x => JsonNode.Parse(x)).ToArray();
      var status = Calls.Count < expected.Count ? expected[Calls.Count]!["status"]!.GetValue<int>() : 599;
      Calls.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, headers, method = req.Method.Method, events, status }));
      if (status == 0) throw new HttpRequestException("offline");
      var response = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(status == 204 ? "" : partial ? "{\"failed\":1}" : "{\"failed\":0}") };
      response.Headers.Add("Retry-After", "0");
      return response;
    }
  }
  sealed class Bad { public int bad => throw new InvalidOperationException(); }
  [Fact]
  public async Task PublishedBatchesAndDelivery()
  {
    var expected = JsonNode.Parse(await Published.Run("axiom.mjs"))!;
    var time = new Clock();
    var cycle = new Dictionary<string, object?> { { "n", 1 } };
    cycle["self"] = cycle;
    object?[] values = [null, cycle, new[] { cycle, cycle }, new { amount = System.Numerics.BigInteger.Parse("999999999999999999999") }, new Bad()];
    Assert.Equal(expected["safe"]!.Deserialize<string?[]>(), values.Select(AxiomIngester.SafeStringify).ToArray());
    JsonArray badWarnings = [];
    using var badClient = new HttpClient(new Handler([], false));
    await using var broken = new AxiomIngester(badClient, new("demo", "broken"), time, (message, detail) => badWarnings.Add(JsonSerializer.SerializeToNode(new { message, detail })));
    for (int i = 0; i < 2; i++) broken.Ingest(new Dictionary<string, object?> { { "bad", new Bad() } });
    Assert.True(JsonNode.DeepEquals(expected["warnings"], badWarnings));
    Assert.True(JsonNode.DeepEquals(expected["stats"], broken.Stats()));
    foreach (var item in expected["delays"]!.AsArray())
    {
      var d = item!.AsArray();
      Assert.Equal(d[1]?.GetValue<double>(), AxiomIngester.RetryAfterMs(d[0]?.ToString(), time.GetUtcNow()));
    }
    var rows = expected["rows"]!.AsArray();
    Assert.Equal(48, rows.Count);
    for (int i = 0; i < rows.Count; i++)
    {
      var row = rows[i]!;
      var handler = new Handler(row["calls"]!.AsArray(), i % 16 == 2);
      using var http = new HttpClient(handler);
      var config = row["config"]!.Deserialize<AxiomOptions>(JsonSerializerOptions.Web)!;
      JsonArray warnings = [], inner = [];
      await using var queue = new AxiomIngester(http, config, time, (message, detail) => warnings.Add(JsonSerializer.SerializeToNode(new { message, detail })), doc => doc["skip"]?.GetValue<bool>() == true ? null : doc);
      Assert.Equal(row["enabled"]!.GetValue<bool>(), queue.Enabled);
      string kind = row["kind"]!.ToString();
      if (kind == "ingest")
      {
        queue.Ingest(new() { ["a"] = "a", ["skip"] = true });
        queue.Ingest(new() { ["message"] = "é", ["x"] = 1 });
        queue.Ingest(new() { ["message"] = "hello", ["env"] = "other" });
        queue.Ingest(new() { ["message"] = string.Concat(Enumerable.Repeat("long", 310)) });
        for (int n = 0; n < 6; n++) queue.Ingest(new() { ["n"] = n, ["line"] = new string('z', 244) });
      }
      else if (kind == "analytics")
      {
        IAnalytics analytics = new AxiomAnalytics(queue);
        await analytics.Identify(new("id", "a@example.invalid", Traits: new Dictionary<string, object> { { "tier", 1 }, { "name", "overwritten" } }));
        await analytics.Track(new("demo", new Dictionary<string, object> { { "x", true } }, DateTimeOffset.FromUnixTimeMilliseconds(1000), AnonymousId: "anon"));
        await analytics.Page(new(Path: "/home", Url: "https://example.invalid/", Properties: new Dictionary<string, object> { { "key", 4 } }));
        await analytics.Group("gid", new Dictionary<string, object> { { "plan", "paid" } });
      }
      else
      {
        var logger = new AxiomLogger(queue, new ConsoleLogger((level, args) => inner.Add(JsonSerializer.SerializeToNode(new { name = level.ToString().ToLowerInvariant(), args }))), Enum.Parse<Severity>(row["level"]!.ToString(), true), row["fieldsMode"]!.ToString() == "json");
        logger.Write(Severity.Trace, "trace", 1);
        logger.Write(Severity.Debug, "debug", false, new { k = "test" });
        logger.Write(Severity.Info, "info", new { a = 1 }, new object[] { "x", 1 });
        logger.Write(Severity.Warn, "warn", false, 2, new { k = 1 }, new { k = 2 }, null);
        logger.Write(Severity.Error, new { nested = new { a = true } }, "failed");
      }
      if (row["flush"]!.GetValue<bool>()) await queue.Flush();
      if (row["after"] is { } after) Assert.True(JsonNode.DeepEquals(after, queue.Stats()), $"{i} expected {after} got {queue.Stats()}");
      await queue.Shutdown(row["deadline"]!.GetValue<int>());
      if (kind == "ingest") { queue.Ingest(new() { ["x"] = 1 }); queue.Ingest(new() { ["x"] = 2 }); }
      if (row["final"] is { } final) Assert.True(JsonNode.DeepEquals(final, queue.Stats()), $"{i} expected {final} got {queue.Stats()}");
      Assert.True(JsonNode.DeepEquals(row["inner"], inner), $"{i} expected {row["inner"]} got {inner}");
      Assert.True(JsonNode.DeepEquals(row["warnings"], warnings), $"{i} expected {row["warnings"]} got {warnings}");
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"{i} expected {row["calls"]} got {handler.Calls}");
    }
  }
}
