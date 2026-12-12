using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ErrorTests
{
  private sealed class Offline : IErrorTrackingProvider
  {
    public string? CaptureException(object? error, JsonObject? context = null) => throw new Exception("offline");
    public string? CaptureMessage(string message, string? level = null, JsonObject? context = null) => throw new Exception("offline");
    public void SetUser(JsonObject? user) => throw new Exception("offline");
    public Task<bool> Flush(int? timeoutMs = null) => Task.FromException<bool>(new Exception("offline"));
  }
  [Fact]
  public async Task PublishedCaptureAndLogLevels()
  {
    var expected = JsonNode.Parse(await Published.Run("errors.mjs"))!;
    var registry = new Bonds([]);
    var p = new ErrorTracking(registry);
    List<object?> trace = [];
    HashSet<string> ids = [];
    registry.Bond("logger", new ConsoleLogger((level, args) =>
    {
      var fields = Assert.IsType<Dictionary<string, object?>>(args[1]);
      if (fields.Remove("eventId", out var id))
      {
        Assert.True(Guid.TryParseExact(id!.ToString(), "D", out _));
        Assert.True(ids.Add(id.ToString()!));
      }
      if (fields.GetValueOrDefault("error") is Exception failure) fields["error"] = failure.Message;
      trace.Add(new object?[] { level.ToString().ToLowerInvariant(), args[0], fields });
    }));
    trace.AddRange([p.HasProvider(), p.GetOptionalProvider(), p.CaptureMessage("x"), p.CaptureException("y"), await p.Flush()]);
    trace.Add(Assert.Throws<InvalidOperationException>(p.GetProvider).Message);
    var provider = new ConsoleErrors(registry);
    p.SetProvider(provider);
    trace.AddRange([p.HasProvider(), ReferenceEquals(p.GetOptionalProvider(), provider), ReferenceEquals(p.GetProvider(), provider)]);
    p.SetUser(new() { ["id"] = "default" });
    foreach (var level in new string?[] { "debug", "warning", "error", "fatal", "info", null }) Assert.Contains(p.CaptureMessage("test", level)!, ids);
    Assert.Contains(p.CaptureException("err", JsonNode.Parse("""{"tags":{"key":"v"},"extra":{"n":2},"request":{"url":"/"},"user":{"id":"local"}}""")!.AsObject())!, ids);
    p.SetUser(null);
    Assert.Contains(p.CaptureMessage("next")!, ids);
    trace.AddRange([ids.Count, await p.Flush(10)]);
    p.SetProvider(new Offline());
    p.SetUser(null);
    var result = new object?[] { p.CaptureMessage("test"), p.CaptureException("x"), await p.Flush() };
    trace.AddRange(result);
    List<object> levels = [];
    var log = new LevelLogger(new ConsoleLogger((level, args) =>
    {
      object?[] row = [level == Severity.Debug ? "log" : level.ToString().ToLowerInvariant(), .. args];
      levels.Add(row);
    }));
    foreach (var level in Enum.GetValues<Severity>())
    {
      log.SetLevel(level);
      levels.Add(log.GetLevel().ToString().ToLowerInvariant());
      foreach (var severity in Enum.GetValues<Severity>()) log.Write(severity, severity.ToString().ToLowerInvariant(), 1);
    }
    var other = log.CreateLogger(Severity.Warn, "other");
    other.Write(Severity.Info, "no");
    other.Write(Severity.Error, "yes");
    log.Write(Severity.Error, "silent");
    log.CreateLogger(name: "other");
    other.Write(Severity.Info, "again");
    log.CreateLogger();
    log.Write(Severity.Warn, "default");
    var actual = JsonSerializer.SerializeToNode(new { trace, levels });
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }
}
