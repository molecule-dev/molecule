using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed partial class TranscriptReader
{
  static JsonObject? PiHeader(string text)
  {
    var line = text.Split('\n', 2)[0];
    if (!line.Contains("\"session\"", StringComparison.Ordinal) || Parse(line) is not JsonObject header || Str(header, "type") != "session" || Str(header, "id") == null || Str(header, "cwd") == null) return null;
    if (header.ContainsKey("version") && (header["version"]?.GetValueKind() != JsonValueKind.Number || header["version"]!.GetValue<double>() is < 1 or > 3)) return null;
    return header;
  }
  static IEnumerable<AgentFileWrite> PiFiles(JsonObject call)
  {
    if (call["arguments"] is not JsonObject args || Str(args, "path") is not { Length: > 0 } path) yield break;
    if (Str(call, "name") == "write" && Str(args, "content") is { } content) yield return new(path, "create", content);
    if (Str(call, "name") != "edit") yield break;
    var edits = args["edits"];
    if (Str(args, "edits") is { } encoded)
    {
      edits = Parse(encoded);
      if (edits == null && encoded.Trim() != "null") yield break;
    }
    IEnumerable<JsonNode?> list = edits is JsonArray array ? array : new JsonNode?[] { edits };
    foreach (var edit in list) if (Str(edit, "newText") is { } value) yield return new(path, "edit", value);
    if (Str(args, "oldText") != null && Str(args, "newText") is { } next) yield return new(path, "edit", next);
  }
  static string BlockText(JsonObject message) => Str(message, "content")?.Trim() ?? string.Join("\n\n", (message["content"] as JsonArray ?? []).Where(b => Str(b, "type") == "text").Select(b => Str(b, "text")?.Trim()).Where(t => !string.IsNullOrEmpty(t)));
  static void ReadPi(AgentSession session, string text, string suffix)
  {
    var header = PiHeader(text) ?? throw new FormatException($"Not a Pi transcript{suffix}: expected a Pi session .jsonl whose first line is {{\"type\":\"session\",…}}.");
    session.StartedAt = Str(header, "timestamp");
    var records = Objects(text).Skip(1).ToList();
    Dictionary<string, JsonObject> byId = [];
    string? last = null;
    foreach (var rec in records) if (Str(rec, "id") is { } id) byId[last = id] = rec;
    List<(JsonObject Message, string? Stamp)> messages = [];
    if (last != null)
    {
      HashSet<string> seen = [];
      while (last != null && seen.Add(last) && byId.TryGetValue(last, out var item))
      {
        if (Str(item, "type") == "message" && item["message"] is JsonObject message) messages.Add((message, Str(item, "timestamp")));
        last = Str(item, "parentId");
      }
      messages.Reverse();
    }
    else foreach (var rec in records) if (Str(rec, "type") == "message_end" && rec["message"] is JsonObject message) messages.Add((message, Iso(message["timestamp"])));
    var successes = messages.Where(m => Str(m.Message, "role") == "toolResult" && !Flag(m.Message, "isError")).Select(m => Str(m.Message, "toolCallId")).ToHashSet();
    successes.UnionWith(records.Where(r => Str(r, "type") == "tool_execution_end" && r["isError"]?.GetValueKind() == JsonValueKind.False).Select(r => Str(r, "toolCallId")));
    AgentTurn? current = null;
    foreach (var (message, stamp) in messages)
    {
      var content = BlockText(message);
      if (Str(message, "role") == "user" && content.Length != 0)
      {
        session.Add("user", content, stamp); current = null;
      }
      else if (Str(message, "role") == "assistant")
      {
        current ??= session.Add("assistant", "", stamp, Str(message, "model"));
        current.Append(content);
        if (message["content"] is JsonArray calls) foreach (var call in calls.OfType<JsonObject>()) if (Str(call, "type") == "toolCall" && successes.Contains(Str(call, "id"))) current.Files.AddRange(PiFiles(call));
      }
    }
    session.Prune(); ModelFromTurns(session);
  }
  static bool GeminiHeader(JsonNode? n) => Str(n, "sessionId") != null && Str(n, "projectHash") != null;
  static JsonArray? History(JsonNode? n)
  {
    var rows = n as JsonArray ?? Prop(n, "history") as JsonArray;
    return rows != null && rows.All(r => Str(r, "role") is "user" or "model" && Prop(r, "parts") is JsonArray) && rows.Any(r => Str(r, "role") == "model") ? rows : null;
  }
  static bool Gemini(string text)
  {
    var obj = Parse(text);
    return obj == null ? GeminiHeader(Parse(FirstLine(text))) : History(obj) != null || GeminiHeader(obj) && obj["messages"] is JsonArray;
  }
  static string PartText(JsonNode? node)
  {
    if (node is JsonArray array) return string.Concat(array.Select(PartText));
    return node?.GetValueKind() == JsonValueKind.String ? node.ToString() : Flag(node, "thought") ? "" : Str(node, "text") ?? "";
  }
  static List<JsonObject> ReplayGemini(AgentSession session, string text)
  {
    OrderedDictionary<string, JsonObject> records = [];
    foreach (var row in Objects(text))
    {
      if (Str(row, "$rewindTo") is { } key)
      {
        var index = Math.Max(0, records.IndexOf(key));
        while (records.Count > index) records.RemoveAt(records.Count - 1);
      }
      else if (Str(row, "id") is { } id) records[id] = row;
      else if (row["$set"] is JsonObject || GeminiHeader(row))
      {
        var meta = row["$set"] as JsonObject ?? row;
        if (meta.ContainsKey("startTime")) session.StartedAt = Str(meta, "startTime");
        if (meta["messages"] is not JsonArray list) continue;
        if (meta != row) records.Clear();
        foreach (var m in list.OfType<JsonObject>()) if (Str(m, "id") is { } name) records[name] = m;
      }
    }
    return records.Values.ToList();
  }
  static void ReadGemini(AgentSession session, string text, string suffix)
  {
    if (!Gemini(text)) throw new FormatException($"Not a Gemini CLI transcript{suffix}: expected a session .jsonl/.json or a /chat save checkpoint.");
    var data = Parse(text);
    var history = History(data);
    bool checkpoint = history != null, skip = false;
    if (!checkpoint) session.StartedAt = Str(data, "startTime");
    var rows = (history ?? Prop(data, "messages") as JsonArray)?.OfType<JsonObject>() ?? ReplayGemini(session, text);
    AgentTurn? current = null;
    foreach (var row in rows)
    {
      var role = Str(row, checkpoint ? "role" : "type");
      var stamp = checkpoint ? null : Str(row, "timestamp");
      var content = PartText(checkpoint ? row["parts"] : row["displayContent"] ?? row["content"]).Trim();
      if (role == "user")
      {
        if (content.StartsWith('/') || content.StartsWith('?') || content.StartsWith("<session_context>", StringComparison.Ordinal) || content.StartsWith("<hook_context>", StringComparison.Ordinal)) { skip = checkpoint; continue; }
        skip = false;
        if (content.Length == 0) continue;
        session.Add("user", content, stamp); current = null;
      }
      else if (role == (checkpoint ? "model" : "gemini"))
      {
        var calls = checkpoint ? row["parts"]!.AsArray().Select(p => Prop(p, "functionCall")).OfType<JsonObject>().ToList() : (row["toolCalls"] as JsonArray ?? []).OfType<JsonObject>().Where(p => Str(p, "status") == "success").ToList();
        if (skip && calls.Count == 0) { skip = false; continue; }
        skip = false;
        current ??= session.Add("assistant", "", stamp);
        if (!checkpoint && string.IsNullOrEmpty(current.Model)) current.Model = Str(row, "model");
        current.Append(content);
        foreach (var call in calls)
        {
          var args = call["args"];
          if (Str(args, "file_path") is not { Length: > 0 } path) continue;
          if (Str(call, "name") == "write_file" && Str(args, "content") is { } file) current.Files.Add(new(path, "create", file));
          if (Str(call, "name") == "replace" && Str(args, "new_string") is { } value) current.Files.Add(new(path, "edit", value));
        }
      }
    }
    ModelFromTurns(session);
  }
}
