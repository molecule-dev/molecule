using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
namespace Molecule.Core;

public sealed partial class TranscriptReader
{
  static string FirstLine(string text) => text.Split('\n').FirstOrDefault(l => !string.IsNullOrWhiteSpace(l)) ?? "";
  static IEnumerable<JsonObject> Objects(string text) => text.Split('\n').Where(l => l.TrimStart().StartsWith('{')).Select(Parse).OfType<JsonObject>();
  static bool Rollout(string text) => Str(Parse(FirstLine(text)), "type") == "session_meta";
  static readonly Regex CodexRole = Pattern(@"^## (User|Assistant|Activity)\s*$");
  static bool CodexExport(string text) => FirstLine(text).TrimEnd() == "# Codex conversation" && Lines(text).Any(line => line.TrimEnd() is "## User" or "## Assistant");
  static readonly Regex Injected = Pattern(@"^\s*<([a-z_][a-z0-9_]*)\b[^>]*>[\s\S]*</\1>\s*$", RegexOptions.IgnoreCase);
  static readonly Regex Patch = Pattern(@"\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch");
  static readonly Regex QuotedPatch = Pattern(@"""(?:[^""\\]|\\.)*?\*\*\* Begin Patch(?:[^""\\]|\\.)*?""");
  static readonly Regex ActivityMarker = Pattern(@"^(Add|Update(?: \{[^}]*\})?): (.+)$");
  static readonly Regex ActivityClose = Pattern(@"^(Delete(?: \{[^}]*\})?: |file changes: )");
  static readonly Regex PatchMarker = Pattern(@"^\*\*\* (Add|Update) File: (.+)$");
  public static IEnumerable<string> FindPatches(string input)
  {
    bool found = false;
    foreach (Match quoted in QuotedPatch.Matches(input))
    {
      if (Parse(quoted.Value)?.GetValue<string>() is not { } unquoted) continue;
      foreach (Match m in Patch.Matches(unquoted)) { found = true; yield return m.Value; }
    }
    if (!found) foreach (Match m in Patch.Matches(input)) yield return m.Value;
  }
  public static List<AgentFileWrite> WritesOfPatch(string patch) => CodexWrites(patch.Split('\n'), false);
  static List<AgentFileWrite> CodexWrites(IEnumerable<string> lines, bool activity, bool openCode = false)
  {
    List<AgentFileWrite> files = [];
    List<string> body = [];
    string? path = null;
    bool add = false;
    void Close()
    {
      if (path == null) return;
      if (activity) while (body.Count > 0 && string.IsNullOrWhiteSpace(body[^1])) body.RemoveAt(body.Count - 1);
      files.Add(new(path, add ? "create" : "edit", string.Join('\n', body)));
      path = null; body.Clear();
    }
    foreach (var raw in lines)
    {
      var line = activity && raw.StartsWith("    ", StringComparison.Ordinal) ? raw[4..] : raw;
      var marker = (activity ? ActivityMarker : PatchMarker).Match(line);
      if (marker.Success)
      {
        Close(); add = marker.Groups[1].Value == "Add"; path = marker.Groups[2].Value.Trim();
      }
      else if (activity ? ActivityClose.IsMatch(line) : openCode ? line.StartsWith("*** ", StringComparison.Ordinal) : line.StartsWith("***", StringComparison.Ordinal) && !line.StartsWith("*** Move to:", StringComparison.Ordinal)) Close();
      else if (path != null)
      {
        if (activity && add) body.Add(line.TrimEnd());
        else if (line.StartsWith('+') && (!activity || !line.StartsWith("+++", StringComparison.Ordinal))) body.Add(activity ? line[1..].TrimEnd() : line[1..]);
      }
    }
    Close(); return files;
  }
  static void ReadCodexExport(AgentSession session, string text)
  {
    AgentTurn? current = null;
    string? role = null;
    List<string> lines = [];
    void Close()
    {
      if (role == null) return;
      var body = string.Join('\n', lines).Trim();
      if (role == "User")
      {
        if (body.Length > 0) session.Add("user", body);
        current = null;
      }
      else
      {
        current ??= session.Add("assistant");
        if (role == "Activity") current.Files.AddRange(CodexWrites(lines, true));
        else current.Append(body);
      }
      lines.Clear();
    }
    foreach (var line in Lines(text))
    {
      if (CodexRole.Match(line) is { Success: true } marker)
      {
        Close(); role = marker.Groups[1].Value;
      }
      else if (role != null) lines.Add(line);
    }
    Close(); session.Prune();
  }
  static void ReadRollout(AgentSession session, string text)
  {
    HashSet<string> models = [];
    string? model = null;
    AgentTurn? turn = null;
    foreach (var entry in Objects(text))
    {
      var payload = entry["payload"] as JsonObject ?? new();
      var timestamp = Str(entry, "timestamp");
      var category = Str(entry, "type");
      var type = Str(payload, "type");
      if (category == "session_meta")
      {
        session.HarnessVersion = Str(payload, "cli_version");
        session.StartedAt = Str(payload, "timestamp") ?? timestamp;
      }
      else if (category == "turn_context" && Str(payload, "model") is { Length: > 0 } name)
      {
        model = name; models.Add(name);
      }
      else if (category == "response_item" && type == "message")
      {
        var content = payload["content"] as JsonArray ?? [];
        if (Str(payload, "role") == "user")
        {
          var typed = content.Where(c => Str(c, "type") == "input_text").Select(c => Str(c, "text")).Where(t => !string.IsNullOrEmpty(t) && !Injected.IsMatch(t)).Select(t => t!.Trim()).ToArray();
          if (typed.Length == 0) continue;
          turn = null;
          session.Add("user", string.Join("\n\n", typed), timestamp);
        }
        else if (Str(payload, "role") == "assistant")
        {
          foreach (var c in content) if (Str(c, "type") == "output_text" && Str(c, "text")?.Trim() is { Length: > 0 } message)
          {
            turn ??= session.Add("assistant", "", timestamp, model);
            turn.Append(message);
          }
        }
      }
      else if (category == "response_item" && type?.EndsWith("call", StringComparison.Ordinal) == true)
      {
        foreach (var file in FindPatches(Str(payload, "input") ?? Str(payload, "arguments") ?? "").SelectMany(WritesOfPatch))
        {
          turn ??= session.Add("assistant", "", timestamp, model);
          turn.Files.Add(file);
        }
      }
    }
    if (models.Count == 1) session.Model = models.Single();
  }
}
