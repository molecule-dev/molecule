using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;

namespace Molecule.Core;

/// <summary>Attributes exact text overlap to the supplied transcripts. It does not infer authorship from writing style.</summary>
public sealed class TextOverlap : ITextProvenanceProvider
{
  public const int Shingle = 3;
  static readonly Regex Link = new(@"!?\[([^\]]*)\]\([^)]*\)", RegexOptions.NonBacktracking);
  static readonly Regex Url = new(@"https?://\S+", RegexOptions.NonBacktracking);
  public static string[] Words(string text)
  {
    var plain = Url.Replace(Link.Replace(text.Normalize(NormalizationForm.FormKC), "$1"), " ");
    var tokens = new List<string>();
    var token = new StringBuilder();
    void Flush() { if (token.Length != 0) { tokens.Add(token.ToString()); token.Clear(); } }
    // Unicode final sigma depends on the surrounding cased letters.
    plain = Regex.Replace(plain, @"(?<=[\p{Lu}\p{Ll}\p{Lt}])Σ(?![\p{Lu}\p{Ll}\p{Lt}])", "ς", RegexOptions.CultureInvariant);
    var lower = plain.Replace("İ", "i\u0307").ToLowerInvariant();
    foreach (var ch in lower.EnumerateRunes())
    {
      if (Rune.IsLetter(ch) || Rune.IsNumber(ch)) token.Append(ch.ToString());
      else Flush();
    }
    Flush();
    return tokens.ToArray();
  }
  public static IEnumerable<string> Shingles(string[] words, int size = Shingle)
  {
    if (size < 1) throw new ArgumentOutOfRangeException(nameof(size));
    for (int i = 0; i + size <= words.Length; i++) yield return string.Join(" ", words, i, size);
  }
  readonly record struct Source(int Session, int Turn);
  sealed class Index
  {
    public readonly Dictionary<string, HashSet<Source>> Assistant = [];
    public readonly HashSet<string> User = [];
    public readonly List<(string Phrase, Source Source)> AssistantTexts = [];
    public readonly List<string> UserTexts = [];
    public void Add(string text, Source source, bool user)
    {
      var words = Words(text);
      if (words.Length == 0) return;
      var phrase = " " + string.Join(' ', words) + " ";
      if (user) { UserTexts.Add(phrase); User.UnionWith(Shingles(words)); return; }
      AssistantTexts.Add((phrase, source));
      foreach (var key in Shingles(words))
      {
        if (!Assistant.TryGetValue(key, out var sources)) Assistant[key] = sources = [];
        sources.Add(source);
      }
    }
  }
  public JsonElement Attribute(JsonElement input)
  {
    var sessions = input.GetProperty("sessions");
    var minShare = input.TryGetProperty("options", out var opts) && opts.ValueKind == JsonValueKind.Object && opts.TryGetProperty("minAiShare", out var share) && share.ValueKind == JsonValueKind.Number ? share.GetDouble() : 0.5;
    var index = new Index();
    for (int s = 0; s < sessions.GetArrayLength(); s++)
    {
      var turns = sessions[s].GetProperty("turns");
      for (int t = 0; t < turns.GetArrayLength(); t++)
      {
        var turn = turns[t];
        var role = turn.GetProperty("role").GetString();
        index.Add(turn.GetProperty("text").GetString()!, new(s, t), role == "user");
        if (role == "assistant") foreach (var file in turn.GetProperty("files").EnumerateArray()) index.Add(file.GetProperty("text").GetString()!, new(s, t), false);
      }
    }
    JsonArray paragraphs = [];
    List<string> prompts = [];
    int total = 0, ai = 0;
    foreach (var paragraph in input.GetProperty("paragraphs").EnumerateArray())
    {
      var words = Words(paragraph.GetString()!);
      int n = words.Length, count = 0;
      total += n;
      Dictionary<Source, int> votes = [];
      void Vote(Source source) => votes[source] = votes.GetValueOrDefault(source) + 1;
      if (n is > 0 and < Shingle)
      {
        var phrase = " " + string.Join(' ', words) + " ";
        if (!index.UserTexts.Any(t => t.Contains(phrase, StringComparison.Ordinal))) foreach (var hit in index.AssistantTexts) if (hit.Phrase.Contains(phrase, StringComparison.Ordinal)) { count = n; Vote(hit.Source); }
      }
      else if (n >= Shingle)
      {
        bool[] assistant = new bool[n], user = new bool[n];
        int i = 0;
        foreach (var key in Shingles(words))
        {
          if (index.Assistant.TryGetValue(key, out var sources))
          {
            Array.Fill(assistant, true, i, Shingle);
            foreach (var source in sources) Vote(source);
          }
          if (index.User.Contains(key)) Array.Fill(user, true, i, Shingle);
          i++;
        }
        for (i = 0; i < n; i++) if (assistant[i] && !user[i]) count++;
      }
      var result = new JsonObject { ["index"] = paragraphs.Count, ["origin"] = "human", ["words"] = n, ["aiWords"] = count };
      paragraphs.Add(result);
      if (votes.Count == 0 || (double)count / n < minShare) continue;
      ai += n;
      var best = votes.MaxBy(v => (v.Value, v.Key.Session, v.Key.Turn)).Key;
      var session = sessions[best.Session];
      var turns = session.GetProperty("turns");
      result["origin"] = "ai";
      for (int j = best.Turn - 1; j >= 0; j--) if (turns[j].GetProperty("role").GetString() == "user")
      {
        var prompt = turns[j].GetProperty("text").GetString()!;
        result["prompt"] = prompt;
        if (prompt.Length > 0 && !prompts.Contains(prompt)) prompts.Add(prompt);
        break;
      }
      if (turns[best.Turn].TryGetProperty("model", out var model) && model.ValueKind != JsonValueKind.Null || session.TryGetProperty("model", out model)) result["model"] = model.GetString();
      result["source"] = new JsonObject { ["session"] = best.Session, ["turn"] = best.Turn };
    }
    return JsonSerializer.SerializeToElement(new { paragraphs, words = total, aiWords = ai, aiShare = total == 0 ? 0 : (double)ai / total, prompts });
  }
}
