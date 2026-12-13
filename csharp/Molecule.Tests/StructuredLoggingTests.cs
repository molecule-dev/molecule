using System.Net;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class StructuredLoggingTests
{
  private sealed class PocoErrorMeta(Exception error, int code)
  {
    public Exception error { get; } = error;
    public int code { get; } = code;
  }

  private sealed class RecordingHttpHandler(Action<string> onBody) : HttpMessageHandler
  {
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
      onBody(await request.Content!.ReadAsStringAsync(cancellationToken));
      return new HttpResponseMessage(HttpStatusCode.OK);
    }
  }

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

    // Extended error-argument handling for BOTH Pino & Winston (including POCO and anonymous objects)
    var ext = oracle["extended"]!;
    foreach (var isPino in new[] { true, false })
    {
      using var writer = new StringWriter();
      var logger = isPino
        ? StructuredLogger.CreatePino(new(Level: Severity.Trace, Name: "ext", Destination: writer))
        : StructuredLogger.CreateWinston(new(Level: Severity.Trace, Transports: [new("stream", Stream: writer)]));
      logger.Write(Severity.Error, "failed", new Exception("disk full"));
      logger.Write(Severity.Error, new Exception("disk full"), "retry %d", 3);
      logger.Write(Severity.Error, "ctx-error", new PocoErrorMeta(new Exception("db"), 500));
      logger.Write(Severity.Error, "ctx-err", new { err = new Exception("net"), code = 502 });

      var lines = writer.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
      var expectedList = ext["errorCases"]![isPino ? "pino" : "winston"]!.AsArray();
      Assert.Equal(expectedList.Count, lines.Length);
      for (int i = 0; i < lines.Length; i++)
      {
        var doc = JsonNode.Parse(lines[i])!.AsObject();
        doc.Remove("pid"); doc.Remove("hostname"); doc.Remove("time"); doc.Remove("timestamp");
        foreach (var obj in new[] { doc, doc["err"]?.AsObject(), doc["error"]?.AsObject() })
        {
          if (obj != null && obj.Remove("stack", out var stack))
            Assert.False(string.IsNullOrEmpty(stack?.ToString()));
        }
        if (!isPino && i == 1)
        {
          Assert.Equal("error", doc["level"]!.GetValue<string>());
          var msg = doc["message"]!.GetValue<string>();
          Assert.Contains("disk full", msg);
          Assert.EndsWith(" retry %d 3", msg);
        }
        else
        {
          Assert.True(JsonNode.DeepEquals(expectedList[i], doc), $"{(isPino ? "pino" : "winston")}[{i}] expected {expectedList[i]} got {doc}");
        }
      }
    }

    // Pino CreateChildLogger + pretty / transport options
    using (var childWriter = new StringWriter())
    {
      var baseLogger = StructuredLogger.CreatePino(new(Level: Severity.Trace, Name: "svc", Pretty: true, Destination: childWriter));
      Assert.False(baseLogger.Pretty); // destination wins over pretty
      var child = baseLogger.CreateChildLogger(new JsonObject { ["requestId"] = "req-1", ["userId"] = "u-1" });
      child.Write(Severity.Info, new { action = "login", userId = "u-override" }, "handled");
      var grandChild = child.CreateChildLogger(new JsonObject { ["tenantId"] = "t-9" });
      grandChild.Write(Severity.Warn, "nested");
      var lines = childWriter.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
      var expectedChild = ext["childEvents"]!.AsArray();
      Assert.Equal(expectedChild.Count, lines.Length);
      for (int i = 0; i < lines.Length; i++)
      {
        var doc = JsonNode.Parse(lines[i])!.AsObject();
        doc.Remove("pid"); doc.Remove("hostname"); doc.Remove("time");
        Assert.True(JsonNode.DeepEquals(expectedChild[i], doc), $"child[{i}] expected {expectedChild[i]} got {doc}");
      }
    }
    var prettyPino = StructuredLogger.CreatePino(new(Pretty: true, Name: "dev"));
    Assert.True(prettyPino.Pretty);
    Assert.Equal("pino-pretty", prettyPino.Transport?.Target);
    var customTransportPino = StructuredLogger.CreatePino(new(Transport: new("pino/file", new Dictionary<string, object?> { ["destination"] = "/tmp/out.log" })));
    Assert.Equal("pino/file", customTransportPino.Transport?.Target);

    // Winston console format parity + invalid stream transport + file/http/console transports
    using (var consoleWriter = new StringWriter())
    {
      var consoleLogger = StructuredLogger.CreateWinston(new(
        Level: Severity.Trace,
        Format: "console",
        Transports: [new("stream", Stream: consoleWriter)]));
      Assert.Equal("console", consoleLogger.FormatMode);
      consoleLogger.Write(Severity.Info, "plain");
      consoleLogger.Write(Severity.Info, "with-meta", new { a = 1 });
      consoleLogger.Write(Severity.Warn, "careful");
      consoleLogger.Write(Severity.Error, "failed", new Exception("disk full"));
      var raw = consoleWriter.ToString().TrimEnd();
      var expectedConsole = ext["consoleLines"]!.AsArray();
      // Compare first 3 single-line entries stripping HH:mm:ss prefix
      var splitLines = raw.Replace("\r\n", "\n").Split('\n');
      for (int i = 0; i < 3; i++)
      {
        var expSuffix = expectedConsole[i]!.GetValue<string>()[9..];
        Assert.Matches(@"^\d{2}:\d{2}:\d{2} ", splitLines[i]);
        Assert.Equal(expSuffix, splitLines[i][9..]);
      }
      // 4th entry has error message line + stack line
      var errFirstLine = expectedConsole[3]!.GetValue<string>().Split('\n')[0][9..];
      Assert.Equal(errFirstLine, splitLines[3][9..]);
      Assert.Contains("disk full", splitLines[4]);
    }

    Assert.Equal(
      ext["invalidStreamError"]!.GetValue<string>(),
      Assert.Throws<ArgumentException>(() => StructuredLogger.CreateWinston(new(Transports: [new("stream")]))).Message);

    var tempDir = Directory.CreateTempSubdirectory("mol-winston-file-");
    try
    {
      var logFile = Path.Combine(tempDir.FullName, "app.log");
      var fileLogger = StructuredLogger.CreateWinston(new(Level: Severity.Info, Transports: [new("file", Filename: logFile)]));
      fileLogger.Write(Severity.Info, "file-entry", new { ok = true });
      var parsed = JsonNode.Parse(File.ReadAllText(logFile).Trim())!.AsObject();
      parsed.Remove("timestamp");
      Assert.True(JsonNode.DeepEquals(ext["fileEvent"], parsed));
    }
    finally { tempDir.Delete(true); }

    string? posted = null;
    using (var httpClient = new HttpClient(new RecordingHttpHandler(body => posted = body)))
    {
      var httpLogger = StructuredLogger.CreateWinston(new(
        Level: Severity.Info,
        Transports: [new("http", HttpEndpoint: new Uri("http://logs.example.invalid/ingest"))],
        HttpClient: httpClient));
      httpLogger.Write(Severity.Warn, "http-entry", new { status = 200 });
    }
    Assert.NotNull(posted);
    var httpDoc = JsonNode.Parse(posted!)!.AsObject();
    Assert.Equal("warn", httpDoc["level"]!.GetValue<string>());
    Assert.Equal("http-entry", httpDoc["message"]!.GetValue<string>());
    Assert.Equal(200, httpDoc["status"]!.GetValue<int>());
  }
}
