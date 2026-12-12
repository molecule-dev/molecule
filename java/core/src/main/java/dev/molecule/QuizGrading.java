package dev.molecule;

import com.fasterxml.jackson.databind.JsonNode;
import java.text.Normalizer;
import java.util.*;
import java.util.regex.Pattern;
import java.util.stream.StreamSupport;

public final class QuizGrading {
  private QuizGrading() {}

  private static final String WS = "[\\s\\p{Z}\\ufeff]";
  private static final Pattern EDGES = Pattern.compile("^" + WS + "+|" + WS + "+$");
  private static final Pattern SPACE = Pattern.compile(WS + "+");
  private static final Pattern ACCENTS = Pattern.compile("[\\u0300-\\u036f]");

  public record GradedAnswer(boolean isCorrect, double fraction, String explanation) {}

  public record GradeResult(boolean is_correct, double points_earned, String explanation) {}

  private static final GradedAnswer FULL = new GradedAnswer(true, 1, "correct");
  private static final GradedAnswer ZERO = new GradedAnswer(false, 0, "incorrect");

  private static GradedAnswer partial(double fraction, boolean allow) {
    if (fraction >= 1) return FULL;
    return fraction <= 0 || !allow ? ZERO : new GradedAnswer(false, fraction, "partial");
  }

  public static String normalizeText(String value, JsonNode match) {
    if (match.path("trim").asBoolean(true)) value = EDGES.matcher(value).replaceAll("");
    if (match.path("collapseWhitespace").asBoolean(true))
      value = SPACE.matcher(value).replaceAll(" ");
    if (match.path("caseInsensitive").asBoolean(true)) value = value.toLowerCase(Locale.ROOT);
    if (match.path("accentFold").asBoolean(true))
      value = ACCENTS.matcher(Normalizer.normalize(value, Normalizer.Form.NFD)).replaceAll("");
    return value;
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

  public static double computeSpeedFactor(double elapsed, double limit, double max) {
    if (!Double.isFinite(elapsed) || !Double.isFinite(limit) || limit <= 0 || max <= 0) return 1;
    return 1 + max * Math.max(0, 1 - Math.max(0, elapsed) / limit);
  }

  public static GradedAnswer gradeMultiChoice(JsonNode p, JsonNode answer) {
    var correct = new HashSet<Long>();
    var choices = new HashSet<Long>();
    double size = p.path("optionCount").asDouble();
    p.required("correctIndices").forEach(i -> correct.add(i.asLong()));
    for (var i : answer)
      if (i.isNumber() && i.canConvertToExactIntegral() && i.asDouble() >= 0 && i.asDouble() < size)
        choices.add(i.asLong());
    long hits = choices.stream().filter(correct::contains).count();
    long extras = choices.size() - hits;
    if (hits == correct.size() && extras == 0) return FULL;
    double positive = correct.isEmpty() ? 0 : (double) hits / correct.size();
    return partial(
        positive - extras / Math.max(1, size - correct.size()),
        p.path("allowPartial").asBoolean(false));
  }

  public static GradedAnswer gradeTrueFalse(JsonNode p, JsonNode answer) {
    return answer.equals(p.required("correct")) ? FULL : ZERO;
  }

  public static GradedAnswer gradeNumeric(JsonNode p, JsonNode answer) {
    if (!answer.isNumber() || !Double.isFinite(answer.doubleValue()))
      return new GradedAnswer(false, 0, "numeric.invalid");
    return Math.abs(answer.asDouble() - p.required("correct").asDouble())
            <= p.path("tolerance").asDouble()
        ? FULL
        : new GradedAnswer(false, 0, "numeric.outOfTolerance");
  }

  public static GradedAnswer gradeTypeAnswer(JsonNode p, JsonNode answer) {
    var match = p.path("match");
    var submitted = normalizeText(answer.asText(""), match);
    if (submitted.isEmpty()) return ZERO;
    var candidates =
        StreamSupport.stream(p.required("acceptedAnswers").spliterator(), false)
            .map(s -> normalizeText(s.asText(), match))
            .toList();
    if (candidates.contains(submitted)) return FULL;
    int limit = match.path("maxEditDistance").asInt();
    if (limit > 0 && candidates.stream().anyMatch(s -> editDistance(s, submitted) <= limit))
      return new GradedAnswer(true, 1, "correct.fuzzy");
    return ZERO;
  }

  public static GradedAnswer gradeFillBlank(JsonNode p, JsonNode answer) {
    var blanks = p.required("blanks");
    var match = p.path("match");
    int hits = 0;
    for (int i = 0; i < blanks.size(); i++) {
      String submitted = normalizeText(answer.path(i).asText(""), match);
      if (submitted.isEmpty()) continue;
      for (var accepted : blanks.get(i).required("acceptedAnswers"))
        if (submitted.equals(normalizeText(accepted.asText(), match))) {
          hits++;
          break;
        }
    }
    return blanks.isEmpty()
        ? FULL
        : partial((double) hits / blanks.size(), p.path("allowPartial").asBoolean(true));
  }

  public static GradedAnswer gradeMatching(JsonNode p, JsonNode answer) {
    var pairs = p.required("pairs");
    long hits =
        pairs.properties().stream()
            .filter(e -> e.getValue().equals(answer.path(e.getKey())))
            .count();
    return pairs.isEmpty()
        ? FULL
        : partial((double) hits / pairs.size(), p.path("allowPartial").asBoolean(true));
  }

  public static GradeResult gradeAnswer(JsonNode question, JsonNode answer, JsonNode options) {
    var p = question.required("payload");
    var grade =
        switch (question.path("kind").asText()) {
          case "multi-choice" -> gradeMultiChoice(p, answer);
          case "true-false" -> gradeTrueFalse(p, answer);
          case "type-answer" -> gradeTypeAnswer(p, answer);
          case "fill-blank" -> gradeFillBlank(p, answer);
          case "matching" -> gradeMatching(p, answer);
          case "numeric" -> gradeNumeric(p, answer);
          default ->
              throw new IllegalArgumentException(
                  "Unsupported question kind: " + question.path("kind").asText());
        };
    double speed =
        grade.fraction() > 0
            ? computeSpeedFactor(
                options.path("elapsedMs").asDouble(Double.NaN),
                question.path("timeLimitMs").asDouble(Double.NaN),
                options.path("speedBonusMaxFactor").asDouble(.5))
            : 1;
    return new GradeResult(
        grade.isCorrect(),
        question.path("points").asDouble(1) * grade.fraction() * speed,
        grade.explanation());
  }
}
