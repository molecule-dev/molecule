using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record LogDestination(TextWriter Writer, Severity? Level = null);

public sealed record PinoTransportTarget(string Target, string? Level = null, IReadOnlyDictionary<string, object?>? Options = null);
public sealed record PinoTransportOptions(string? Target = null, IReadOnlyDictionary<string, object?>? Options = null, PinoTransportTarget[]? Targets = null);
public sealed record PinoLoggerOptions(Severity? Level = null, bool Pretty = false, string? Name = null, PinoTransportOptions? Transport = null, TextWriter? Destination = null);

public sealed record WinstonTransportConfig(string Type, Severity? Level = null, TextWriter? Stream = null, string? Filename = null, Uri? HttpEndpoint = null, IReadOnlyDictionary<string, object?>? Options = null);
public sealed record WinstonLoggerOptions(Severity? Level = null, string Format = "json", WinstonTransportConfig[]? Transports = null, HttpClient? HttpClient = null);

public sealed class StructuredLogger : ILogSink
{
  readonly bool pino;
  readonly string? name;
  readonly Severity minimum;
  readonly LogDestination[] outputs;
  readonly TimeProvider time;
  readonly Lock gate;
  readonly JsonObject? bindings;
  readonly bool consoleFormat;

  public bool Pretty { get; }
  public string FormatMode => consoleFormat ? "console" : "json";
  public PinoTransportOptions? Transport { get; }

  public StructuredLogger(bool pino, Severity minimum = Severity.Trace, string? name = null, TimeProvider? clock = null, params LogDestination[] outputs)
    : this(pino, minimum, name, clock, outputs.Length == 0 ? [new(Console.Out)] : outputs, null, false, false, null, new())
  {
  }

  private StructuredLogger(
    bool pino,
    Severity minimum,
    string? name,
    TimeProvider? clock,
    LogDestination[] outputs,
    JsonObject? bindings,
    bool pretty,
    bool consoleFormat,
    PinoTransportOptions? transport,
    Lock gate)
  {
    this.pino = pino;
    this.minimum = minimum;
    this.name = name;
    this.outputs = outputs;
    this.time = clock ?? TimeProvider.System;
    this.bindings = bindings;
    this.Pretty = pretty;
    this.consoleFormat = consoleFormat;
    this.Transport = transport;
    this.gate = gate;
  }

  public static StructuredLogger CreatePino(PinoLoggerOptions? options = null, TimeProvider? clock = null)
  {
    var level = options?.Level ?? Severity.Trace;
    if (options?.Destination is { } dest)
    {
      return new(true, level, options.Name, clock, [new(dest)], null, false, false, null, new());
    }
    PinoTransportOptions? transport = null;
    var pretty = false;
    if (options?.Pretty == true)
    {
      pretty = true;
      transport = new(
        Target: "pino-pretty",
        Options: new Dictionary<string, object?>
        {
          ["colorize"] = true,
          ["translateTime"] = "HH:MM:ss",
          ["ignore"] = "pid,hostname",
        });
    }
    else if (options?.Transport is not null)
    {
      transport = options.Transport;
    }
    return new(true, level, options?.Name, clock, [new(Console.Out)], null, pretty, false, transport, new());
  }

  public static StructuredLogger CreateWinston(WinstonLoggerOptions? options = null, TimeProvider? clock = null)
  {
    var level = options?.Level ?? Severity.Trace;
    var isConsole = string.Equals(options?.Format, "console", StringComparison.Ordinal);
    var destinations = options?.Transports is { Length: > 0 } transports
      ? transports.Select(t => MapWinstonTransport(t, options.HttpClient)).ToArray()
      : [new LogDestination(Console.Out)];
    return new(false, level, null, clock, destinations, null, false, isConsole, null, new());
  }

  private static LogDestination MapWinstonTransport(WinstonTransportConfig config, HttpClient? httpClient)
  {
    switch (config.Type)
    {
      case "stream":
        {
          var stream = config.Stream
            ?? (config.Options?.TryGetValue("stream", out var raw) == true ? raw as TextWriter : null);
          if (stream is null)
            throw new ArgumentException("winston 'stream' transport requires options.stream (a writable stream with a write() method).");
          return new(stream, config.Level);
        }
      case "file":
        {
          var filename = config.Filename
            ?? (config.Options?.TryGetValue("filename", out var raw) == true ? raw as string : null);
          if (string.IsNullOrWhiteSpace(filename))
            throw new ArgumentException("winston 'file' transport requires a filename.");
          return new(new FileLineWriter(filename), config.Level);
        }
      case "http":
        {
          var uri = config.HttpEndpoint;
          if (uri is null && config.Options is not null)
          {
            var ssl = config.Options.TryGetValue("ssl", out var sslRaw) && sslRaw is true;
            var host = config.Options.TryGetValue("host", out var hostRaw) ? hostRaw?.ToString() ?? "localhost" : "localhost";
            var port = config.Options.TryGetValue("port", out var portRaw) && portRaw is not null ? ":" + portRaw : "";
            var path = config.Options.TryGetValue("path", out var pathRaw) ? pathRaw?.ToString() ?? "" : "";
            uri = new Uri($"{(ssl ? "https" : "http")}://{host}{port}/{(path.TrimStart('/'))}");
          }
          return new(new HttpLineWriter(httpClient, uri), config.Level);
        }
      case "console":
      default:
        return new(config.Stream ?? Console.Out, config.Level);
    }
  }

