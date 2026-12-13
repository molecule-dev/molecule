using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class TestingSupportTests
{
  [Fact]
  public async Task TestingUtilitiesMatchesPublishedContract()
  {
    var expected = await Published.RunJson("testing-support.mjs", "{\"mode\":\"testing\"}");

    // MockDatabase
    var db = new MockDatabase();
    var defRes = await db.Query("SELECT 0");
    Assert.Empty(defRes.Rows);
    Assert.Equal(expected["db"]!["defRes"]!["rowCount"]!.GetValue<long>(), defRes.RowCount);

    db.SetQueryResult(new SqlResult([new JsonObject { ["kind"] = "persistent" }], 1));
    db.SetQueryResultOnce(new SqlResult([new JsonObject { ["kind"] = "once1" }], 1));
    db.SetQueryResultOnce(new SqlResult([new JsonObject { ["kind"] = "once2" }], 1));
    var conn = await db.Connect();
    var tx = await db.Transaction();
    var q1 = await db.Query("SELECT 1", 1);
    var q2 = await conn.Query("SELECT 2", 2);
    var q3 = await tx.Query("SELECT 3");
    var q4 = await db.Query("SELECT 4");
    Assert.Equal(expected["db"]!["q1"]!["rows"]![0]!["kind"]!.GetValue<string>(), q1.Rows[0]!["kind"]!.GetValue<string>());
    Assert.Equal(expected["db"]!["q2"]!["rows"]![0]!["kind"]!.GetValue<string>(), q2.Rows[0]!["kind"]!.GetValue<string>());
    Assert.Equal(expected["db"]!["q3"]!["rows"]![0]!["kind"]!.GetValue<string>(), q3.Rows[0]!["kind"]!.GetValue<string>());
    Assert.Equal(expected["db"]!["q4"]!["rows"]![0]!["kind"]!.GetValue<string>(), q4.Rows[0]!["kind"]!.GetValue<string>());
    Assert.Equal(expected["db"]!["recordedCount"]!.GetValue<int>(), db.Queries.Count);
    Assert.Equal(expected["db"]!["stats"]!["total"]!.GetValue<int>(), db.Stats().Total);
    db.Reset();
    var afterReset = await db.Query("SELECT 5");
    Assert.Equal(expected["db"]!["afterReset"]!["rowCount"]!.GetValue<long>(), afterReset.RowCount);

    // MockCache
    var cache = new MockCache();
    await cache.SetAsync("a", new JsonObject { ["v"] = 1 }, new CacheOptions(Tags: ["t1"]));
    await cache.SetAsync("b", new JsonObject { ["v"] = 2 }, new CacheOptions(Tags: ["t1", "t2"]));
    Assert.Equal(expected["cache"]!["hasA"]!.GetValue<bool>(), await cache.HasAsync("a"));
    var many = await cache.GetManyAsync<JsonObject>(["a", "b", "missing"]);
    Assert.Equal(2, many.Count);
    await cache.InvalidateTagAsync("t1");
    Assert.Equal(expected["cache"]!["hasAfterInv"]![0]!.GetValue<bool>(), await cache.HasAsync("a"));
    Assert.Equal(expected["cache"]!["hasAfterInv"]![1]!.GetValue<bool>(), await cache.HasAsync("b"));
    var factoryCalls = 0;
    var gos1 = await cache.GetOrSetAsync("c", () => { factoryCalls++; return Task.FromResult("computed"); });
    var gos2 = await cache.GetOrSetAsync("c", () => { factoryCalls++; return Task.FromResult("again"); });
    Assert.Equal(expected["cache"]!["gos1"]!.GetValue<string>(), gos1);
    Assert.Equal(expected["cache"]!["gos2"]!.GetValue<string>(), gos2);
    Assert.Equal(expected["cache"]!["factoryCalls"]!.GetValue<int>(), factoryCalls);
    Assert.Equal(expected["cache"]!["delCount"]!.GetValue<int>(), await cache.DeleteManyAsync(["c", "missing"]));

    // MockEmail
    var email = new MockEmail();
    var send1 = await email.SendMail(new EmailMessage("a@b.com", ["x@y.com", "z@y.com"], "Hi", "Body"));
    Assert.True(JsonNode.DeepEquals(expected["email"]!["accepted"], JsonSerializer.SerializeToNode(send1.Accepted)));
    Assert.Equal(expected["email"]!["response"]!.GetValue<string>(), send1.Response);
    email.FailNext(new InvalidOperationException("SMTP down"));
    var failEx = await Assert.ThrowsAsync<InvalidOperationException>(() => email.SendMail(new EmailMessage("a@b.com", ["x@y.com"], "Fail")));
    Assert.Equal(expected["email"]!["failMsg"]!.GetValue<string>(), failEx.Message);
    var send2 = await email.SendMail(new EmailMessage("a@b.com", ["after@y.com"], "Recovered"));
    Assert.Equal(expected["email"]!["sentCount"]!.GetValue<int>(), email.SentMessages.Count);
    Assert.True(JsonNode.DeepEquals(expected["email"]!["secondAccepted"], JsonSerializer.SerializeToNode(send2.Accepted)));

    // MockLogger
    var logger = new MockLogger();
    logger.Write(Severity.Info, "hello", new { a = 1 });
    logger.Write(Severity.Warn, "careful");
    logger.Write(Severity.Error, "bad");
    Assert.Equal(expected["loggerSummary"]!["total"]!.GetValue<int>(), logger.Logs.Count);
    Assert.Equal(expected["loggerSummary"]!["warnCount"]!.GetValue<int>(), logger.GetLogsByLevel(Severity.Warn).Length);
    Assert.Equal(expected["loggerSummary"]!["level"]!.GetValue<string>(), logger.GetLevel());

    // MockQueue
    var queueProv = new MockQueueProvider();
    var q = (MockQueueInstance)queueProv.Queue("jobs");
    var id1 = await q.SendAsync(new JsonObject { ["id"] = "m1", ["body"] = new JsonObject { ["n"] = 1 } });
    var idsBatch = await q.SendBatchAsync([
      new JsonObject { ["id"] = "m2", ["body"] = new JsonObject { ["n"] = 2 } },
      new JsonObject { ["id"] = "m3", ["body"] = new JsonObject { ["n"] = 3 } },
    ]);
    Assert.Equal(expected["queue"]!["id1"]!.GetValue<string>(), id1);
    Assert.True(JsonNode.DeepEquals(expected["queue"]!["idsBatch"], JsonSerializer.SerializeToNode(idsBatch)));
    Assert.Equal(expected["queue"]!["sizeBefore"]!.GetValue<int>(), await q.SizeAsync());
    var recv = await q.ReceiveAsync(new JsonObject { ["maxMessages"] = 2 });
    await q.AckAsync(recv[0]!.AsObject());
    Assert.Equal(expected["queue"]!["sizeAfterAck"]!.GetValue<int>(), await q.SizeAsync());
    Assert.True(JsonNode.DeepEquals(expected["queue"]!["queuesList"], JsonSerializer.SerializeToNode(await queueProv.ListQueuesAsync())));
    await q.PurgeAsync();
    Assert.Equal(expected["queue"]!["sizeAfterPurge"]!.GetValue<int>(), await q.SizeAsync());

    // Helpers & fixtures
    var spy = TestHelpers.CreateSpy<int>(args =>
    {
      if (args[0] is string s && s == "boom") throw new InvalidOperationException("spy-boom");
      return (int)args[0]! * 2;
    });
    Assert.Equal(expected["helpers"]!["spyOk"]!.GetValue<int>(), spy.Invoke(21));
    Assert.Throws<InvalidOperationException>(() => spy.Invoke("boom"));
    Assert.Equal(expected["helpers"]!["spyCount"]!.GetValue<int>(), spy.CallCount);

    var def = TestHelpers.CreateDeferred<int>();
    def.Resolve(42);
    Assert.Equal(expected["helpers"]!["defVal"]!.GetValue<int>(), await def.Task);

    var waitEx = await Assert.ThrowsAsync<TimeoutException>(() => TestHelpers.WaitForAsync(() => Task.FromResult(false), timeoutMs: 20, intervalMs: 5));
    Assert.Equal(expected["helpers"]!["waitForErr"]!.GetValue<string>(), waitEx.Message);

    var noThrowEx = await Assert.ThrowsAsync<InvalidOperationException>(() => TestHelpers.ExpectThrowsAsync<Exception>(() => Task.CompletedTask));
    Assert.Equal(expected["helpers"]!["noThrowErr"]!.GetValue<string>(), noThrowEx.Message);

    var user = TestFixtures.CreateUserFixture("u1", "alice", "alice@example.com", "Alice", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    Assert.True(JsonNode.DeepEquals(expected["helpers"]!["user"], JsonSerializer.SerializeToNode(user, JsonSerializerOptions.Web)));
    Assert.True(JsonNode.DeepEquals(expected["helpers"]!["manyItems"], JsonSerializer.SerializeToNode(TestFixtures.CreateMany(i => i + 1, 4))));
  }

  [Fact]
  public async Task MockServerMatchesPublishedContract()
  {
    var expected = await Published.RunJson("testing-support.mjs", "{\"mode\":\"mock-server\"}");

    Assert.Equal(MockFixtureRouter.MaxMockDelayMs, expected["maxDelay"]!.GetValue<int>());
    var seed = MockSeed.SeedFromPath("demo-app", "/items");
    Assert.Equal(expected["helpers"]!["seed"]!.GetValue<uint>(), seed);
    var rng = MockSeed.CreateSeededRandom(unchecked((int)seed));
    for (var i = 0; i < 3; i++)
      Assert.Equal(expected["helpers"]!["seq"]![i]!.GetValue<double>(), rng(), 12);

    var rng2 = MockSeed.CreateSeededRandom(12345);
    Assert.Equal(expected["helpers"]!["randInt"]!.GetValue<int>(), MockSeed.RandomInt(rng2, 10, 50));
    Assert.Equal(expected["helpers"]!["randDollars"]!.GetValue<double>(), MockSeed.RandomDollars(rng2, 5, 25), 6);
    Assert.Equal(expected["helpers"]!["recent"]!.GetValue<string>(), MockSeed.RecentDate(rng2, 30));
    Assert.Equal(expected["helpers"]!["future"]!.GetValue<string>(), MockSeed.FutureDate(rng2, 60));
    Assert.Equal(expected["helpers"]!["uuid"]!.GetValue<string>(), MockSeed.SeededUuid(rng2));

    Assert.Equal(expected["states"]!["postSuccess"]!.GetValue<int>(), MockStates.GetStatusCode(MockStates.Success, "POST"));
    Assert.Equal(expected["states"]!["deleteSuccess"]!.GetValue<int>(), MockStates.GetStatusCode(MockStates.Success, "DELETE"));
    Assert.Equal(expected["states"]!["getSuccess"]!.GetValue<int>(), MockStates.GetStatusCode(MockStates.Success, "GET"));
    Assert.Equal(expected["states"]!["errStatus"]!.GetValue<int>(), MockStates.GetStatusCode(MockStates.Error, "GET"));
    Assert.Equal(expected["states"]!["unauthStatus"]!.GetValue<int>(), MockStates.GetStatusCode(MockStates.Unauthorized, "GET"));
    Assert.Equal(expected["states"]!["parsedUnknown"]!["state"]!.GetValue<string>(), MockStates.ParseState("nonsense").State);
    Assert.Equal(expected["states"]!["parsedEmpty"]!["state"]!.GetValue<string>(), MockStates.ParseState(" EMPTY ").State);

    var dir = Path.Combine(Path.GetTempPath(), "mol-ms-cs-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(dir);
    try
    {
      await File.WriteAllTextAsync(Path.Combine(dir, "items.json"), "[{\"id\":\"1\",\"name\":\"Alpha\"},{\"id\":\"2\",\"name\":\"Beta\"}]");
      await File.WriteAllTextAsync(Path.Combine(dir, "reports.json"), "{\"summary\":{\"total\":2}}");

      var set = MockFixtureRouter.GenerateFixtures(dir, "demo-app")!;
      var serialized = MockFixtureRouter.SerializeFixtureSet(set);
      var keys = serialized["endpoints"]!.AsArray().Select(e => e![0]!.GetValue<string>()).Order(StringComparer.Ordinal).ToArray();
      Assert.True(JsonNode.DeepEquals(expected["serializedKeys"], JsonSerializer.SerializeToNode(keys)));

      var routes = MockFixtureRouter.CompileFixtureRoutes(set.Endpoints);
      var matched = MockFixtureRouter.MatchFixtureRoute(routes, "GET", "/api/items/42");
      Assert.NotNull(matched);
      Assert.True(JsonNode.DeepEquals(expected["matchedParams"], JsonSerializer.SerializeToNode(matched.Params)));

      await using var server = await MockApiServer.CreateAsync("demo-app", fixturesPath: dir);
      using var http = new HttpClient();

      async Task<JsonObject> FetchAsync(string path, HttpMethod? method = null, Dictionary<string, string>? headers = null)
      {
        using var req = new HttpRequestMessage(method ?? HttpMethod.Get, server.Url + path);
        if (headers is not null)
          foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
        using var res = await http.SendAsync(req);
        var text = await res.Content.ReadAsStringAsync();
        return new JsonObject
        {
          ["status"] = (int)res.StatusCode,
          ["cors"] = res.Headers.TryGetValues("Access-Control-Allow-Origin", out var c) ? c.FirstOrDefault() : null,
          ["unmatched"] = res.Headers.TryGetValues("X-Mock-Unmatched", out var u) ? u.FirstOrDefault() : null,
          ["invalidState"] = res.Headers.TryGetValues("X-Mock-Invalid-State", out var iv) ? iv.FirstOrDefault() : null,
          ["body"] = string.IsNullOrEmpty(text) ? null : JsonNode.Parse(text),
        };
      }

      var httpExp = expected["http"]!;
      Assert.True(JsonNode.DeepEquals(httpExp["health"], await FetchAsync("/health")));
      Assert.True(JsonNode.DeepEquals(httpExp["list"], await FetchAsync("/api/items")));
      Assert.True(JsonNode.DeepEquals(httpExp["empty"], await FetchAsync("/api/items?_state=empty")));
      Assert.True(JsonNode.DeepEquals(httpExp["errHeader"], await FetchAsync("/api/items", headers: new() { ["X-Mock-State"] = "error", ["X-Mock-Status"] = "503" })));
      Assert.True(JsonNode.DeepEquals(httpExp["typoState"], await FetchAsync("/api/items?_state=bogus")));
      Assert.True(JsonNode.DeepEquals(httpExp["report"], await FetchAsync("/api/reports/summary")));
      Assert.True(JsonNode.DeepEquals(httpExp["unmatched"], await FetchAsync("/api/does-not-exist")));
      Assert.True(JsonNode.DeepEquals(httpExp["del"], await FetchAsync("/api/items/1", HttpMethod.Delete)));

      server.SetState("GET /items", new MockResponseState("unauthorized"));
      Assert.True(JsonNode.DeepEquals(httpExp["overrideUnauth"], await FetchAsync("/api/items")));
      server.ClearState("GET /items");
      server.SetDefaultState("empty");
      Assert.True(JsonNode.DeepEquals(httpExp["defaultEmpty"], await FetchAsync("/api/items")));
    }
    finally
    {
      if (Directory.Exists(dir)) Directory.Delete(dir, true);
    }
  }
}
