using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
namespace Molecule.Core;

public sealed partial class TranscriptReader
{
  static bool CodeLog(string text)
  {
    foreach (var line in text.Split('\n').Where(l => !string.IsNullOrWhiteSpace(l)).Take(21))
    {
      if (Parse(line) is not JsonObject row) return false;
      if (Str(row, "type") is "user" or "assistant" && row["message"] != null && (!string.IsNullOrEmpty(Str(row, "sessionId")) || !string.IsNullOrEmpty(Str(row, "uuid")))) return true;
    }
    return false;
  }
  static readonly Regex PlatformText = Pattern(@"^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>");
  static void ReadCodeLog(AgentSession session, string text)
  {
    AgentTurn? current = null;
    HashSet<string> models = [];
    foreach (var row in Objects(text))
    {
      if (Str(row, "type") is not ("user" or "assistant") || Flag(row, "isSidechain") || Flag(row, "isMeta")) continue;
      var stamp = Str(row, "timestamp");
      session.HarnessVersion ??= Str(row, "version");
      session.StartedAt ??= stamp;
      var message = row["message"];
      var blocks = Prop(message, "content") as JsonArray ?? [];
      if (Str(message, "content") is { } content) blocks.Add(new JsonObject { ["type"] = "text", ["text"] = content });
      if (Str(row, "type") == "user")
      {
        var typed = blocks.Where(b => Str(b, "type") == "text").Select(b => Str(b, "text")).Where(t => t != null && !PlatformText.IsMatch(t)).ToList();
        if (typed.Count == 0) continue;
        session.Add("user", string.Join("\n\n", typed).Trim(), stamp); current = null;
        continue;
      }
      current ??= session.Add("assistant", "", stamp);
      if (Str(message, "model") is { Length: > 0 } model && !model.StartsWith('<')) { current.Model ??= model; models.Add(model); }
      foreach (var block in blocks.OfType<JsonObject>())
      {
        if (Str(block, "type") == "text") { current.Append(Str(block, "text")?.Trim() ?? ""); continue; }
        if (Str(block, "type") != "tool_use" || block["input"] is not JsonObject input) continue;
        var path = Str(input, "file_path") ?? Str(input, "path");
        if (string.IsNullOrEmpty(path)) continue;
        switch (Str(block, "name"))
        {
          case "Write" when Str(input, "content") is { } file: current.Files.Add(new(path, "create", file)); break;
          case "Edit" when Str(input, "new_string") is { } edit: current.Files.Add(new(path, "edit", edit)); break;
          case "MultiEdit" when input["edits"] is JsonArray edits:
            foreach (var item in edits) if (Str(item, "new_string") is { } value) current.Files.Add(new(path, "edit", value));
            break;
        }
      }
    }
    session.Prune(); if (models.Count == 1) session.Model = models.Single();
  }
  static readonly Regex CodeHeader = Pattern(@"^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\d", RegexOptions.Multiline);
  static readonly Regex CodeUser = Pattern(@"^[❯>] \S", RegexOptions.Multiline);
  static readonly Regex CodeAssistant = Pattern(@"^[●⏺] \S", RegexOptions.Multiline);
  static readonly Regex VersionLine = Pattern(@"Claude Code v([\d.]+)");
  static readonly Regex Prefix = Pattern(@"^[\s▐▛█▜▝▘▀▄▌▗▖]+");
  static readonly Regex CodeCall = Pattern(@"^([A-Z][A-Za-z]*)\((.*)\)\s*$");
  static readonly Regex NumberedLine = Pattern(@"^\s{2,}(\d+) ?(.*)$");
  static readonly Regex Omitted = Pattern(@"…\s*\+?\d+ lines?|ctrl\+o to expand");
  static readonly Regex ListItem = Pattern(@"^(?:[-*•]|\d+\.) ");
  static bool CodeExport(string text) => CodeHeader.IsMatch(text[..Math.Min(600, text.Length)]) || CodeUser.IsMatch(text) && CodeAssistant.IsMatch(text);
  static string Unwrap(IEnumerable<string> lines)
  {
    List<string> paragraphs = [], body = [];
    bool list = false;
    void Flush()
    {
      if (body.Count > 0) paragraphs.Add(string.Join(list ? "\n" : " ", body));
      body.Clear(); list = false;
    }
    foreach (var raw in lines)
    {
      var line = raw.TrimEnd();
      if (line.Length == 0) { Flush(); continue; }
      if (ListItem.IsMatch(line)) { if (!list) Flush(); list = true; body.Add(line); }
      else if (list && char.IsWhiteSpace(line[0])) body[^1] += " " + line.Trim();
      else { if (list) Flush(); body.Add(line.Trim()); }
    }
    Flush(); return string.Join("\n\n", paragraphs);
  }
  static void CodeWrite(AgentTurn turn, Match call, List<string> lines)
  {
    var name = call.Groups[1].Value;
    if (name is not ("Write" or "Update" or "Edit" or "MultiEdit")) return;
    var create = name == "Write";
    bool kept = false, complete = true;
    List<string> content = [];
    foreach (var line in lines)
    {
      if (Omitted.IsMatch(line)) { complete = false; continue; }
      if (line.TrimStart().StartsWith('⎿')) continue;
      if (NumberedLine.Match(line) is { Success: true } part)
      {
        var value = part.Groups[2].Value.TrimEnd();
        kept = !value.Contains("No newline at end of file", StringComparison.Ordinal) && (create || value.StartsWith('+'));
        if (kept) content.Add(create ? value : value[1..]);
      }
      else if (kept) content[^1] += line.Trim();
    }
    turn.Files.Add(new(call.Groups[2].Value.Trim(), create ? "create" : "edit", string.Join('\n', content), complete && content.Count > 0));
  }
  static void ReadCodeExport(AgentSession session, string text)
  {
    var lines = Lines(text);
    if (VersionLine.Match(string.Join('\n', lines.Take(8))) is { Success: true } header) session.HarnessVersion = header.Groups[1].Value;
    var model = lines.Take(6).Select(l => Prefix.Replace(l, "")).FirstOrDefault(l => l.Contains(" · ", StringComparison.Ordinal) && !l.Contains("Claude Code v", StringComparison.Ordinal))?.Split(" · ")[0].Trim();
    if (!string.IsNullOrEmpty(model)) session.Model = model;
    AgentTurn? current = null;
    List<string> body = [];
    bool user = false;
    string? first = null;
    void Close()
    {
      if (first == null) return;
      var lines = user ? body.TakeWhile(l => !string.IsNullOrWhiteSpace(l)) : body;
      var prose = lines.Select(l => l.StartsWith("  ", StringComparison.Ordinal) ? l[2..] : l).Prepend(first);
      if (user)
      {
        session.Add("user", Unwrap(prose).Replace("\n\n", " ").Trim()); current = null;
      }
      else
      {
        current ??= session.Add("assistant", model: session.Model);
        if (CodeCall.Match(first) is { Success: true } call) CodeWrite(current, call, body);
        else current.Append(Unwrap(prose));
      }
      first = null; body.Clear();
    }
    foreach (var line in lines)
    {
      if (line.Length != 0 && line[0] is '❯' or '>' or '●' or '⏺')
      {
        Close(); user = line[0] is '❯' or '>'; first = line[(line.Length > 1 && line[1] == ' ' ? 2 : 1)..];
      }
      else if (line.StartsWith("✻ ", StringComparison.Ordinal)) Close();
      else if (first != null) body.Add(line);
    }
    Close(); session.Prune();
  }
}