  public StructuredLogger CreateChildLogger(JsonObject childBindings)
  {
    var merged = bindings is not null ? bindings.DeepClone().AsObject() : new JsonObject();
    foreach (var (k, v) in childBindings) merged[k] = v?.DeepClone();
    return new(pino, minimum, name, time, outputs, merged, Pretty, consoleFormat, Transport, gate);
  }

  private sealed class FileLineWriter(string path) : TextWriter
  {
    public override Encoding Encoding => Encoding.UTF8;
    public override void WriteLine(string? value)
    {
      var dir = Path.GetDirectoryName(path);
      if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
      File.AppendAllText(path, (value ?? "") + "\n", Encoding.UTF8);
    }
  }

  private sealed class HttpLineWriter(HttpClient? client, Uri? endpoint) : TextWriter
  {
    public override Encoding Encoding => Encoding.UTF8;
    public override void WriteLine(string? value)
    {
      if (client is null || endpoint is null || value is null) return;
      using var content = new StringContent(value, Encoding.UTF8, "application/json");
      using var _ = client.PostAsync(endpoint, content).GetAwaiter().GetResult();
    }
  }

  static string Inspect(JsonNode? value, bool nested = false) => value switch
  {
    null => "null",
    JsonObject obj => obj.Count == 0 ? "{}" : "{ " + string.Join(", ", obj.Select(pair => pair.Key + ": " + Inspect(pair.Value, true))) + " }",
    JsonArray items => items.Count == 0 ? "[]" : "[ " + string.Join(", ", items.Select(item => Inspect(item, true))) + " ]",
    _ when value.GetValueKind() == JsonValueKind.String => nested ? "'" + value.ToString().Replace("\\", "\\\\").Replace("'", "\\'") + "'" : value.ToString(),
    _ => value.ToJsonString(WireFormat.Compact)
  };

  static string Format(JsonNode?[] values)
  {
    if (values.Length == 0) return "";
    if (values.Length == 1 || values[0]?.GetValueKind() != JsonValueKind.String) return string.Join(" ", values.Select(n => Inspect(n)));
    int index = 1;
    var result = Regex.Replace(values[0]!.ToString(), "%[%sdijoOfc]", match =>
    {
      if (index >= values.Length) return match.Value;
      if (match.Value == "%%") return "%";
      var value = values[index++];
      string text = Inspect(value);
      return match.Value switch
      {
        "%j" => value?.ToJsonString(WireFormat.Compact) ?? "null",
        "%c" => "",
        "%i" => Regex.Match(text.TrimStart(), @"^[+-]?\d+").Value is { Length: > 0 } m ? m : "NaN",
        "%d" when text == "true" => "1",
        "%d" when text is "false" or "null" or "" => "0",
        "%d" or "%f" => double.TryParse(text, CultureInfo.InvariantCulture, out var number) ? number.ToString(CultureInfo.InvariantCulture) : "NaN",
        "%o" or "%O" => Inspect(value, true),
        _ => text
      };
    });
    return string.Join(" ", new[] { result }.Concat(values.Skip(index).Select(n => Inspect(n))));
  }

  static string FormatWithErrors(object?[] rawArgs, JsonNode?[] values)
  {
    if (rawArgs.Length > 0 && rawArgs[0] is Exception)
      return string.Join(" ", rawArgs.Select((arg, i) => arg is Exception ex ? ex.ToString() : Inspect(values[i])));
    return Format(values);
  }

  static JsonObject Error(Exception e) => new()
  {
    ["type"] = e.GetType() == typeof(Exception) ? "Error" : e.GetType().Name,
    ["message"] = e.Message,
    ["stack"] = e.ToString(),
  };

  static void SerializeMetaErrors(object? source, JsonObject entry)
  {
    if (source is null) return;
    if (source is System.Collections.IDictionary dict)
    {
      foreach (string k in new[] { "err", "error" })
        if (dict.Contains(k) && dict[k] is Exception ex) entry[k] = Error(ex);
      return;
    }
    foreach (var prop in source.GetType().GetProperties(BindingFlags.Instance | BindingFlags.Public))
    {
      if (!prop.CanRead || prop.GetIndexParameters().Length != 0) continue;
      if (prop.Name is "err" or "error" && prop.GetValue(source) is Exception ex)
        entry[prop.Name] = Error(ex);
    }
  }

