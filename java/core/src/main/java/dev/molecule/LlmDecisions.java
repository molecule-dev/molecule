package dev.molecule;

import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.molecule.Decisions.*;
import java.io.*;
import java.util.*;
import java.util.regex.*;

public final class LlmDecisions implements Decisions.Provider {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final Pattern FENCE =
      Pattern.compile("```(?:json)?\\s*(.*?)```", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
  private final Ai ai;
  private final Config config;

  public record Config(Ai.Provider aiProvider, String provider, String model, Double temperature) {}

  public LlmDecisions(BondRegistry registry) {
    this(registry, new Config(null, null, null, null));
  }

  public LlmDecisions(BondRegistry registry, Config config) {
    ai = new Ai(registry);
    this.config = config;
  }

  @Override
  public String name() {
    return "llm";
  }

  public static String extractJsonObject(String raw) {
    String s = raw.strip();
    var m = FENCE.matcher(s);
    if (m.find() && !m.group(1).isEmpty()) s = m.group(1).strip();
    int start = s.indexOf('{');
    if (start < 0) return null;
    int depth = 0;
    boolean quoted = false, escaped = false;
    for (int i = start; i < s.length(); i++) {
      char ch = s.charAt(i);
      if (escaped) {
        escaped = false;
        continue;
      }
      if (quoted) {
        if (ch == '\\') escaped = true;
        else if (ch == '"') quoted = false;
        continue;
      }
      if (ch == '"') quoted = true;
      else if (ch == '{') depth++;
      else if (ch == '}' && --depth == 0) return s.substring(start, i + 1);
    }
    return null;
  }

  private static String describe(String id, Question q) throws IOException {
    var key = "- " + JSON.writeValueAsString(id);
    var c = q.criteria();
    var lines = new StringJoiner("\n");
    if ("choice".equals(q.type())) {
      for (var entry : c.properties())
        lines.add(
            "    - " + JSON.writeValueAsString(entry.getKey()) + ": " + entry.getValue().asText());
      return key
          + " (pick exactly one option): "
          + q.instructions()
          + "\n  Options:\n"
          + lines
          + "\n  Answer: {\"probabilities\": {<every option key>: <0..1>}}";
    }
    if ("score".equals(q.type())) {
      for (int i = 0; i < c.size(); i++) lines.add("    " + i + ": " + c.get(i).asText());
      return key
          + " (rate on an ordered scale, lowest first): "
          + q.instructions()
          + "\n  Levels:\n"
          + lines
          + "\n  Answer: {\"probabilities\": [<one 0..1 per level, in order>]}";
    }
    String yes = c == null ? "" : c.path("yes").asText(""),
        no = c == null ? "" : c.path("no").asText("");
    return key
        + " (how likely is this statement true): "
        + q.instructions()
        + (yes.isEmpty() ? "" : " Yes means: " + yes + ".")
        + (no.isEmpty() ? "" : " No means: " + no + ".")
        + "\n  Answer: {\"probability\": <0..1>}";
  }

  private static double clamp(JsonNode v) {
    double d = v.isBoolean() ? (v.asBoolean() ? 1 : 0) : v.asDouble(0);
    return Double.isFinite(d) ? Math.clamp(d, 0d, 1d) : 0;
  }

  private static ObjectNode answer(String id, Question q, JsonNode raw, Double min) {
    if (!raw.isContainerNode())
      throw new IllegalStateException(
          "ai-decisions-llm: the model returned no answer for question \"" + id + "\"");
    var result = JSON.createObjectNode();
    double confidence;
    boolean choice = "choice".equals(q.type());
    if (choice || "score".equals(q.type())) {
      result.put("type", q.type());
      var values = raw.path("probabilities");
      var labels = q.criteria().propertyStream().map(Map.Entry::getKey).toList();
      double[] ps = new double[q.criteria().size()];
      double total = 0;
      for (int i = 0; i < ps.length; i++) {
        ps[i] = clamp(choice ? values.path(labels.get(i)) : values.path(i));
        total += ps[i];
      }
      if (ps.length == 0) {
        result.set("probabilities", choice ? JSON.createObjectNode() : JSON.createArrayNode());
        if (!choice) result.put("score", 0).put("level", 0);
        if (min != null) result.put("lowConfidence", false);
        return result;
      }
      double expected = 0;
      int best = 0;
      var map = JSON.createObjectNode();
      for (int i = 0; i < ps.length; i++) {
        ps[i] = total > 0 ? ps[i] / total : 1d / ps.length;
        if (ps[i] > ps[best]) best = i;
        expected += ps[i] * i;
        if (choice) map.put(labels.get(i), ps[i]);
      }
      if (choice) result.put("choice", labels.get(best)).set("probabilities", map);
      else
        result.put("score", expected).put("level", best).set("probabilities", JSON.valueToTree(ps));
      confidence = ps[best];
    } else {
      if (!raw.has("probability"))
        throw new IllegalStateException(
            "ai-decisions-llm: the model's answer to \"" + id + "\" has no probability");
      double p = clamp(raw.get("probability"));
      confidence = Math.max(p, 1 - p);
      result.put("type", "yesNo").put("probability", p).put("answer", p >= 0.5);
    }
    result.put("confidence", confidence);
    if (min != null) result.put("lowConfidence", confidence < min);
    return result;
  }

  @Override
  public Result decide(Input input) throws IOException {
    if (input.state() == null || input.state().isNull())
      throw new IllegalArgumentException("ai-decisions: decide() requires a `state`");
    if (input.questions() == null || input.questions().isEmpty())
      throw new IllegalArgumentException("ai-decisions: decide() requires at least one question");
    var model = config.aiProvider();
    if (model == null)
      model =
          config.provider() == null || config.provider().isEmpty()
              ? ai.requireProvider()
              : ai.getProviderByName(config.provider())
                  .orElseThrow(
                      () ->
                          new IllegalStateException(
                              "ai-decisions-llm: AI provider \""
                                  + config.provider()
                                  + "\" is not bonded"));
    var system =
        "You answer typed questions about a piece of state with calibrated probabilities.\nUse ONLY the given option keys and level indexes. Probabilities within one question sum to 1.\nRespond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences.";
    var state =
        input.state().isTextual()
            ? input.state().textValue()
            : JSON.writeValueAsString(input.state());
    var images =
        input.images() == null
            ? List.<Ai.Image>of()
            : input.images().stream().map(img -> new Ai.Image(img.mimeType(), img.data())).toList();
    var user = new StringJoiner("\n").add("State:").add(state);
    if (!images.isEmpty())
      user.add("").add("The " + images.size() + " attached image(s) are part of the state.");
    user.add("").add("Questions:");
    for (var e : input.questions().entrySet()) user.add(describe(e.getKey(), e.getValue()));
    var chat =
        new Ai.Chat(
            List.of(new Ai.Message("user", user.toString(), images)),
            system,
            input.model() != null ? input.model() : config.model(),
            null,
            config.temperature());
    var text = new StringBuilder();
    Usage usage = null;
    for (var event : model.chat(chat)) {
      if (event instanceof Ai.Text t) text.append(t.content());
      if (event instanceof Ai.Error error) throw new IOException(error.message());
      if (event instanceof Ai.Done done && done.usage() != null)
        usage = new Usage(done.usage().inputTokens(), done.usage().outputTokens());
    }
    var object = extractJsonObject(text.toString());
    JsonNode parsed;
    try {
      if (object == null) throw new IOException("no JSON object");
      parsed = JSON.readTree(object);
    } catch (IOException e) {
      throw new IOException(
          "ai-decisions-llm: could not parse a JSON answer object from the model output: "
              + text.substring(0, Math.min(text.length(), 200)),
          e);
    }
    var answers = new LinkedHashMap<String, ObjectNode>();
    for (var e : input.questions().entrySet())
      answers.put(
          e.getKey(),
          answer(e.getKey(), e.getValue(), parsed.path(e.getKey()), input.minConfidence()));
    return new Result(answers, null, usage);
  }
}
