using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record LogDestination(TextWriter Writer, Severity? Level = null);

public sealed class StructuredLogger : ILogSink
{
  readonly bool pino;
  readonly string? name;
  readonly Severity minimum;
  readonly LogDestination[] outputs;
  readonly TimeProvider time;
  readonly Lock gate = new();
  public StructuredLogger(bool pino, Severity minimum = Severity.Trace, string? name = null, TimeProvider? clock = null, params LogDestination[] outputs)
  {
    this.pino = pino; this.minimum = minimum; this.name = name; this.outputs = outputs.Length == 0 ? [new(Console.Out)] : outputs; time = clock ?? TimeProvider.System;
  }
  static string Inspect(JsonNode? value, bool nested = false) => value switch
  {
    null => "null",
    JsonObject obj => obj.Count == 0 ? "{}" : "{ " + string.Join(", ", obj.Select(pair => pair.Key + ": " + Inspect(pair.Value, true))) + " }",
    JsonArray items => items.Count == 0 ? "[]" : "[ " + string.Join(", ", items.Select(item => Inspect(item, true))) + " ]",
    _ when value.GetValueKind() == JsonValueKind.String => nested ? "'" + value.ToString().Replace("\\", "\\\\").Replace("'", "\\'") + "'" : value.ToString(),
    _ => value.ToJsonString(AxiomIngester.Compact)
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
        "%j" => value?.ToJsonString(AxiomIngester.Compact) ?? "null",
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
  static JsonObject Error(Exception e)
  {
    JsonObject fields = new() { ["type"] = e.GetType() == typeof(Exception) ? "Error" : e.GetType().Name, ["message"] = e.Message, ["stack"] = e.ToString() };
    return fields;
  }
  public void Write(Severity level, params object?[] args)
  {
    if (args.Length == 0 || minimum == Severity.Silent || level == Severity.Silent) return;
    var targets = outputs.Where(o => level >= (o.Level ?? minimum)).ToArray();
    if (targets.Length == 0) return;
    var values = args.Select(AxiomIngester.ConvertValue).ToArray();
    JsonObject entry = new();
    string key = pino ? "msg" : "message";
    if (args is [Exception error])
    {
      var info = Error(error);
      if (pino) entry["err"] = info; else entry["stack"] = info["stack"]!.ToString();
      entry[key] = error.Message;
    }
    else if (values is [JsonValue first, JsonObject meta] && first.GetValueKind() == JsonValueKind.String)
    {
      entry = meta;
      foreach (string k in new[] { "err", "error" }) if (args[1] is System.Collections.IDictionary fields && fields[k] is Exception ex) entry[k] = Error(ex);
      entry[key] = first;
    }
    else if (pino && values[0] is JsonObject fields)
    {
      entry = fields;
      if (values.Length > 1) entry[key] = Format(values[1..]);
    }
    else entry[key] = pino && values.Length == 1 ? values[0] : Format(values);
    if (pino)
    {
      entry["level"] = ((int)level + 1) * 10; entry["pid"] = Environment.ProcessId; entry["hostname"] = Environment.MachineName;
      entry["time"] = time.GetUtcNow().ToUnixTimeMilliseconds(); if (name != null) entry["name"] = name;
    }
    else
    {
      entry["level"] = level == Severity.Trace ? "silly" : level.ToString().ToLowerInvariant();
      entry["timestamp"] = AxiomIngester.Iso(time.GetUtcNow());
    }
    string line = entry.ToJsonString(AxiomIngester.Compact);
    lock (gate) foreach (var target in targets) target.Writer.WriteLine(line);
  }
}