  static void MergeInto(JsonObject target, JsonObject source)
  {
    foreach (var (k, v) in source) target[k] = v?.DeepClone();
  }

  static string ColorizeLevel(string levelName) => levelName switch
  {
    "error" => "\x1b[31merror\x1b[39m",
    "warn" => "\x1b[33mwarn\x1b[39m",
    "info" => "\x1b[32minfo\x1b[39m",
    "debug" => "\x1b[34mdebug\x1b[39m",
    "silly" => "\x1b[35msilly\x1b[39m",
    _ => levelName,
  };

  string FormatConsoleLine(JsonObject entry, string levelName)
  {
    var ts = time.GetUtcNow().ToString("HH:mm:ss", CultureInfo.InvariantCulture);
    var message = entry["message"]?.GetValueKind() == JsonValueKind.String
      ? entry["message"]!.GetValue<string>()
      : entry["message"]?.ToJsonString(WireFormat.Compact) ?? "";
    var stack = entry["stack"]?.GetValueKind() == JsonValueKind.String ? entry["stack"]!.GetValue<string>() : null;
    var meta = new JsonObject();
    foreach (var (k, v) in entry)
    {
      if (k is "level" or "message" or "timestamp" or "stack") continue;
      meta[k] = v?.DeepClone();
    }
    var metaStr = meta.Count > 0 ? " " + meta.ToJsonString(WireFormat.Compact) : "";
    var stackStr = stack is not null ? "\n" + stack : "";
    return $"{ts} {ColorizeLevel(levelName)}: {message}{metaStr}{stackStr}";
  }

  public void Write(Severity level, params object?[] args)
  {
    if (args.Length == 0 || minimum == Severity.Silent || level == Severity.Silent) return;
    var targets = outputs.Where(o => level >= (o.Level ?? minimum)).ToArray();
    if (targets.Length == 0) return;
    var values = args.Select(WireFormat.ConvertValue).ToArray();
    JsonObject entry = new();
    if (pino && bindings is not null) MergeInto(entry, bindings);
    string key = pino ? "msg" : "message";

    if (args is [Exception error])
    {
      var info = Error(error);
      if (pino) entry["err"] = info; else entry["stack"] = info["stack"]!.ToString();
      entry[key] = error.Message;
    }
    else if (args.Length == 2 && values[0] is JsonValue firstMsg && firstMsg.GetValueKind() == JsonValueKind.String && args[1] is Exception secondError)
    {
      var info = Error(secondError);
      if (pino)
      {
        entry["err"] = info;
        entry[key] = firstMsg;
      }
      else
      {
        entry["stack"] = info["stack"]!.ToString();
        entry[key] = $"{firstMsg.GetValue<string>()} {secondError.Message}";
      }
    }
    else if (args.Length > 1 && args[0] is Exception leadingError)
    {
      if (pino)
      {
        entry["err"] = Error(leadingError);
        entry[key] = Format(values[1..]);
      }
      else
      {
        entry[key] = FormatWithErrors(args, values);
      }
    }
    else if (values is [JsonValue first, JsonObject meta] && first.GetValueKind() == JsonValueKind.String)
    {
      MergeInto(entry, meta);
      SerializeMetaErrors(args[1], entry);
      entry[key] = first;
    }
    else if (pino && values[0] is JsonObject fields)
    {
      MergeInto(entry, fields);
      SerializeMetaErrors(args[0], entry);
      if (values.Length > 1) entry[key] = Format(values[1..]);
    }
    else
    {
      entry[key] = pino && values.Length == 1 ? values[0] : FormatWithErrors(args, values);
    }

    string line;
    if (pino)
    {
      entry["level"] = ((int)level + 1) * 10;
      entry["pid"] = Environment.ProcessId;
      entry["hostname"] = Environment.MachineName;
      entry["time"] = time.GetUtcNow().ToUnixTimeMilliseconds();
      if (name != null) entry["name"] = name;
      line = entry.ToJsonString(WireFormat.Compact);
    }
    else
    {
      var levelName = level == Severity.Trace ? "silly" : level.ToString().ToLowerInvariant();
      entry["level"] = levelName;
      entry["timestamp"] = WireFormat.Iso(time.GetUtcNow());
      line = consoleFormat ? FormatConsoleLine(entry, levelName) : entry.ToJsonString(WireFormat.Compact);
    }
    lock (gate) foreach (var target in targets) target.Writer.WriteLine(line);
  }
}
