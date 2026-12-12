using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record AgentFileWrite(string Path, string Kind, string Text, bool Complete = true);
public sealed class AgentTurn(string role, string text = "", string? timestamp = null, string? model = null)
{
  public string Role { get; } = role;
  public string Text { get; set; } = text;
  public string? Timestamp { get; set; } = timestamp;
  public string? Model { get; set; } = model;
  public List<AgentFileWrite> Files { get; } = [];
  public void Append(string content, string separator = "\n\n")
  {
    if (content.Length != 0) Text += Text.Length == 0 ? content : separator + content;
  }
}
public sealed class AgentSession(string format, string harness)
{
  public string Format { get; } = format;
  public string Harness { get; set; } = harness;
  public string? HarnessVersion { get; set; }
  public string? Model { get; set; }
  public string? StartedAt { get; set; }
  public List<AgentTurn> Turns { get; } = [];
  public AgentTurn Add(string role, string text = "", string? timestamp = null, string? model = null)
  {
    var turn = new AgentTurn(role, text, timestamp, model); Turns.Add(turn); return turn;
  }
  public void Prune() => Turns.RemoveAll(t => t.Role == "assistant" && t.Text.Length == 0 && t.Files.Count == 0);
}
public sealed partial class TranscriptReader : IAgentTranscriptProvider
{
  static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  static readonly Dictionary<string, string> Labels = new()
  {
    ["claude-code"] = "Claude Code",
    ["codex"] = "Codex CLI",
    ["molecule-ide"] = "Molecule IDE",
    ["gemini-cli"] = "Gemini CLI",
    ["cline"] = "Cline / Roo Code",
    ["opencode"] = "OpenCode",
    ["pi"] = "Pi",
    ["copilot-chat"] = "GitHub Copilot Chat",
    ["cursor"] = "Cursor",
    ["aider"] = "Aider",
    ["markdown-chat"] = "Markdown chat"
  };
  static string? Str(JsonNode? n, string key) => n is JsonObject obj && obj[key]?.GetValueKind() == JsonValueKind.String ? obj[key]!.GetValue<string>() : null;
  static JsonNode? Parse(string? text)
  {
    if (string.IsNullOrWhiteSpace(text)) return null;
    try { return JsonNode.Parse(text); } catch (JsonException) { return null; }
  }
  static string[] Lines(string text) => text.ReplaceLineEndings("\n").Split('\n');
  static Regex Pattern(string pattern, RegexOptions flags = RegexOptions.None) => new(pattern, RegexOptions.CultureInvariant | flags, TimeSpan.FromSeconds(2));
  readonly TranscriptReader[] readers = [];
  public string Format { get; }
  public string Label { get; }
  public TranscriptReader(string format)
  {
    Format = format;
    if (format == "autodetect")
    {
      readers = Labels.Keys.Select(name => new TranscriptReader(name)).ToArray();
      Label = string.Join(", ", readers.Select(r => r.Label));
    }
    else Label = Labels.TryGetValue(format, out var label) ? label : throw new ArgumentException("Unknown transcript reader " + format);
  }
  public TranscriptReader(IEnumerable<TranscriptReader> formats)
  {
    Format = "autodetect";
    readers = formats.ToArray();
    Label = string.Join(", ", readers.Select(r => r.Label));
  }
  public bool Detect(JsonElement input) => Detect(input.GetProperty("text").GetString()!);
  public JsonElement Read(JsonElement input) => JsonSerializer.SerializeToElement(Read(input.GetProperty("text").GetString()!, input.TryGetProperty("fileName", out var file) ? file.GetString() : null), Options);
  public bool Detect(string text) => Format switch
  {
    "autodetect" => readers.Any(r => r.Detect(text)),
    "codex" => Rollout(text) || CodexExport(text),
    "copilot-chat" => Copilot(text) != null,
    "cline" => Cline(text) != null,
    "opencode" => OpenCode(text) != null,
    "pi" => PiHeader(text) != null,
    "gemini-cli" => Gemini(text),
    "claude-code" => CodeLog(text) || CodeExport(text),
    "cursor" => CursorHeader(text) != null,
    "markdown-chat" => ChatStyle(text) != null,
    "molecule-ide" => Conversation(text) != null,
    "aider" => Lines(text).Any(line => AiderStart.IsMatch(line)),
    _ => false
  };
  public AgentSession Read(string text, string? fileName = null)
  {
    var suffix = string.IsNullOrEmpty(fileName) ? "" : " (" + fileName + ")";
    if (Format == "autodetect") return readers.FirstOrDefault(r => r.Detect(text))?.Read(text, fileName) ?? throw new FormatException($"No transcript reader recognizes {fileName ?? "this file"}. Readers tried: {Label}.");
    var session = new AgentSession(Format, Label);
    switch (Format)
    {
      case "codex":
        if (Rollout(text)) ReadRollout(session, text); else if (CodexExport(text)) ReadCodexExport(session, text); else throw new FormatException($"Not a Codex CLI transcript{suffix}: expected a rollout .jsonl or a Markdown export."); break;
      case "copilot-chat":
        ReadCopilot(session, text, suffix); break;
      case "cline":
        ReadCline(session, text, suffix); break;
      case "opencode":
        ReadOpenCode(session, text, suffix); break;
      case "pi":
        ReadPi(session, text, suffix); break;
      case "gemini-cli":
        ReadGemini(session, text, suffix); break;
      case "claude-code":
        if (CodeLog(text)) ReadCodeLog(session, text); else if (CodeExport(text)) ReadCodeExport(session, text); else throw new FormatException($"Not a Claude Code transcript{suffix}: expected a session .jsonl or a /export text."); break;
      case "cursor":
        var header = CursorHeader(text) ?? throw new FormatException($"Not a Cursor transcript{suffix}: expected a Cursor \"Export Chat\" Markdown file.");
        if (header.Groups[1].Success) session.HarnessVersion = header.Groups[1].Value;
        ReadChat(session, text, CursorMarker);
        break;
      case "markdown-chat":
        var style = ChatStyle(text) ?? throw new FormatException($"Not a Markdown chat{suffix}: expected User and Assistant speaker markers (`## User`, `**User:**` or `User:`).");
        ReadChat(session, text, style);
        break;
      case "molecule-ide": ReadIde(session, text); break;
      case "aider":
        if (!Detect(text)) throw new FormatException($"Not an Aider transcript{suffix}: expected a .aider.chat.history.md file.");
        ReadAider(session, text); break;
      default: throw new NotSupportedException(Format);
    }
    return session;
  }
  static readonly Regex CursorExport = Pattern(@"^_Exported on .+ from Cursor(?: \(([^)]+)\))?_\s*$");
  static readonly Regex CursorMarker = Pattern(@"^\*\*(User|Cursor)\*\*\s*$");
  static Match? CursorHeader(string text)
  {
    var lines = Lines(text).Where(l => !string.IsNullOrWhiteSpace(l)).ToArray();
    return lines.Length > 2 && lines[0].StartsWith("# ", StringComparison.Ordinal) && CursorExport.Match(lines[1]) is { Success: true } header && lines.Any(l => CursorMarker.IsMatch(l)) ? header : null;
  }
  const string Names = "(user|human|you|me|assistant|ai|bot|model|agent|claude|chatgpt|gpt|gemini|copilot|cursor)";
  static readonly Regex[] ChatMarkers = [Pattern(@"^#{1,4}\s+" + Names + @"\s*:?\s*$", RegexOptions.IgnoreCase), Pattern(@"^\*\*" + Names + @"(?::\*\*|\*\*:?)\s*(.*)$", RegexOptions.IgnoreCase), Pattern("^" + Names + @":\s*(.*)$", RegexOptions.IgnoreCase)];
  static readonly Regex Fence = Pattern(@"^\s*(`{3,}|~{3,})");
  static readonly Regex Separator = Pattern(@"\n+-{3,}\s*$");
  static IEnumerable<(string Line, bool Fenced)> ChatLines(string text)
  {
    char? fence = null;
    foreach (var line in Lines(text))
    {
      var match = Fence.Match(line);
      var fenced = fence != null || match.Success;
      if (match.Success)
      {
        var marker = match.Groups[1].Value[0];
        if (fence == null) fence = marker; else if (marker == fence) fence = null;
      }
      yield return (line, fenced);
    }
  }
  static string Role(Match m) => m.Groups[1].Value.ToLowerInvariant() is "user" or "human" or "you" or "me" ? "user" : "assistant";
  static Regex? ChatStyle(string text)
  {
    Regex? style = null;
    string? first = null;
    foreach (var (line, fenced) in ChatLines(text))
    {
      if (fenced) continue;
      style ??= ChatMarkers.FirstOrDefault(pattern => pattern.IsMatch(line));
      if (style?.Match(line) is not { Success: true } match) continue;
      first ??= Role(match);
      if (first != Role(match)) return style;
    }
    return null;
  }
  static void ReadChat(AgentSession session, string text, Regex style)
  {
    var cursor = style == CursorMarker;
    string? role = null;
    List<string> body = [];
    void Close()
    {
      if (role == null) return;
      if (cursor)
      {
        while (body.Count > 0 && string.IsNullOrWhiteSpace(body[^1])) body.RemoveAt(body.Count - 1);
        if (body.Count > 0 && body[^1].Trim() == "---") body.RemoveAt(body.Count - 1);
      }
      var content = string.Join('\n', body).Trim();
      body.Clear();
      if (content.Length == 0) return;
      if (session.Turns.LastOrDefault() is { } last && last.Role == role) last.Append(content);
      else session.Add(role, content);
    }
    foreach (var (line, fenced) in ChatLines(text))
    {
      if ((cursor || !fenced) && style.Match(line) is { Success: true } marker)
      {
        Close(); role = Role(marker);
        if (marker.Groups[2].Value.Trim() is { Length: > 0 } rest) body.Add(rest);
      }
      else if (role != null) body.Add(line);
    }
    Close();
    if (!cursor) foreach (var turn in session.Turns) turn.Text = Separator.Replace(turn.Text, "").Trim();
  }
  static JsonObject? Conversation(string text)
  {
    var parsed = Parse(text);
    var data = parsed is JsonArray array ? new JsonObject { ["messages"] = array } : parsed as JsonObject;
    if (data?["messages"] is not JsonArray { Count: > 0 } rows || rows.Any(m => Str(m, "role") == null)) return null;
    return data.ContainsKey("projectId") || data.ContainsKey("aiContext") || rows.Any(m => m!["blocks"] is JsonArray || m["toolCalls"] is JsonArray calls && calls.Any(t => Str(t, "name") is { Length: > 0 } && t!["input"] != null)) ? data : null;
  }
  static readonly Regex Elided = Pattern(@"^\[elided [0-9]+ chars; the file is on disk\]$");
  static void ReadIde(AgentSession session, string text)
  {
    var data = Conversation(text) ?? throw new FormatException("Not a Molecule IDE conversation: expected { messages: [...] } with tool calls.");
    var rows = data["messages"]!.AsArray();
    session.StartedAt = Str(data, "createdAt") ?? Str(rows[0], "timestamp");
    HashSet<string> models = [];
    AgentTurn? current = null;
    foreach (var m in rows)
    {
      var content = Str(m, "content")?.Trim() ?? "";
      var timestamp = Str(m, "timestamp");
      if (Str(m, "role") == "user")
      {
        if (m!["hidden"]?.GetValueKind() == JsonValueKind.True || content.Length == 0 || content.StartsWith("[auto-continue]", StringComparison.Ordinal) || content.StartsWith("[project-context]", StringComparison.Ordinal)) continue;
        current = null; session.Add("user", content, timestamp);
      }
      else if (Str(m, "role") == "assistant")
      {
        var model = Str(m, "model");
        current ??= session.Add("assistant", "", timestamp, model);
        if (!string.IsNullOrEmpty(model)) { current.Model ??= model; models.Add(model); }
        current.Append(content);
        if (m!["toolCalls"] is not JsonArray calls) continue;
        foreach (var call in calls.OfType<JsonObject>())
        {
          if (call["input"] is not JsonObject input || Str(input, "path") is not { Length: > 0 } path) continue;
          if (Str(call, "name") == "write_file" && Str(input, "content") is { } value)
          {
            var missing = Elided.IsMatch(value);
            current.Files.Add(new(path, "create", missing ? "" : value, !missing));
          }
          else if (Str(call, "name") == "edit_file")
          {
            IEnumerable<JsonNode?> edits = input["replacements"] as JsonArray ?? (IEnumerable<JsonNode?>)[input];
            foreach (var edit in edits) if (Str(edit, "new_string") is { } replacement) current.Files.Add(new(path, "edit", replacement));
          }
        }
      }
    }
    if (models.Count == 1) session.Model = models.Single();
    session.Prune();
  }
}
