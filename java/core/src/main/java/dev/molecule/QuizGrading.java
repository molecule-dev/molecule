package dev.molecule;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.*;
import java.text.Normalizer;
import java.util.*;
import java.util.regex.Pattern;

public final class QuizGrading {
  public record Match(
      Boolean caseInsensitive,
      Boolean trim,
      Boolean collapseWhitespace,
      Boolean accentFold,
      Integer maxEditDistance) {}

  public record Options(Double elapsedMs, Double speedBonusMaxFactor) {}

  public record Grade(boolean isCorrect, double fraction, String explanation) {}

  public record Result(
      @JsonProperty("is_correct") boolean correct,
      @JsonProperty("points_earned") double pointsEarned,
      String explanation) {}

  public sealed interface Payload
      permits MultiChoice, TrueFalse, TypeAnswer, FillBlank, Numeric, Matching {}

  public record MultiChoice(List<Integer> correctIndices, Boolean allowPartial, int optionCount)
      implements Payload {}

  public record TrueFalse(boolean correct) implements Payload {}

  public record TypeAnswer(List<String> acceptedAnswers, Match match) implements Payload {}

  public record Blank(List<String> acceptedAnswers) {}

  public record FillBlank(List<Blank> blanks, Match match, Boolean allowPartial)
      implements Payload {}

  public record Numeric(double correct, Double tolerance) implements Payload {}

  public record Matching(Map<String, String> pairs, Boolean allowPartial) implements Payload {}

  public record Question(String id, Payload payload, Double points, Double timeLimitMs) {}

  private static final Grade FULL = new Grade(true, 1, "correct"),
      ZERO = new Grade(false, 0, "incorrect");
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Pattern SPACES = Pattern.compile("[\\p{Z}\\t-\\r\\uFEFF]+");
  private static final Pattern EDGES =
      Pattern.compile("^[\\p{Z}\\t-\\r\\uFEFF]+|[\\p{Z}\\t-\\r\\uFEFF]+$");

  private static boolean enabled(Boolean v) {
    return !Boolean.FALSE.equals(v);
  }

  public static String normalizeText(String value, Match options) {
    String s = Objects.toString(value, "");
    if (options == null || enabled(options.trim())) s = EDGES.matcher(s).replaceAll("");
    if (options == null || enabled(options.collapseWhitespace()))
      s = SPACES.matcher(s).replaceAll(" ");
    if (options == null || enabled(options.caseInsensitive())) s = s.toLowerCase(Locale.ROOT);
    if (options == null || enabled(options.accentFold()))
      s = Normalizer.normalize(s, Normalizer.Form.NFD).replaceAll("[\\u0300-\\u036f]", "");
    return s;
  }

  public static int editDistance(String a, String b) {
    if (a.length() < b.length()) return editDistance(b, a);
    int[] row = new int[b.length() + 1];
    for (int j = 0; j < row.length; j++) row[j] = j;
    for (int i = 1; i <= a.length(); i++) {
      int diagonal = row[0];
      row[0] = i;
      for (int j = 1; j < row.length; j++) {
        int prior = row[j];
        row[j] =
            Math.min(
                1 + Math.min(prior, row[j - 1]),
                diagonal + (a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1));
        diagonal = prior;
      }
    }
    return row[b.length()];
  }

  public static double computeSpeedFactor(Double elapsed, Double limit, double max) {
    if (elapsed == null
        || limit == null
        || !Double.isFinite(elapsed)
        || !Double.isFinite(limit)
        || limit <= 0
        || max <= 0) return 1;
    return 1 + max * Math.max(0, 1 - Math.max(0, elapsed) / limit);
  }

  private static Grade partial(double fraction) {
    return fraction >= 1 ? FULL : fraction <= 0 ? ZERO : new Grade(false, fraction, "partial");
  }

