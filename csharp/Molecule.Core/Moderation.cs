using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Molecule.Core;

public sealed record ModerationPolicy(IReadOnlyDictionary<string, double> Thresholds, string Action, string? DefaultAction = null, string? OnError = null);
public sealed record ModerationScore(string Category, double Score);
public sealed record Classification(ModerationScore[] Scores, string Reasoning, Exception? Error = null);
public sealed record Decision(string Action, ModerationScore[] Scores, string Reasoning,
  [property: JsonPropertyName("matched_category")] string? MatchedCategory, bool Flagged,
  [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool Errored = false);
public interface IModerationAudit
{
  Task Create(string table, object row);
}
public sealed partial class AiPipelines
{
  public static readonly ModerationPolicy DefaultPolicy = new(new Dictionary<string, double>
  {
    ["hate"] = 0.7,
    ["harassment"] = 0.7,
    ["sexual"] = 0.85,
    ["self_harm"] = 0.6,
    ["violence"] = 0.8,
    ["illegal"] = 0.7,
    ["spam"] = 0.9,
    ["misinformation"] = 0.8,
    ["pii"] = 0.7
  }.AsReadOnly(), "flag", "allow", "flag");
  public async Task<Classification> Classify(string content, CancellationToken cancel = default)
  {
    var provider = chat.RequireProvider();
    static Classification Failed(string message) => new([], message, new InvalidOperationException(message));
    const string unavailable = "classifier failed to return a usable signal";
    const string malformed = "classifier returned malformed JSON";
    var request = new JsonObject { ["temperature"] = 0, ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = Fill(Template("CLASSIFY_PROMPT"), ("CONTENT", content)) }) };
    var raw = new System.Text.StringBuilder();
    try
    {
      await foreach (var evt in provider.ChatAsync(request, cancel).WithCancellation(cancel))
      {
        if (evt["type"]?.ToString() == "error") return Failed(unavailable);
        if (evt["type"]?.ToString() == "text") raw.Append(evt["content"]?.ToString());
      }
    }
    catch (Exception) when (!cancel.IsCancellationRequested) { return Failed(unavailable); }
    if (Parse(raw.ToString(), () => null) is not JsonObject result || result["scores"] is not JsonObject scores) return Failed(malformed);
    List<ModerationScore> entries = [];
    foreach (var (key, value) in scores)
    {
      if (!DefaultPolicy.Thresholds.ContainsKey(key) && key != "safe") return Failed("classifier returned invalid category scores");
      var score = ValidationMiddleware.Number(value);
      entries.Add(new(key, double.IsNaN(score) ? 0 : Math.Clamp(score, 0, 1)));
    }
    return new(entries.ToArray(), result["reasoning"] is JsonValue reason && reason.TryGetValue<string>(out var text) ? text : "");
  }
  public static Decision ApplyPolicy(ModerationScore[] scores, string reasoning, ModerationPolicy? policy = null)
  {
    policy ??= DefaultPolicy;
    string? matched = null;
    double max = 0;
    foreach (var item in scores)
    {
      if (!policy.Thresholds.TryGetValue(item.Category, out var threshold) || item.Score < threshold) continue;
      if (matched == null || item.Score - threshold > max) { matched = item.Category; max = item.Score - threshold; }
    }
    return new(matched != null ? policy.Action : policy.DefaultAction ?? "allow", scores, reasoning, matched, matched != null);
  }
  public async Task<Decision> Moderate(string content, ModerationPolicy? policy = null, string? ownerId = null, string? resourceType = null, string? resourceId = null, bool audit = true, CancellationToken cancel = default)
  {
    policy ??= DefaultPolicy;
    var result = await Classify(content, cancel);
    Decision decision;
    if (result.Error == null) decision = ApplyPolicy(result.Scores, result.Reasoning, policy);
    else
    {
      var configured = Environment.GetEnvironmentVariable("MODERATION_ON_ERROR")?.ToLowerInvariant();
      var action = policy.OnError ?? (configured is "allow" or "block" or "flag" ? configured : "flag");
      var state = action == "block" ? "BLOCKED" : action == "flag" ? "FLAGGED for review" : "ALLOWED un-moderated";
      registry?.GetLogger().Write(Severity.Error, $"[api-ai-moderation-pipeline] classifier failed; applying onError='{action}' (content {state}). Moderation is degraded until the classifier recovers.", new { error = result.Error.Message });
      decision = new(action, result.Scores, result.Reasoning, null, action != "allow", true);
    }
    if (audit)
    {
      try
      {
        var excerpt = Regex.Replace(content[..Math.Min(500, content.Length)], @"[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]", "");
        await Registry.Require<IModerationAudit>("moderation-audit").Create("moderation_audit_log", new
        {
          owner_id = ownerId,
          content_excerpt = excerpt,
          decision = decision.Action,
          matched_category = decision.MatchedCategory,
          scores = decision.Scores,
          reasoning = decision.Reasoning,
          resource_type = resourceType,
          resource_id = resourceId
        });
      }
      catch (Exception) when (!cancel.IsCancellationRequested) { registry?.GetLogger().Write(Severity.Warn, "[api-ai-moderation-pipeline] audit-log write to 'moderation_audit_log' failed; the moderation decision still stands but no audit row was recorded."); }
    }
    return decision;
  }
}
