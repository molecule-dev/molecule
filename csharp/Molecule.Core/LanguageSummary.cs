using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed partial class LanguageTasks
{
  static readonly HashSet<string> FunctionWords = new("a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then".Split(' '));
  public static int CountWords(string text) => Regex.Count(text, @"\S+");
  public static string CleanSummary(string raw)
  {
    var s = Regex.Replace(raw, @"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", RegexOptions.IgnoreCase, TimeSpan.FromSeconds(1));
    s = Regex.Replace(s, @"\s+", " ").Trim();
    s = Regex.Replace(s, @"^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-–—]\s*", "", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    s = Regex.Replace(s, """^(\*\*|__|["“'‘])+|(\*\*|__|["”'’])+$""", "");
    s = Regex.Replace(s, @"`([^`]*)`", "$1");
    s = Regex.Replace(s, @"\*\*([^*]+)\*\*", "$1");
    s = Regex.Replace(s, @"__([^_]+)__", "$1");
    s = Regex.Replace(s, @"(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)", "$1$2");
    s = Regex.Replace(s, @"\[([^\]]+)\]\([^)]*\)", "$1");
    return s.Replace("`", "").Trim();
  }
  static bool EndsSentence(string text) => Regex.IsMatch(text, """[.!?]["')\]”’]*$""");
  public static string FirstSentences(string text, int n)
  {
    List<string> list = [];
    foreach (var part in Regex.Split(text, """(?<=[.!?]["')\]”’]*)\s+(?=["'(“‘]?[A-Z0-9])"""))
    {
      if (!EndsSentence(part) || list.Count == n) break;
      list.Add(part);
    }
    return string.Join(" ", list);
  }
  public static bool MeetsCap(string text, int? maxWords = null)
  {
    if (!EndsSentence(text) || maxWords is not (null or 0) && CountWords(text) > maxWords) return false;
    var last = Regex.Split(Regex.Replace(text, """[.!?"')\]”’]+$""", ""), @"\s+").Last().ToLowerInvariant();
    return last != "" && !FunctionWords.Contains(last);
  }
  public async Task<JsonObject> Summarize(JsonObject input, CancellationToken cancel = default)
  {
    var ai = direct ?? Select(input["provider"]?.ToString() ?? aiProvider, "summarizing");
    var model = input["model"]?.ToString() ?? defaultModel;
    var format = input["format"]?.ToString();
    var cap = input["maxWords"]?.GetValue<int>();
    var sentences = input["sentences"]?.GetValue<int>() ?? (format == "tldr" ? 1 : 0);
    var focus = input["focus"]?.ToString();
    var messages = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = input["text"]!.DeepClone() });
    JsonObject? usage = null;
    async Task<string> Ask(string system, int? maxTokens = null)
    {
      var options = new JsonObject { ["messages"] = messages.DeepClone(), ["system"] = system, ["stream"] = false };
      if (model != null) options["model"] = model;
      if (maxTokens != null) options["maxTokens"] = maxTokens;
      var buffer = new StringBuilder();
      JsonObject? next = null;
      await foreach (var evt in ai.ChatAsync(options, cancel).WithCancellation(cancel))
      {
        if (evt["type"]?.ToString() == "text") buffer.Append(evt["content"]?.ToString());
        if (evt["type"]?.ToString() == "done") next = evt["usage"]?.DeepClone().AsObject();
        if (evt["type"]?.ToString() == "error") throw new GenerationException("AI summarization failed: " + evt["message"]);
      }
      if (usage == null) usage = next;
      else if (next != null) foreach (string key in new[] { "inputTokens", "outputTokens" }) usage[key] = ValidationMiddleware.Number(usage[key]) + ValidationMiddleware.Number(next[key]);
      return buffer.ToString();
    }
    JsonObject Result(string summary, bool? within = null, int? tries = null)
    {
      var result = new JsonObject { ["summary"] = summary };
      if (within.HasValue) { result["withinCap"] = within; result["attempts"] = tries; }
      if (usage != null) result["usage"] = usage;
      return result;
    }
    bool capped = cap is not (null or 0);
    if (!capped && sentences == 0)
    {
      var style = format switch { "bullets" => "a concise bulleted list", "tldr" => "a single-sentence TL;DR", _ => "a concise paragraph" };
      var prompt = $"You are an expert summarizer. Produce {style} summary of the user's text.";
      if (ValidationMiddleware.Number(input["maxLength"]) > 0) prompt += $"\nKeep it to roughly {input["maxLength"]} words max.";
      if (!string.IsNullOrEmpty(focus)) prompt += "\nFocus on: " + focus;
      prompt += "\nReturn only the summary, with no preamble, labels, or commentary.";
      return Result((await Ask(prompt)).Trim());
    }
    if (input["sentences"] == null) sentences = 1;
    var attempts = Math.Max(1, input["attempts"]?.GetValue<int>() ?? 3);
    var shape = sentences == 1 ? "one sentence" : $"at most {sentences} sentences";
    string target = capped ? $" of about {Math.Max(5, Math.Floor(cap!.Value * 0.7 + 0.5))} words (never more than {cap})" : "";
    var system = $"Summarize the user's text in {shape}{target}, stating what the text does or says.";
    if (!string.IsNullOrEmpty(focus)) system += "\nFocus on: " + focus;
    system += "\nReply with the summary only: no preamble, no label, no quotes, no markdown.";
    List<string> candidates = [];
    for (int i = 1; i <= attempts; i++)
    {
      var cleaned = CleanSummary(await Ask(system, Math.Max(2048, (cap ?? 60) * 16)));
      var kept = FirstSentences(cleaned, sentences);
      if (kept != "") candidates.Add(kept);
      if (MeetsCap(kept, cap)) return Result(kept, true, i);
      messages.Add(new JsonObject { ["role"] = "assistant", ["content"] = cleaned == "" ? "(no answer)" : cleaned });
      var length = capped ? $" of at most {cap} words" : "";
      var prompt = kept != "" ? $"That is {CountWords(kept)} words. Rewrite it as {shape}{length}, ending with a full stop. Reply with the summary only." : $"Reply with the summary only, as {shape}{length}.";
      messages.Add(new JsonObject { ["role"] = "user", ["content"] = prompt });
    }
    foreach (string candidate in candidates)
    {
      var first = FirstSentences(candidate, 1);
      if (MeetsCap(first, cap)) return Result(first, true, attempts);
    }
    if (candidates.Count == 0) throw new GenerationException($"The AI provider returned no usable summary after {attempts} attempts.");
    return Result(candidates.MinBy(CountWords)!, false, attempts);
  }
}