  public static Grade gradeMultiChoice(MultiChoice p, List<?> answers) {
    var correct = new HashSet<>(p.correctIndices());
    var submitted = new HashSet<Integer>();
    for (var v : answers)
      if (v instanceof Number n
          && n.doubleValue() == n.intValue()
          && n.intValue() >= 0
          && n.intValue() < p.optionCount()) submitted.add(n.intValue());
    if (correct.equals(submitted)) return FULL;
    if (!Boolean.TRUE.equals(p.allowPartial())) return ZERO;
    int count = submitted.size();
    submitted.retainAll(correct);
    double positive = correct.isEmpty() ? 0 : (double) submitted.size() / correct.size();
    return partial(
        positive
            - (double) (count - submitted.size()) / Math.max(1, p.optionCount() - correct.size()));
  }

  public static Grade gradeTrueFalse(TrueFalse p, Object answer) {
    return Boolean.valueOf(p.correct()).equals(answer) ? FULL : ZERO;
  }

  public static Grade gradeTypeAnswer(TypeAnswer p, String answer) {
    var value = normalizeText(answer, p.match());
    if (value.isEmpty()) return ZERO;
    var accepted = p.acceptedAnswers().stream().map(s -> normalizeText(s, p.match())).toList();
    if (accepted.contains(value)) return FULL;
    int allowed =
        p.match() == null ? 0 : Objects.requireNonNullElse(p.match().maxEditDistance(), 0);
    if (allowed > 0 && accepted.stream().anyMatch(s -> editDistance(s, value) <= allowed))
      return new Grade(true, 1, "correct.fuzzy");
    return ZERO;
  }

  private static Grade count(long correct, int total, Boolean allowPartial) {
    if (correct == total) return FULL;
    return enabled(allowPartial) ? partial((double) correct / total) : ZERO;
  }

  public static Grade gradeFillBlank(FillBlank p, List<?> answers) {
    int correct = 0;
    for (int i = 0; i < p.blanks().size(); i++) {
      String value = normalizeText(i < answers.size() ? (String) answers.get(i) : null, p.match());
      if (!value.isEmpty()
          && p.blanks().get(i).acceptedAnswers().stream()
              .anyMatch(s -> normalizeText(s, p.match()).equals(value))) correct++;
    }
    return count(correct, p.blanks().size(), p.allowPartial());
  }

  public static Grade gradeNumeric(Numeric p, Object answer) {
    if (!(answer instanceof Number n) || !Double.isFinite(n.doubleValue()))
      return new Grade(false, 0, "numeric.invalid");
    return Math.abs(n.doubleValue() - p.correct()) <= Objects.requireNonNullElse(p.tolerance(), 0d)
        ? FULL
        : new Grade(false, 0, "numeric.outOfTolerance");
  }

  public static Grade gradeMatching(Matching p, Map<?, ?> answer) {
    long correct =
        p.pairs().entrySet().stream()
            .filter(e -> answer != null && e.getValue().equals(answer.get(e.getKey())))
            .count();
    return count(correct, p.pairs().size(), p.allowPartial());
  }

  public Grade grade(Payload p, Object answer) {
    return switch (p) {
      case MultiChoice choice -> gradeMultiChoice(choice, (List<?>) answer);
      case TrueFalse bool -> gradeTrueFalse(bool, answer);
      case TypeAnswer typed -> gradeTypeAnswer(typed, (String) answer);
      case FillBlank blanks -> gradeFillBlank(blanks, (List<?>) answer);
      case Numeric numeric -> gradeNumeric(numeric, answer);
      case Matching mapping -> gradeMatching(mapping, (Map<?, ?>) answer);
    };
  }

  public Result gradeAnswer(Question q, Object answer, Options opts) {
    var g = grade(q.payload(), answer);
    double max = opts == null ? 0.5 : Objects.requireNonNullElse(opts.speedBonusMaxFactor(), 0.5);
    double factor =
        g.fraction() > 0
            ? computeSpeedFactor(opts == null ? null : opts.elapsedMs(), q.timeLimitMs(), max)
            : 1;
    return new Result(
        g.isCorrect(),
        Objects.requireNonNullElse(q.points(), 1d) * g.fraction() * factor,
        g.explanation());
  }

