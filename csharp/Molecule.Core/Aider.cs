using System.Text.RegularExpressions;
namespace Molecule.Core;

public sealed partial class TranscriptReader
{
  static readonly Regex AiderStart = Pattern(@"^# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*$");
  static readonly Regex AiderUser = Pattern(@"^#### (.*?) {2}$");
  static readonly Regex AiderTool = Pattern(@"^>(?: (.*?))? {2}$");
  static readonly Regex AiderModel = Pattern(@"^(?:Main model|Model): (\S+) with ");
  static readonly Regex AiderApplied = Pattern(@"^Applied edit to (.+)$");
  static readonly Regex AiderPath = Pattern(@"^[*`#\s]+|[*`:\s]+$");
  static void ReadAider(AgentSession session, string text)
  {
    HashSet<string> models = [];
    string? model = null;
    List<(string Kind, List<string> Body)> blocks = [];
    void Flush()
    {
      AgentTurn? assistant = null;
      List<string> applied = [];
      void Close()
      {
        if (assistant != null) foreach (var path in applied) assistant.Files.AddRange(AiderWrites(assistant.Text, path));
        applied.Clear(); assistant = null;
      }
      foreach (var (kind, body) in blocks)
      {
        var content = string.Join('\n', body).Trim();
        if (kind == "tool")
        {
          foreach (var line in body)
          {
            if (AiderModel.Match(line) is { Success: true } m) { model = m.Groups[1].Value; models.Add(model); }
            if (assistant != null && AiderApplied.Match(line) is { Success: true } a) applied.Add(a.Groups[1].Value.Trim());
          }
        }
        else if (content.Length > 0)
        {
          if (kind == "user")
          {
            if (content == "<blank>" || content.StartsWith('/')) continue;
            Close(); session.Add("user", content);
          }
          else
          {
            assistant ??= session.Add("assistant", model: model);
            assistant.Append(content);
          }
        }
      }
      Close(); blocks.Clear();
    }
    foreach (var line in Lines(text))
    {
      if (AiderStart.Match(line) is { Success: true } start)
      {
        Flush(); session.StartedAt ??= start.Groups[1].Value + "T" + start.Groups[2].Value;
        continue;
      }
      if (session.StartedAt == null) continue;
      var user = AiderUser.Match(line);
      var tool = AiderTool.Match(line);
      var kind = user.Success ? "user" : tool.Success ? "tool" : "assistant";
      if (blocks.Count == 0 || blocks[^1].Kind != kind) blocks.Add((kind, []));
      blocks[^1].Body.Add(user.Success ? user.Groups[1].Value : tool.Success ? tool.Groups[1].Value : line);
    }
    Flush(); if (models.Count == 1) session.Model = models.Single();
  }
  static IEnumerable<AgentFileWrite> AiderWrites(string text, string path)
  {
    var lines = text.Split('\n');
    bool found = false;
    for (int i = 0; i < lines.Length; i++)
    {
      if (lines[i].Trim() != "<<<<<<< SEARCH") continue;
      string file = "";
      for (int j = i - 1; j >= 0 && j >= i - 3; j--)
      {
        var line = lines[j].Trim();
        if (line.Length == 0 || line.StartsWith("```", StringComparison.Ordinal)) continue;
        file = AiderPath.Replace(line, ""); break;
      }
      bool edit = false;
      while (++i < lines.Length && lines[i].Trim() != "=======") edit |= lines[i].Trim().Length != 0;
      List<string> body = [];
      while (++i < lines.Length && lines[i].Trim() != ">>>>>>> REPLACE") body.Add(lines[i]);
      if (file.Length == 0 || file != path && !file.EndsWith("/" + path, StringComparison.Ordinal) && !path.EndsWith("/" + file, StringComparison.Ordinal)) continue;
      found = true;
      yield return new(path, edit ? "edit" : "create", string.Join('\n', body));
    }
    if (found) yield break;
    for (int i = 0; i + 1 < lines.Length; i++)
    {
      if (lines[i].Trim() != path || !lines[i + 1].Trim().StartsWith("```", StringComparison.Ordinal)) continue;
      var fence = new string('`', lines[i + 1].Trim().TakeWhile(c => c == '`').Count());
      yield return new(path, "create", string.Join('\n', lines.Skip(i + 2).TakeWhile(line => line.Trim() != fence)));
      yield break;
    }
    yield return new(path, "edit", "", false);
  }
}
