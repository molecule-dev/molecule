using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
namespace Molecule.Core;

public sealed partial class TranscriptReader
{
  static JsonNode? Prop(JsonNode? n, string key) => (n as JsonObject)?[key];
  static bool Flag(JsonNode? n, string key) => Prop(n, key)?.GetValueKind() == JsonValueKind.True;
  static string? Iso(JsonNode? ms) => ms?.GetValueKind() == JsonValueKind.Number ? DateTimeOffset.FromUnixTimeMilliseconds((long)ms.GetValue<double>()).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture) : null;
  static void ModelFromTurns(AgentSession session)
  {
    var models = session.Turns.Select(t => t.Model).Where(m => !string.IsNullOrEmpty(m)).Distinct().ToList();
    if (models.Count == 1) session.Model = models[0];
  }
  static JsonObject? Copilot(string text) => Parse(text) is JsonObject obj && Str(obj, "responderUsername") != null && obj["requests"] is JsonArray requests && requests.All(r => r is JsonObject request && (request["message"] is JsonObject or JsonArray || Str(request, "message") != null) && request["response"] is null or JsonArray) ? obj : null;
  static string UriPath(JsonNode? n)
  {
    while (Prop(n, "uri") is { } parent) n = parent;
    return Str(n, "fsPath") ?? Str(n, "path") ?? "";
  }
  static void ReadCopilot(AgentSession session, string text, string suffix)
  {
    var obj = Copilot(text) ?? throw new FormatException($"Not a GitHub Copilot Chat transcript{suffix}: expected the chat.json VS Code's \"Export Chat…\" saves.");
    var name = Str(obj, "responderUsername")!;
    if (!name.Contains("copilot", StringComparison.OrdinalIgnoreCase)) session.Harness = $"VS Code Chat ({name})";
    foreach (var request in obj["requests"]!.AsArray().OfType<JsonObject>())
    {
      if (Flag(request, "hiddenFromTranscript")) continue;
      var message = (Str(request, "message") ?? Str(request["message"], "text") ?? "").Trim();
      var stamp = Iso(request["timestamp"]);
      if (message.Length > 0 && !Flag(request, "isSystemInitiated")) session.Add("user", message, stamp);
      string reply = "";
      List<AgentFileWrite> files = [];
      foreach (var p in (request["response"] as JsonArray ?? []).OfType<JsonObject>())
      {
        if (!p.ContainsKey("kind")) reply += Str(p, "value");
        else if (Str(p, "kind") == "inlineReference")
        {
          var label = Str(p, "name") ?? UriPath(p["inlineReference"]).Split('/')[^1];
          if (label.Length > 0) reply += "\u0060" + label + "\u0060";
        }
        else if (Str(p, "kind") == "textEditGroup" && p["edits"] is JsonArray groups && UriPath(p["uri"]) is { Length: > 0 } path)
        {
          var inserted = groups.OfType<JsonArray>().SelectMany(a => a).Select(e => Str(e, "text")).Where(t => !string.IsNullOrEmpty(t)).ToList();
          if (inserted.Count != 0) files.Add(new(path, "edit", string.Join('\n', inserted)));
        }
      }
      reply = reply.Trim();
      if (reply.Length == 0 && files.Count == 0) continue;
      var current = session.Turns.LastOrDefault();
      if (current?.Role != "assistant") current = session.Add("assistant", "", stamp, Str(request, "modelId"));
      current.Append(reply);
      current.Files.AddRange(files);
    }
    session.StartedAt = session.Turns.FirstOrDefault()?.Timestamp;
    ModelFromTurns(session);
  }
  static JsonNode? Created(JsonNode? info) => Prop(Prop(info, "time"), "created");
  static JsonObject? OpenCode(string text) => Parse(text) is JsonObject obj && Str(obj["info"], "id") != null && Created(obj["info"])?.GetValueKind() == JsonValueKind.Number && obj["messages"] is JsonArray rows && rows.All(m => Str(Prop(m, "info"), "role") is "user" or "assistant" && Prop(m, "parts") is JsonArray) ? obj : null;
  static void ReadOpenCode(AgentSession session, string text, string suffix)
  {
    var obj = OpenCode(text) ?? throw new FormatException($"Not an OpenCode transcript{suffix}: expected the JSON \u0060opencode export\u0060 prints.");
    session.StartedAt = Iso(Created(obj["info"]));
    session.HarnessVersion = Str(obj["info"], "version");
    AgentTurn? current = null;
    foreach (var m in obj["messages"]!.AsArray().OfType<JsonObject>())
    {
      var parts = m["parts"]!.AsArray().OfType<JsonObject>().ToList();
      var content = string.Join("\n\n", parts.Where(p => Str(p, "type") == "text" && !Flag(p, "synthetic") && !Flag(p, "ignored")).Select(p => Str(p, "text")?.Trim()).Where(t => !string.IsNullOrEmpty(t)));
      var stamp = Iso(Created(m["info"]));
      if (Str(m["info"], "role") == "user")
      {
        if (content.Length == 0) continue;
        session.Add("user", content, stamp); current = null;
      }
      else
      {
        current ??= session.Add("assistant", "", stamp, Str(m["info"], "modelID"));
        current.Append(content);
        foreach (var p in parts)
        {
          if (Str(p, "type") != "tool" || Str(p["state"], "status") != "completed") continue;
          var input = Prop(p["state"], "input");
          var path = Str(input, "filePath");
          switch (Str(p, "tool"))
          {
            case "write" when path is { Length: > 0 } && Str(input, "content") is { } file: current.Files.Add(new(path, "create", file)); break;
            case "edit" when path is { Length: > 0 } && Str(input, "newString") is { } edit: current.Files.Add(new(path, "edit", edit)); break;
            case "apply_patch" when Str(input, "patchText") is { } patch: current.Files.AddRange(CodexWrites(Lines(patch), false, true)); break;
          }
        }
      }
    }
    session.Prune(); ModelFromTurns(session);
  }
  static JsonArray? Cline(string text) => Parse(text) is JsonArray rows && rows.All(m => Prop(m, "ts")?.GetValueKind() == JsonValueKind.Number && Str(m, "type") is "say" or "ask") && rows.Any(m => Str(m, "say") is "task" or "text" or "user_feedback") ? rows : null;
  static readonly Regex BeginSearch = Pattern(@"^(-{7,}|<{7}) SEARCH$");
  static readonly Regex EndSearch = Pattern(@"^(\+{7,}|>{7}) REPLACE$");
  static readonly Regex StartLine = Pattern(@"^:start_line:[0-9]+$");
  static List<AgentFileWrite> ClineFiles(string raw)
  {
    var tool = Parse(raw);
    if (Str(tool, "path") is not { Length: > 0 } path || Str(tool, "tool") is not ("newFileCreated" or "editedExistingFile" or "appliedDiff")) return [];
    var content = Str(tool, "content");
    if (Str(tool, "tool") == "newFileCreated" && content != null) return [new(path, "create", content)];
    var lines = Lines(Str(tool, "diff") ?? "");
    List<AgentFileWrite> files = [];
    if (lines.Any(l => BeginSearch.IsMatch(l.Trim())))
    {
      bool search = false, replace = false, create = true;
      List<string> body = [];
      foreach (var line in lines)
      {
        var marker = line.Trim();
        if (BeginSearch.IsMatch(marker)) { search = true; replace = false; create = true; body.Clear(); }
        else if (search && marker == "=======") { search = false; replace = true; }
        else if (replace && EndSearch.IsMatch(marker)) { files.Add(new(path, create ? "create" : "edit", string.Join('\n', body))); replace = false; }
        else if (search && marker.Length > 0 && !StartLine.IsMatch(marker) && marker != "-------") create = false;
        else if (replace) body.Add(line);
      }
    }
    else if (lines.Any(l => l.StartsWith("*** Begin Patch", StringComparison.Ordinal))) files.AddRange(CodexWrites(lines, false, true).Select(w => w with { Path = path }));
    if (files.Count == 0) files.Add(content == null ? new(path, "edit", "", false) : new(path, "create", content));
    return files;
  }
  static void ReadCline(AgentSession session, string text, string suffix)
  {
    var rows = Cline(text) ?? throw new FormatException($"Not a Cline / Roo Code transcript{suffix}: expected a task's ui_messages.json.");
    bool cline = rows.Any(m => Str(m, "say") == "task"), started = false;
    session.Harness = cline ? "Cline" : "Roo Code";
    session.StartedAt = Iso(Prop(rows[0], "ts"));
    AgentTurn? current = null;
    HashSet<(string, string, string)> seen = [];
    foreach (var m in rows.OfType<JsonObject>())
    {
      if (Flag(m, "partial")) continue;
      var stamp = Iso(m["ts"]);
      var content = Str(m, "text") ?? "";
      var say = Str(m, "say"); var ask = Str(m, "ask");
      if (Str(m, "type") == "say" && (say is "task" or "user_feedback" || say == "text" && !cline && !started))
      {
        if (say != "user_feedback") started = true;
        if (content.Trim().Length > 0) { session.Add("user", content.Trim(), stamp); current = null; }
        continue;
      }
      if (Str(m, "type") == "ask" && ask is "followup" or "plan_mode_respond")
      {
        var json = Parse(content);
        content = Str(json, "question") ?? Str(json, "response") ?? content;
      }
      else if (say != "completion_result" && ask != "completion_result" && !(Str(m, "type") == "say" && say == "text"))
      {
        if (say == "tool" || ask == "tool") foreach (var file in ClineFiles(content))
        {
          current ??= session.Add("assistant", "", stamp);
          if (seen.Add((file.Path, file.Kind, file.Text))) current.Files.Add(file);
        }
        continue;
      }
      current ??= session.Add("assistant", "", stamp);
      if (!current.Text.EndsWith(content.Trim(), StringComparison.Ordinal)) current.Append(content.Trim());
    }
    session.Prune();
  }
}
