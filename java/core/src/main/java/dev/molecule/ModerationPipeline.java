package dev.molecule;

import static dev.molecule.AiStructured.*;

import com.fasterxml.jackson.annotation.*;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.*;

public final class ModerationPipeline {
  public record Policy(
      Map<String, Double> thresholds, String action, String defaultAction, String onError) {}

  public record Score(String category, Number score) {}

  public record Classification(List<Score> scores, String reasoning, Exception error) {}

  public record Decision(
      String action,
      List<Score> scores,
      String reasoning,
      @JsonProperty("matched_category") String matchedCategory,
      boolean flagged,
      @JsonInclude(JsonInclude.Include.NON_NULL) Boolean errored) {}

  public record Resource(String type, String id) {}

  public record Options(
      String content, Policy policy, String ownerId, Resource resource, Boolean audit) {}

  public interface AuditStore {
    void create(String table, Map<String, Object> fields) throws Exception;
  }

  public static final Policy DEFAULT_POLICY =
      new Policy(
          Map.of(
              "hate",
              0.7,
              "harassment",
              0.7,
              "sexual",
              0.85,
              "self_harm",
              0.6,
              "violence",
              0.8,
              "illegal",
              0.7,
              "spam",
              0.9,
              "misinformation",
              0.8,
              "pii",
              0.7),
          "flag",
          "allow",
          "flag");
  private final BondRegistry registry;
  private final Ai ai;

  public ModerationPipeline(BondRegistry registry) {
    this.registry = registry;
    ai = new Ai(registry);
  }

  private static Classification failure(String reason) {
    return new Classification(List.of(), reason, new IllegalStateException(reason));
  }

  private static Number score(JsonNode input) {
    double value = input.asDouble(0);
    if (input.isArray() && input.size() == 1) value = input.get(0).asDouble(0);
    if (Double.isNaN(value) || value <= 0) return 0;
    if (value >= 1) return 1;
    return value;
  }

  public Classification classify(String content) {
    var provider = ai.requireProvider();
    String raw;
    try {
      raw =
          chat(
              provider,
              PROMPTS.required("CLASSIFY_PROMPT").asText().replace("{{CONTENT}}", content),
              null,
              0,
              true);
    } catch (java.io.IOException | RuntimeException failure) {
      return failure("classifier failed to return a usable signal");
    }
    var result = parse(raw);
    if (result == null || !result.path("scores").isObject())
      return failure("classifier returned malformed JSON");
    var scores = new ArrayList<Score>();
    for (var field : result.get("scores").properties()) {
      var category = field.getKey();
      if (!category.equals("safe") && !DEFAULT_POLICY.thresholds().containsKey(category))
        return failure("classifier returned invalid category scores");
      scores.add(new Score(category, score(field.getValue())));
    }
    return new Classification(
        List.copyOf(scores),
        result.path("reasoning").isTextual() ? result.get("reasoning").asText() : "",
        null);
  }

  public static Decision applyPolicy(List<Score> scores, String reasoning, Policy policy) {
    if (policy == null) policy = DEFAULT_POLICY;
    String matched = null;
    double over = 0;
    for (var score : scores) {
      var threshold = policy.thresholds().get(score.category());
      if (threshold == null) continue;
      var difference = score.score().doubleValue() - threshold;
      if (difference >= 0 && (matched == null || difference > over)) {
        matched = score.category();
        over = difference;
      }
    }
    return new Decision(
        matched == null
            ? Objects.requireNonNullElse(policy.defaultAction(), "allow")
            : policy.action(),
        scores,
        reasoning,
        matched,
        matched != null,
        null);
  }

  public Decision moderate(Options opts) {
    var policy = Objects.requireNonNullElse(opts.policy(), DEFAULT_POLICY);
    var result = classify(opts.content());
    Decision decision;
    var logger = registry.getLogger();
    if (result.error() != null) {
      var action = policy.onError();
      if (action == null)
        action =
            Objects.requireNonNullElse(System.getenv("MODERATION_ON_ERROR"), "flag")
                .toLowerCase(Locale.ROOT);
      if (!Set.of("block", "allow", "flag").contains(action)) action = "flag";
      var outcome =
          switch (action) {
            case "block" -> "BLOCKED";
            case "allow" -> "ALLOWED un-moderated";
            default -> "FLAGGED for review";
          };
      logger.error(
          "[api-ai-moderation-pipeline] classifier failed; applying onError='"
              + action
              + "' (content "
              + outcome
              + "). Moderation is degraded until the classifier recovers.",
          Map.of("error", result.error()));
      decision =
          new Decision(
              action, result.scores(), result.reasoning(), null, !action.equals("allow"), true);
    } else decision = applyPolicy(result.scores(), result.reasoning(), policy);
    if (!Boolean.FALSE.equals(opts.audit())) {
      var row = new LinkedHashMap<String, Object>();
      row.put("owner_id", opts.ownerId());
      row.put(
          "content_excerpt",
          opts.content()
              .substring(0, Math.min(opts.content().length(), 500))
              .replaceAll("[\\uD800-\\uDFFF]", ""));
      row.put("decision", decision.action());
      row.put("matched_category", decision.matchedCategory());
      row.put("scores", decision.scores());
      row.put("reasoning", decision.reasoning());
      row.put("resource_type", opts.resource() == null ? null : opts.resource().type());
      row.put("resource_id", opts.resource() == null ? null : opts.resource().id());
      try {
        registry.require("moderation-audit", AuditStore.class).create("moderation_audit_log", row);
      } catch (Exception error) {
        logger.warn(
            "[api-ai-moderation-pipeline] audit-log write to 'moderation_audit_log' failed; the moderation decision still stands but no audit row was recorded.");
      }
    }
    return decision;
  }
}