  private static boolean keys(JsonNode node, String... names) {
    if (!node.isObject()) return false;
    var allowed = Set.of(names);
    for (var entry : node.properties())
      if (!allowed.contains(entry.getKey()) || entry.getValue().isNull()) return false;
    return true;
  }

  private static boolean validNumber(JsonNode node) {
    return node.isNumber() && Double.isFinite(node.doubleValue()) && node.doubleValue() >= 0;
  }

  private static boolean index(JsonNode node) {
    return validNumber(node) && node.asDouble() == node.asInt();
  }

  private static boolean optional(JsonNode node, String key) {
    return !node.has(key) || validNumber(node.get(key));
  }

  private static boolean bool(JsonNode node, String key) {
    return !node.has(key) || node.get(key).isBoolean();
  }

  private static boolean strings(JsonNode a) {
    if (!a.isArray() || a.isEmpty()) return false;
    for (var s : a) if (!s.isTextual()) return false;
    return true;
  }

  public static boolean validMatch(JsonNode m, boolean fuzzy) {
    if (!keys(m, "caseInsensitive", "trim", "collapseWhitespace", "accentFold", "maxEditDistance"))
      return false;
    return bool(m, "caseInsensitive")
        && bool(m, "trim")
        && bool(m, "collapseWhitespace")
        && bool(m, "accentFold")
        && (!m.has("maxEditDistance") || fuzzy && index(m.get("maxEditDistance")));
  }

  public static boolean validPayload(String kind, JsonNode p) {
    if (!bool(p, "allowPartial")
        || p.has("match") && !validMatch(p.get("match"), "type-answer".equals(kind))) return false;
    return switch (kind) {
      case "multi-choice" -> {
        if (!keys(p, "optionCount", "correctIndices", "allowPartial")
            || !index(p.path("optionCount"))
            || p.path("optionCount").asInt() == 0
            || !p.path("correctIndices").isArray()) yield false;
        boolean valid = true;
        for (var i : p.get("correctIndices")) valid &= index(i);
        yield valid;
      }
      case "true-false" -> keys(p, "correct") && p.path("correct").isBoolean();
      case "type-answer" ->
          keys(p, "acceptedAnswers", "match") && strings(p.path("acceptedAnswers"));
      case "fill-blank" -> {
        var blanks = p.path("blanks");
        if (!keys(p, "blanks", "match", "allowPartial") || !blanks.isArray() || blanks.isEmpty())
          yield false;
        boolean valid = true;
        for (var b : blanks)
          valid &= keys(b, "acceptedAnswers") && strings(b.path("acceptedAnswers"));
        yield valid;
      }
      case "numeric" ->
          keys(p, "correct", "tolerance")
              && p.path("correct").isNumber()
              && Double.isFinite(p.get("correct").asDouble())
              && optional(p, "tolerance");
      case "matching" -> {
        if (!keys(p, "pairs", "allowPartial") || !p.path("pairs").isObject()) yield false;
        boolean valid = true;
        for (var v : p.get("pairs")) valid &= v.isTextual();
        yield valid;
      }
      default -> false;
    };
  }

  public static boolean validQuestion(JsonNode q) {
    return keys(q, "id", "kind", "payload", "points", "timeLimitMs")
        && (!q.has("id") || q.get("id").isTextual())
        && optional(q, "points")
        && optional(q, "timeLimitMs")
        && validPayload(q.path("kind").asText(), q.path("payload"));
  }

  public static boolean validOptions(JsonNode o) {
    return keys(o, "elapsedMs", "speedBonusMaxFactor")
        && optional(o, "elapsedMs")
        && optional(o, "speedBonusMaxFactor");
  }

