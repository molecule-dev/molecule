using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class TelemetryTests
{
  private sealed class Clock : TimeProvider
  {
    public long Time { get; set; }
    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Time);
  }
  private sealed class Response : HttpResponseFeature
  {
    public List<Func<Task>> Finished { get; } = [];
    public override void OnCompleted(Func<object, Task> callback, object state) => Finished.Add(() => callback(state));
  }
  private sealed class Capture : ILogSink, IAnalytics
  {
    public List<object[]> Trace { get; } = [];
    public void Write(Severity severity, params object?[] args)
    {
      var level = severity.ToString().ToLowerInvariant();
      var message = Assert.IsType<string>(args[0]);
      var fields = Assert.IsAssignableFrom<IReadOnlyDictionary<string, object>>(args[1]);
      var record = new Dictionary<string, object>(fields);
      if (record.TryGetValue("error", out var error)) record["error"] = ((Exception)error).Message;
      Trace.Add([level, message, record]);
    }
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      if ((int)properties["status"] == 503) throw new InvalidOperationException("unavailable");
      Trace.Add(["track", new { name, properties }]);
      return Task.CompletedTask;
    }
  }

  [Fact]
  public async Task ConsoleBondReceivesCompletedRequests()
  {
    var registry = new Bonds([]);
    var telemetry = new RequestTelemetry(registry, new Clock());
    List<(Severity Level, object?[] Arguments)> calls = [];
    registry.Bond("logger", new ConsoleLogger((level, args) => calls.Add((level, args))));
    var context = new DefaultHttpContext();
    var response = new Response();
    context.Features.Set<IHttpResponseFeature>(response);
    context.Request.Path = "/profile";
    context.Request.Method = "GET";
    await telemetry.CreateRequestLoggingMiddleware()(context, _ => Task.CompletedTask);
    Assert.Empty(calls);
    context.Response.StatusCode = 401;
    await Assert.Single(response.Finished)();
    var entry = Assert.Single(calls);
    Assert.Equal(Severity.Warn, entry.Level);
    Assert.Equal("http.request", entry.Arguments[0]);
    Assert.Equal(401, Assert.IsAssignableFrom<IReadOnlyDictionary<string, object>>(entry.Arguments[1])["status"]);
  }

  [Fact]
  public async Task PublishedRequestCompletion()
  {
    var expected = JsonNode.Parse(await Published.Run("telemetry.mjs"));
    var clock = new Clock();
    var capture = new Capture();
    var bonds = new Bonds([]);
    var telemetry = new RequestTelemetry(bonds, clock);
    var logging = telemetry.CreateRequestLoggingMiddleware(new(BaseFields: new Dictionary<string, object> { ["app"] = "test" }, ResolveFields: ctx => ctx.Response.StatusCode == 403 ? throw new Exception("resolve") : new Dictionary<string, object> { ["app"] = "override", ["id"] = ctx.Request.Path.ToString() }));
    var analytics = telemetry.CreateAnalyticsMiddleware();
    bonds.Bond("logger", capture);
    bonds.Bond("analytics", capture);
    foreach (var (path, status) in new[] { ("/health", 200), ("/items", 201), ("/denied", 403), ("/error", 503) })
    {
      var context = new DefaultHttpContext();
      var response = new Response();
      context.Features.Set<IHttpResponseFeature>(response);
      context.Request.Path = path;
      context.Request.Method = "POST";
      Task Next(HttpContext ctx) { capture.Trace.Add(["next", ctx.Request.Path.ToString()]); return Task.CompletedTask; }
      await logging(context, Next);
      await analytics(context, Next);
      context.Response.StatusCode = status;
      clock.Time += 25;
      foreach (var complete in response.Finished) await complete();
    }
    Assert.True(JsonNode.DeepEquals(expected, JsonSerializer.SerializeToNode(capture.Trace)), JsonSerializer.Serialize(capture.Trace));
  }
}
