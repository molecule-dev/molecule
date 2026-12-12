using System.Text;
using System.Text.RegularExpressions;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Utilities;

public sealed record TextMatch(bool CaseInsensitive = true, bool Trim = true, bool CollapseWhitespace = true, bool AccentFold = true, int MaxEditDistance = 0);
public sealed record GradedAnswer(bool IsCorrect, double Fraction, string Explanation);
public sealed record GradeResult([property: JsonPropertyName("is_correct")] bool IsCorrect, [property: JsonPropertyName("points_earned")] double PointsEarned, string Explanation);
public static class Quiz
{
  private static readonly GradedAnswer Full = new(true, 1, "correct");
  private static readonly GradedAnswer Zero = new(false, 0, "incorrect");
  public static string NormalizeText(string text, TextMatch? options = null)
  {
    var match = options ?? new();
    if (match.Trim) text = Regex.Replace(text, @"^[\s\uFEFF]+|[\s\uFEFF]+$", "");
    if (match.CollapseWhitespace) text = Regex.Replace(text, @"[\s\uFEFF]+", " ");
    if (match.CaseInsensitive) text = text.Replace("İ", "i\u0307").ToLowerInvariant();
    if (match.AccentFold) text = Regex.Replace(text.Normalize(NormalizationForm.FormD), @"[\u0300-\u036f]", "");
    return text;
  }
  public static int EditDistance(string a, string b)
  {
    if (a == b) return 0;
    if (a.Length < b.Length) (a, b) = (b, a);
    var prev = Enumerable.Range(0, b.Length + 1).ToArray();
    var next = new int[b.Length + 1];
    for (int i = 1; i <= a.Length; i++)
    {
      next[0] = i;
      for (int j = 1; j <= b.Length; j++) next[j] = Math.Min(Math.Min(prev[j], next[j - 1]) + 1, prev[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1));
      (prev, next) = (next, prev);
    }
    return prev[b.Length];
  }
  public static double ComputeSpeedFactor(double? elapsed, double? limit, double maxFactor)
  {
    if (!elapsed.HasValue || !limit.HasValue || !double.IsFinite(elapsed.Value) || !double.IsFinite(limit.Value) || limit <= 0 || maxFactor <= 0) return 1;
    return 1 + maxFactor * Math.Max(0, 1 - Math.Max(0, elapsed.Value) / limit.Value);
  }
  private static GradedAnswer Fraction(double value, bool partial) => value >= 1 ? Full : !partial || value <= 0 ? Zero : new(false, value, "partial");
  public static GradedAnswer GradeMultiChoice(IEnumerable<int> correctIndices, int count, IEnumerable<double> submitted, bool partial = false)
  {
    var correct = correctIndices.ToHashSet();
    var given = submitted.Where(i => double.IsInteger(i) && i >= 0 && i < count).Select(i => (int)i).ToHashSet();
    if (correct.SetEquals(given)) return Full;
    int hits = given.Count(correct.Contains);
    return Fraction((double)hits / Math.Max(correct.Count, 1) - (double)(given.Count - hits) / Math.Max(count - correct.Count, 1), partial);
  }
  public static GradedAnswer GradeTrueFalse(bool correct, bool answer) => correct == answer ? Full : Zero;
  public static GradedAnswer GradeNumeric(double correct, double? answer, double tolerance = 0) => answer == null || !double.IsFinite(answer.Value) ? new(false, 0, "numeric.invalid") : Math.Abs(answer.Value - correct) <= tolerance ? Full : new(false, 0, "numeric.outOfTolerance");
  public static GradedAnswer GradeTypeAnswer(string[] accepted, string answer, TextMatch? match = null)
  {
    var normalized = NormalizeText(answer, match);
    if (normalized == "") return Zero;
    var candidates = accepted.Select(x => NormalizeText(x, match)).ToArray();
    if (candidates.Contains(normalized)) return Full;
    return match?.MaxEditDistance > 0 && candidates.Any(x => EditDistance(x, normalized) <= match.MaxEditDistance) ? new(true, 1, "correct.fuzzy") : Zero;
  }
  public static GradedAnswer GradeFillBlank(string[][] blanks, string[] answers, TextMatch? match = null, bool partial = true)
  {
    if (blanks.Length == 0) return Full;
    int correct = 0;
    for (int i = 0; i < blanks.Length; i++)
    {
      var answer = NormalizeText(answers.ElementAtOrDefault(i) ?? "", match);
      if (answer != "" && blanks[i].Any(candidate => NormalizeText(candidate, match) == answer)) correct++;
    }
    return Fraction((double)correct / blanks.Length, partial);
  }
  public static GradedAnswer GradeMatching(Dictionary<string, string> pairs, Dictionary<string, string>? answers, bool partial = true) =>
    pairs.Count == 0 ? Full : Fraction((double)pairs.Count(pair => answers?.GetValueOrDefault(pair.Key) == pair.Value) / pairs.Count, partial);
  public static GradeResult GradeAnswer(JsonObject question, JsonNode? answer, JsonObject? options = null)
  {
    var p = question["payload"]!.AsObject();
    var partial = p["allowPartial"]?.GetValue<bool>();
    var match = p["match"]?.Deserialize<TextMatch>(JsonSerializerOptions.Web);
    var kind = question["kind"]!.ToString();
    var grade = kind switch
    {
      "true-false" => GradeTrueFalse(p["correct"]!.GetValue<bool>(), answer!.GetValue<bool>()),
      "multi-choice" => GradeMultiChoice(p["correctIndices"]!.Deserialize<int[]>()!, p["optionCount"]!.GetValue<int>(), answer!.Deserialize<double[]>()!, partial ?? false),
      "numeric" => GradeNumeric(p["correct"]!.Deserialize<double>(), answer?.GetValueKind() == JsonValueKind.Number ? answer.Deserialize<double>() : null, p["tolerance"]?.Deserialize<double>() ?? 0),
      "type-answer" => GradeTypeAnswer(p["acceptedAnswers"]!.Deserialize<string[]>()!, answer?.ToString() ?? "", match),
      "fill-blank" => GradeFillBlank(p["blanks"]!.AsArray().Select(blank => blank!["acceptedAnswers"]!.Deserialize<string[]>()!).ToArray(), answer!.Deserialize<string[]>()!, match, partial ?? true),
      "matching" => GradeMatching(p["pairs"]!.Deserialize<Dictionary<string, string>>()!, answer?.Deserialize<Dictionary<string, string>>(), partial ?? true),
      _ => throw new ArgumentException($"Unsupported question kind: {kind}")
    };
    var speed = grade.Fraction > 0 ? ComputeSpeedFactor(options?["elapsedMs"]?.Deserialize<double>(), question["timeLimitMs"]?.Deserialize<double>(), options?["speedBonusMaxFactor"]?.Deserialize<double>() ?? 0.5) : 1;
    return new(grade.IsCorrect, (question["points"]?.Deserialize<double>() ?? 1) * grade.Fraction * speed, grade.Explanation);
  }
  private static bool Shape(JsonNode? n, string fields) => n is JsonObject obj && obj.All(pair => fields.Split(' ').Contains(pair.Key));
  private static bool Optional(JsonObject obj, string key, Func<JsonNode?, bool> check) => !obj.ContainsKey(key) || check(obj[key]);
  private static bool Boolean(JsonNode? n) => n?.GetValueKind() is JsonValueKind.True or JsonValueKind.False;
  private static bool Text(JsonNode? n) => n?.GetValueKind() == JsonValueKind.String;
  private static bool Number(JsonNode? n) => n?.GetValueKind() == JsonValueKind.Number && double.IsFinite(n.Deserialize<double>());
  private static bool Nonnegative(JsonNode? n) => Number(n) && n!.Deserialize<double>() >= 0;
  private static bool Index(JsonNode? n) => Nonnegative(n) && double.IsInteger(n!.Deserialize<double>()) && n.Deserialize<double>() <= 9007199254740991;
  private static bool Answers(JsonNode? n) => n is JsonArray a && a.Count > 0 && a.All(Text);
  public static bool ValidMatch(JsonNode? n, bool fuzzy = false) => n is JsonObject obj && obj.All(pair => pair.Key switch
  {
    "caseInsensitive" or "trim" or "collapseWhitespace" or "accentFold" => Boolean(pair.Value),
    "maxEditDistance" => fuzzy && Index(pair.Value),
    _ => false
  });
  public static bool ValidPayload(string kind, JsonNode? node)
  {
    if (node is not JsonObject p || !Optional(p, "allowPartial", Boolean)) return false;
    return kind switch
    {
      "true-false" => Shape(p, "correct") && Boolean(p["correct"]),
      "multi-choice" => Shape(p, "correctIndices optionCount allowPartial") && p["correctIndices"] is JsonArray a && a.All(Index) && Index(p["optionCount"]) && p["optionCount"]!.Deserialize<double>() > 0,
      "type-answer" => Shape(p, "acceptedAnswers match") && Answers(p["acceptedAnswers"]) && Optional(p, "match", m => ValidMatch(m, true)),
      "fill-blank" => Shape(p, "blanks match allowPartial") && p["blanks"] is JsonArray b && b.Count > 0 && b.All(blank => Shape(blank, "acceptedAnswers") && Answers(blank!["acceptedAnswers"])) && Optional(p, "match", m => ValidMatch(m)),
      "numeric" => Shape(p, "correct tolerance") && Number(p["correct"]) && Optional(p, "tolerance", Nonnegative),
      "matching" => Shape(p, "pairs allowPartial") && p["pairs"] is JsonObject pairs && pairs.All(pair => Text(pair.Value)),
      _ => false
    };
  }
  public static bool ValidQuestion(JsonNode? n) => n is JsonObject q && Shape(q, "kind payload id points timeLimitMs") && Optional(q, "id", Text) && Optional(q, "points", Nonnegative) && Optional(q, "timeLimitMs", Nonnegative) && ValidPayload(q["kind"]?.ToString() ?? "", q["payload"]);
  public static bool ValidOptions(JsonNode? n) => n is JsonObject o && Shape(o, "elapsedMs speedBonusMaxFactor") && o.All(pair => Nonnegative(pair.Value));
  public static bool ValidResult(JsonNode? n) => n is JsonObject r && Shape(r, "is_correct points_earned explanation") && Boolean(r["is_correct"]) && Nonnegative(r["points_earned"]) && Optional(r, "explanation", Text);
}
