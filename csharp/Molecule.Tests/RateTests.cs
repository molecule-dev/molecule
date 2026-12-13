using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
using StackExchange.Redis;
namespace Molecule.Tests;

public sealed class RateTests
{
  private sealed class Clock : TimeProvider
  {
    public long Offset;
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(1700000000123 + Offset);
  }
  private sealed class Response : HttpResponseFeature
  {
    public Func<Task>? Finish;
    public override void OnCompleted(Func<object, Task> callback, object state) => Finish = () => callback(state);
  }
  [Fact]
  public async Task WorkspaceRouteWindows()
  {
    var expected = JsonNode.Parse(await Published.Run("route-windows.mjs"))!;
    var clock = new Clock();
    var provider = new MemoryRateLimit(clock);
    provider.Configure(new(60000, 7));
    var bonds = new Bonds([]);
    bonds.Bond("rate-limit", provider);
    Assert.Equal(40, expected["routes"]!.AsArray().Count);
    foreach (var item in expected["routes"]!.AsArray())
    {
      var row = item!;
      clock.Offset = row["now"]!.GetValue<long>() - 1700000000123;
      var ctx = new DefaultHttpContext();
      ctx.Connection.RemoteIpAddress = System.Net.IPAddress.Loopback;
      var result = await ResourcePipeline.RateLimit(ctx, bonds, row["scope"]!.ToString(), row["actor"]?.ToString(), row["limits"]?.Deserialize<RouteLimits>(JsonSerializerOptions.Web));
      Assert.Equal(row["code"]!.GetValue<int>(), result?.StatusCode ?? 200);
      Assert.True(JsonNode.DeepEquals(row["body"], result?.Body));
      Assert.True(JsonNode.DeepEquals(row["headers"], JsonSerializer.SerializeToNode(ctx.Response.Headers.ToDictionary(h => h.Key, h => h.Value.ToString()))));
    }
    foreach (var item in expected["extra"]!.AsArray()) Assert.Equal(item![1]!.GetValue<bool>(), Molecule.Utilities.Validation.IsUuid(item[0]!.ToString()));
    clock.Offset += 500;
    for (int i = 0; i < 10000; i++) await provider.Consume("fill" + i, 1, new(i == 3 ? 200 : 50000, 2));
    foreach (var key in new[] { "overflow", "replacement" })
    {
      var r = await provider.Consume(key);
      var json = JsonSerializer.SerializeToNode(new { r.Allowed, r.Remaining, r.Total, resetAt = r.ResetAt.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"), r.RetryAfter }, JsonSerializerOptions.Web)!;
      if (r.RetryAfter == null) json.AsObject().Remove("retryAfter");
      Assert.True(JsonNode.DeepEquals(expected["checks"]![key == "overflow" ? 0 : 1], json), json.ToString());
      clock.Offset += 300;
    }
  }
  [Fact]
  public async Task PublishedMemoryRateLimit() => await Run(false);
  [Fact]
  public async Task PublishedRedisRateLimit() => await Run(true);
  private static async Task Run(bool redis)
  {
    var prefix = "limit-" + Guid.NewGuid().ToString("N") + ":";
    var expected = JsonNode.Parse(await Published.Run("limits.mjs", JsonSerializer.Serialize(new { redis, prefix })))!;
    if (!redis)
    {
      var current = JsonNode.Parse(await Published.Run("limits.mjs", JsonSerializer.Serialize(new { redis, prefix, workspace = true })))!;
      Assert.True(JsonNode.DeepEquals(expected, current));
    }
    var clock = new Clock();
    using var services = new ServiceCollection().AddMolecule().AddOptions().BuildServiceProvider();
    var limit = services.GetRequiredService<RateLimits>();
    var events = new List<object?> { Assert.Throws<InvalidOperationException>(() => limit.GetProvider()).Message };
    using var connection = redis ? await ConnectionMultiplexer.ConnectAsync(Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379") : null;
    limit.SetProvider(connection == null ? new MemoryRateLimit(clock) : new RedisRateLimit(connection, clock, prefix));
    limit.Configure(new(60000, 4, "contract"));
    var ops = expected["ops"]!.AsArray();
    for (var i = 0; i < ops.Count; i++)
    {
      clock.Offset = 750 * i;
      var op = ops[i]!.AsArray();
      long cost = op.Count > 1 ? op[1]!.GetValue<long>() : 1;
      LimitOptions? options = op.Count > 2 ? new(op[2]!["windowMs"]?.GetValue<long>() ?? 60000, op[2]!["max"]?.GetValue<long>() ?? 4) : null;
      object? value = null;
      try
      {
        switch (op[0]!.ToString())
        {
          case "consume": value = await limit.Consume("user", cost, options); break;
          case "check": value = await limit.Check("user"); break;
          case "getRemaining": value = await limit.GetRemaining("user"); break;
          case "reset": await limit.Reset("user"); break;
          case "refund": await limit.Refund("user", cost); break;
          default: throw new InvalidOperationException();
        }
      }
      catch (ArgumentException error) { value = error.Message; }
      if (value is LimitResult r)
      {
        var json = JsonSerializer.SerializeToNode(new { r.Allowed, r.Remaining, r.Total, resetAt = r.ResetAt.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"), r.RetryAfter }, JsonSerializerOptions.Web)!;
        if (r.RetryAfter == null) json.AsObject().Remove("retryAfter");
        value = json;
      }
      events.Add(value);
    }
    var actual = JsonSerializer.SerializeToNode(events);
    Assert.True(JsonNode.DeepEquals(expected["events"], actual), $"expected {expected["events"]}, got {actual}");
    Assert.Equal(13, expected["auth"]!.AsArray().Count);
    Assert.Equal(12, expected["middleware"]!.AsArray().Count);
    foreach (var key in new[] { "auth", "middleware" })
    {
      foreach (var item in expected[key]!.AsArray())
      {
        var row = item!;
        var response = new Response();
        var context = new DefaultHttpContext { RequestServices = services };
        context.Features.Set<IHttpResponseFeature>(response);
        context.Response.Body = new MemoryStream();
        if (key == "auth")
        {
          if (await Users.LimitAuth(context, limit, null, row["email"]!.ToString()) is { } result) await result.ExecuteAsync(context);
        }
        else
        {
          var options = new LimitOptions(60000, 2, row["keyPrefix"]!.ToString(), row["skipFailedRequests"]!.GetValue<bool>(), row["skipSuccessfulRequests"]!.GetValue<bool>());
          await limit.Middleware(options)(context, http => { http.Response.StatusCode = row["statusCode"]!.GetValue<int>(); return Task.CompletedTask; });
          if (response.Finish != null) await response.Finish();
        }
        Assert.Equal(row["code"]!.GetValue<int>(), context.Response.StatusCode);
        foreach (var (name, value) in row["headers"]!.AsObject()) Assert.Equal(value!.ToString(), context.Response.Headers[name].ToString());
        Assert.Equal(row["code"]!.GetValue<int>() == 429, context.Response.Headers.ContainsKey("Retry-After"));
        if (row["body"] != null)
        {
          context.Response.Body.Position = 0;
          Assert.True(JsonNode.DeepEquals(row["body"], await JsonNode.ParseAsync(context.Response.Body)));
        }
      }
    }
    if (redis) Assert.Equal(2, await limit.GetRemaining("exchange"));
    var burst = await Task.WhenAll(Enumerable.Range(0, 40).Select(_ => limit.Consume("burst")));
    Assert.Equal(4, burst.Count(r => r.Allowed));
    clock.Offset += 60000;
    Assert.Equal(4, await limit.GetRemaining("burst"));
    if (!redis)
    {
      Assert.Equal(0, await limit.GetRemaining("auth:auth:acct:case@example.org"));
      clock.Offset += 840000;
      Assert.Equal(4, await limit.GetRemaining("auth:auth:acct:case@example.org"));
      for (int i = 0; i < 10000; i++) Assert.True((await limit.Consume(i.ToString())).Allowed);
      Assert.False((await limit.Consume("overflow")).Allowed);
    }
  }
  [Fact]
  public async Task PublishedPublicAccountLimit()
  {
    var expected = JsonNode.Parse(await Published.Run("limits.mjs", "{}"))!["auth"]!.AsArray();
    var file = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".db");
    var clock = new Clock { Offset = 12000 };
    try
    {
      await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development")
        .UseSetting("injected:0", "@molecule/api-rate-limit-memory").UseSetting("ConnectionStrings:Database", $"Data Source={file};Pooling=False")
        .ConfigureServices(services => services.AddSingleton<TimeProvider>(clock)));
      using var client = application.CreateClient();
      var bonds = application.Services.GetRequiredService<Bonds>();
      Assert.IsType<MemoryRateLimit>(bonds.Require<IRateLimit>("rate-limit"));
      bonds.Bond("email", new EmailCapture(application.Services.GetRequiredService<Activity>(), bonds));
      foreach (var item in expected)
      {
        var response = await client.PostAsJsonAsync("/api/users/forgot-password", new { email = item!["email"]!.ToString() });
        Assert.Equal(item["code"]!.GetValue<int>(), (int)response.StatusCode);
        foreach (var (name, value) in item["headers"]!.AsObject()) Assert.Equal(value!.ToString(), Assert.Single(response.Headers.GetValues(name)));
        if (item["body"] != null) Assert.True(JsonNode.DeepEquals(item["body"], await response.Content.ReadFromJsonAsync<JsonNode>()));
      }
      clock.Offset += 900000;
      var fresh = await client.PostAsJsonAsync("/api/users/forgot-password", new { email = "case@example.org" });
      Assert.Equal(200, (int)fresh.StatusCode);
      Assert.Equal("9", Assert.Single(fresh.Headers.GetValues("RateLimit-Remaining")));
    }
    finally { File.Delete(file); }
  }

  private sealed class CaptureAnalytics : IAnalytics
  {
    public readonly List<(string Name, string Bond, string Operation)> Events = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      lock (Events) Events.Add((name, properties["bond"].ToString()!, properties["operation"].ToString()!));
      return Task.CompletedTask;
    }
  }

  [Fact]
  public async Task PublishedRedisOutageAndConfigContracts()
  {
    var prefix = "limit-" + Guid.NewGuid().ToString("N") + ":";
    var expected = JsonNode.Parse(await Published.Run("limits.mjs", JsonSerializer.Serialize(new { mode = "outage", prefix })))!;

    // Verify Lua reply invariant check directly against malformed/out-of-range replies.
    static RedisResult Num(long v) => RedisResult.Create((RedisValue)v);
    Assert.Equal((true, 2L), RedisRateLimit.ValidateConsumeReply([Num(1), Num(2)], 2, 4));
    Assert.Equal((false, 4L), RedisRateLimit.ValidateConsumeReply([Num(0), Num(4)], 2, 4));
    foreach (var bad in new RedisResult[]?[]
    {
      null,
      [Num(1)],
      [Num(2), Num(1)],
      [Num(0), Num(-1)],
      [Num(1), Num(1)], // count < cost (cost=2)
      [Num(1), Num(5)], // count > max (max=4)
    })
    {
      var ex = Assert.Throws<InvalidDataException>(() => RedisRateLimit.ValidateConsumeReply(bad, 2, 4));
      Assert.Equal("Invalid Redis consume result", ex.Message);
    }

    // Verify Configure partial-merge preserves keyPrefix when omitted on live Redis!
    var liveAddress = Environment.GetEnvironmentVariable("MOLECULE_TEST_REDIS") ?? "127.0.0.1:6379";
    using var liveMux = await ConnectionMultiplexer.ConnectAsync(liveAddress);
    var liveClock = new Clock();
    var liveLimit = new RedisRateLimit(liveMux, liveClock, prefix);
    liveLimit.Configure(new(60000, 4, "preserved"));
    Assert.True((await liveLimit.Consume("user", 1)).Allowed);
    liveLimit.Configure(new(30000, 4)); // KeyPrefix omitted -> must stay "preserved"!
    Assert.Equal(3, await liveLimit.GetRemaining("user"));
    await liveLimit.Reset("user");
    Assert.Equal(4, await liveLimit.GetRemaining("user"));

    // Outage paths: closed vs open failMode, Refund swallow, Reset throw, invalid Configure, and telemetry.
    using var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
    listener.Start();
    var closedPort = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
    listener.Stop();
    var downCfg = new ConfigurationOptions { AbortOnConnectFail = false, ConnectTimeout = 200, AsyncTimeout = 200, SyncTimeout = 200 };
    downCfg.EndPoints.Add("127.0.0.1", closedPort);
    using var downMux = await ConnectionMultiplexer.ConnectAsync(downCfg);

    var bonds = new Bonds([]);
    var capture = new CaptureAnalytics();
    bonds.Bond("analytics", capture);
    var analytics = new AnalyticsApi(bonds, new Clock());

    var clock = new Clock();
    var closed = new RedisRateLimit(downMux, clock, prefix, failOpen: false, analytics: analytics);
    var open = new RedisRateLimit(downMux, clock, prefix, failOpen: true, analytics: analytics);
    closed.Configure(new(60000, 4, "p"));
    open.Configure(new(60000, 4, "p"));

    var invalidConfig = new List<string>();
    foreach (var bad in new[] { new LimitOptions(0, 4), new LimitOptions(60000, -1) })
      invalidConfig.Add(Assert.Throws<ArgumentException>(() => closed.Configure(bad)).Message);
    closed.Configure(new(30000, 4));

    JsonNode Fmt(LimitResult r)
    {
      var json = JsonSerializer.SerializeToNode(new { r.Allowed, r.Remaining, r.Total, resetAt = r.ResetAt.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'"), r.RetryAfter }, JsonSerializerOptions.Web)!;
      if (r.RetryAfter == null) json.AsObject().Remove("retryAfter");
      return json;
    }

    var actual = new JsonObject
    {
      ["closedCheck"] = Fmt(await closed.Check("u")),
      ["closedConsume"] = Fmt(await closed.Consume("u", 1)),
      ["closedRemaining"] = await closed.GetRemaining("u"),
      ["openCheck"] = Fmt(await open.Check("u")),
      ["openConsumeOk"] = Fmt(await open.Consume("u", 2)),
      ["openConsumeOverMax"] = Fmt(await open.Consume("u", 5)),
      ["openRemaining"] = await open.GetRemaining("u"),
      ["refundSwallowed"] = true,
      ["resetThrew"] = false,
      ["invalidConfig"] = JsonSerializer.SerializeToNode(invalidConfig)
    };
    await open.Refund("u", 1);
    try { await open.Reset("u"); }
    catch (Exception) { actual["resetThrew"] = true; }

    var ops = capture.Events.Select(e => $"{e.Name}:{e.Bond}:{e.Operation}").Where(s => !s.EndsWith(":connect", StringComparison.Ordinal)).Distinct().OrderBy(s => s, StringComparer.Ordinal).ToArray();
    actual["operations"] = JsonSerializer.SerializeToNode(ops);
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");

    // Verify fail-closed middleware responds 429 during outage!
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var api = services.GetRequiredService<RateLimits>();
    api.SetProvider(closed);
    var ctx = new DefaultHttpContext { RequestServices = services };
    ctx.Response.Body = new MemoryStream();
    await api.Middleware(new(30000, 4))(ctx, _ => Task.CompletedTask);
    Assert.Equal(429, ctx.Response.StatusCode);
  }
}