  public static boolean validResult(JsonNode r) {
    return keys(r, "is_correct", "points_earned", "explanation")
        && r.path("is_correct").isBoolean()
        && validNumber(r.path("points_earned"))
        && (!r.has("explanation") || r.get("explanation").isTextual());
  }

  public static Question parseQuestion(JsonNode q) {
    if (!validQuestion(q)) throw new IllegalArgumentException("Invalid quiz question");
    Class<? extends Payload> type =
        switch (q.get("kind").asText()) {
          case "multi-choice" -> MultiChoice.class;
          case "true-false" -> TrueFalse.class;
          case "type-answer" -> TypeAnswer.class;
          case "fill-blank" -> FillBlank.class;
          case "numeric" -> Numeric.class;
          case "matching" -> Matching.class;
          default ->
              throw new IllegalArgumentException(
                  "Unsupported question kind: " + q.get("kind").asText());
        };
    return new Question(
        q.path("id").asText(null),
        JSON.convertValue(q.get("payload"), type),
        q.has("points") ? q.get("points").asDouble() : null,
        q.has("timeLimitMs") ? q.get("timeLimitMs").asDouble() : null);
  }

  public record GradedAnswer(boolean isCorrect, double fraction, String explanation) {}

  public record GradeResult(boolean is_correct, double points_earned, String explanation) {}

  public static String normalizeText(String value, JsonNode match) {
    return normalizeText(value, JSON.convertValue(match, Match.class));
  }

  public static GradeResult gradeAnswer(JsonNode question, JsonNode answer, JsonNode options) {
    var grade =
        new QuizGrading()
            .gradeAnswer(
                parseQuestion(question),
                JSON.convertValue(answer, Object.class),
                JSON.convertValue(options, Options.class));
    return new GradeResult(grade.correct(), grade.pointsEarned(), grade.explanation());
  }

  public static GradedAnswer gradeMultiChoice(JsonNode p, JsonNode answer) {
    var result =
        new QuizGrading()
            .grade(
                JSON.convertValue(p, MultiChoice.class), JSON.convertValue(answer, Object.class));
    return new GradedAnswer(result.isCorrect(), result.fraction(), result.explanation());
  }

  public static GradedAnswer gradeTrueFalse(JsonNode p, JsonNode answer) {
    var result =
        new QuizGrading()
            .grade(JSON.convertValue(p, TrueFalse.class), JSON.convertValue(answer, Object.class));
    return new GradedAnswer(result.isCorrect(), result.fraction(), result.explanation());
  }

  public static GradedAnswer gradeNumeric(JsonNode p, JsonNode answer) {
    var result =
        new QuizGrading()
            .grade(JSON.convertValue(p, Numeric.class), JSON.convertValue(answer, Object.class));
    return new GradedAnswer(result.isCorrect(), result.fraction(), result.explanation());
  }

  public static GradedAnswer gradeTypeAnswer(JsonNode p, JsonNode answer) {
    var result =
        new QuizGrading()
            .grade(JSON.convertValue(p, TypeAnswer.class), JSON.convertValue(answer, Object.class));
    return new GradedAnswer(result.isCorrect(), result.fraction(), result.explanation());
  }

  public static GradedAnswer gradeFillBlank(JsonNode p, JsonNode answer) {
    var result =
        new QuizGrading()
            .grade(JSON.convertValue(p, FillBlank.class), JSON.convertValue(answer, Object.class));
    return new GradedAnswer(result.isCorrect(), result.fraction(), result.explanation());
  }

  public static GradedAnswer gradeMatching(JsonNode p, JsonNode answer) {
    var result =
        new QuizGrading()
            .grade(JSON.convertValue(p, Matching.class), JSON.convertValue(answer, Object.class));
    return new GradedAnswer(result.isCorrect(), result.fraction(), result.explanation());
  }
}
