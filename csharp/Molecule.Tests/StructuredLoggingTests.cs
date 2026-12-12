using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class StructuredLoggingTests
{
  [Fact]
  public async Task PublishedDestinations()
  {
    var oracle = JsonNode.Parse(await Published.Run("loggers.mjs"))!;
    var rows = oracle["rows"]!.AsArray(); Assert.Equal(24, rows.Count);
    var cases = oracle["cases"]!.AsArray().Select(c => c!.AsArray().Cast<object?>().ToArray()).ToArray();
    Assert.Equal(17, cases.Length);
    cases[^1] = [new Exception("boom")]; cases[^2] = ["one", new Dictionary<string, object> { { "err", new Exception("timeout") } }];
    int events = 0;
    foreach (var row in rows)
    {
      var pino = row!["kind"]!.ToString() == "pino";
      var min = Enum.Parse<Severity>(row["level"]!.ToString(), true);
      Severity? filter = row["override"] is { } value ? Enum.Parse<Severity>(value.ToString(), true) : null;
      using var writer = new StringWriter();
      var logger = new StructuredLogger(pino, min, "test", null, new LogDestination(writer, filter));
      var start = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      foreach (var level in Enum.GetValues<Severity>()) foreach (var args in cases) logger.Write(level, args);
      JsonArray actual = [];
      foreach (var line in writer.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries))
      {
        var doc = JsonNode.Parse(line)!.AsObject();
        if (pino)
        {
          Assert.Equal(Environment.ProcessId, doc["pid"]!.GetValue<int>()); Assert.Equal(Environment.MachineName, doc["hostname"]!.ToString());
          Assert.InRange(doc["time"]!.GetValue<long>(), start, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
          doc.Remove("pid"); doc.Remove("hostname"); doc.Remove("time");
        }
        else
        {
          Assert.InRange(DateTimeOffset.Parse(doc["timestamp"]!.ToString()).ToUnixTimeMilliseconds(), start, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()); doc.Remove("timestamp");
        }
        foreach (var item in new[] { doc, doc["err"]?.AsObject() }) if (item != null && item.Remove("stack", out var stack)) Assert.Contains(item["message"]!.ToString(), stack!.ToString());
        actual.Add(doc);
      }
      Assert.Equal(row["events"]!.AsArray().Count, actual.Count);
      for (int i = 0; i < actual.Count; i++) Assert.True(JsonNode.DeepEquals(row["events"]![i], actual[i]), $"{i} expected {row["events"]![i]} got {actual[i]}");
      events += actual.Count;
    }
    Assert.Equal(560, events);
  }
}
