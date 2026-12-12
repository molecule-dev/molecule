package dev.molecule;

import static dev.molecule.MarketHttp.number;

import dev.molecule.Summarization.*;
import java.io.*;
import java.util.*;

public final class LlmSummarizer implements Summarization.Provider {
  private final LlmTasks tasks;
  private final Ai.Provider fixed;
  private final String provider, model;

  public LlmSummarizer(BondRegistry registry) {
    this(registry, null, null, null);
  }

  public LlmSummarizer(BondRegistry registry, Ai.Provider fixed, String provider, String model) {
    this.tasks = new LlmTasks(registry);
    this.fixed = fixed;
    this.provider = provider;
    this.model = model;
  }

  @Override
  public String name() {
    return "llm";
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  private static boolean enabled(Double d) {
    return d != null && d != 0;
  }

  private static String prompt(Input input) {
    var shape =
        switch (Objects.toString(input.format(), "")) {
          case "bullets" -> "a concise bulleted list";
          case "tldr" -> "a single-sentence TL;DR";
          default -> "a concise paragraph";
        };
    var lines = new StringJoiner("\n");
    lines.add("You are an expert summarizer. Produce " + shape + " summary of the user's text.");
    if (input.maxLength() != null && input.maxLength() > 0)
      lines.add("Keep it to roughly " + number(input.maxLength()) + " words max.");
    if (present(input.focus())) lines.add("Focus on: " + input.focus());
    return lines
        .add("Return only the summary, with no preamble, labels, or commentary.")
        .toString();
  }

  @Override
  public Result summarize(Input input) {
    var providerImpl =
        fixed != null
            ? fixed
            : tasks.resolve(input.provider() != null ? input.provider() : provider, "summarizing");
    String selected = input.model() != null ? input.model() : model;
    var sentences = input.sentences();
    if (sentences == null && "tldr".equals(input.format())) sentences = 1d;
    try {
      if (!enabled(input.maxWords()) && !enabled(sentences)) {
        var chat =
            new Ai.Chat(
                List.of(new Ai.Message("user", input.text())), prompt(input), selected, null);
        var r = LlmTasks.complete(providerImpl, chat, null);
        return new Result(r.text().strip(), r.usage(), null, null);
      }
      return capped(providerImpl, input, selected, sentences == null ? 1 : sentences);
    } catch (IOException e) {
      throw new UncheckedIOException(e.getMessage(), e);
    }
  }

  private static final Set<String> FUNCTION_WORDS =
      Set.of(
          "a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then"
              .split(" "));

  public static int countWords(String s) {
    var t = s.strip();
    return t.isEmpty() ? 0 : t.split("(?U)\\s+").length;
  }

  public static String cleanSummary(String raw) {
    return raw.replaceAll("(?is)<think(?:ing)?>.*?</think(?:ing)?>", "")
        .replaceAll("(?U)\\s+", " ")
        .strip()
        .replaceFirst("(?i)^(?:\\*\\*)?(?:tl;?\\s?dr|summary)(?:\\*\\*)?\\s*[:–—-]\\s*", "")
        .replaceFirst("^(?:\\*\\*|__|[\"“'‘])+", "")
        .replaceFirst("(?:\\*\\*|__|[\"”'’])+$", "")
        .replaceAll("`([^`]*)`", "$1")
        .replaceAll("\\*\\*([^*]+)\\*\\*", "$1")
        .replaceAll("__([^_]+)__", "$1")
        .replaceAll("(^|[\\s(])[*_]([^*_\\s][^*_]*?)[*_](?=[\\s).,;:!?]|$)", "$1$2")
        .replaceAll("\\[([^\\]]+)\\]\\([^)]*\\)", "$1")
        .replace("`", "")
        .strip();
  }

  private static final String END = "[.!?][\"')\\]”’]*";

  public static String firstSentences(String s, double count) {
    var out = new ArrayList<String>();
    for (var p : s.split("(?<=" + END + ")\\s+(?=[\"'(“‘]?[A-Z0-9])")) {
      if (!p.matches("(?s).*" + END + "$") || out.size() == count) break;
      out.add(p);
    }
    return String.join(" ", out);
  }

  public static boolean meetsCap(String s, Double max) {
    if (s.isEmpty() || !s.matches("(?s).*" + END + "$") || enabled(max) && countWords(s) > max)
      return false;
    var words = s.replaceFirst("[.!?\"')\\]”’]+$", "").split("\\s+", -1);
    var last = words[words.length - 1].toLowerCase(Locale.ROOT);
    return !last.isEmpty() && !FUNCTION_WORDS.contains(last);
  }

  private static Ai.Usage add(Ai.Usage a, Ai.Usage b) {
    if (a == null) return b;
    if (b == null) return a;
    return new Ai.Usage(
        a.inputTokens() + b.inputTokens(),
        a.outputTokens() + b.outputTokens(),
        a.cacheReadInputTokens());
  }

  private static Result capped(Ai.Provider ai, Input in, String model, double sentences)
      throws IOException {
    var cap = in.maxWords();
    int attempts = Math.max(1, (int) Math.ceil(Objects.requireNonNullElse(in.attempts(), 3d)));
    String shape = sentences == 1 ? "one sentence" : "at most " + number(sentences) + " sentences";
    String target =
        enabled(cap)
            ? " of about "
                + Math.max(5, Math.round(cap * 0.7))
                + " words (never more than "
                + number(cap)
                + ")"
            : "";
    String maximum = enabled(cap) ? " of at most " + number(cap) + " words" : "";
    var lines = new StringJoiner("\n");
    lines.add(
        "Summarize the user's text in " + shape + target + ", stating what the text does or says.");
    if (present(in.focus())) lines.add("Focus on: " + in.focus());
    lines.add("Reply with the summary only: no preamble, no label, no quotes, no markdown.");
    var messages = new ArrayList<Ai.Message>();
    messages.add(new Ai.Message("user", in.text()));
    var candidates = new ArrayList<String>();
    Ai.Usage usage = null;
    for (int i = 0; i < attempts; i++) {
      var chat =
          new Ai.Chat(
              messages,
              lines.toString(),
              model,
              Math.max(2048, (int) (Objects.requireNonNullElse(cap, 60d) * 16)));
      var r = LlmTasks.complete(ai, chat, null);
      usage = add(usage, r.usage());
      var cleaned = cleanSummary(r.text());
      var kept = firstSentences(cleaned, sentences);
      if (!kept.isEmpty()) candidates.add(kept);
      if (meetsCap(kept, cap)) return new Result(kept, usage, true, i + 1);
      messages.add(new Ai.Message("assistant", cleaned.isEmpty() ? "(no answer)" : cleaned));
      messages.add(
          new Ai.Message(
              "user",
              kept.isEmpty()
                  ? "Reply with the summary only, as " + shape + maximum + "."
                  : "That is "
                      + countWords(kept)
                      + " words. Rewrite it as "
                      + shape
                      + maximum
                      + ", ending with a full stop. Reply with the summary only."));
    }
    for (var candidate : candidates) {
      var one = firstSentences(candidate, 1);
      if (meetsCap(one, cap)) return new Result(one, usage, true, attempts);
    }
    var shortest =
        candidates.stream()
            .min(Comparator.comparingInt(LlmSummarizer::countWords))
            .orElseThrow(
                () ->
                    new IllegalStateException(
                        "The AI provider returned no usable summary after "
                            + attempts
                            + " attempts."));
    return new Result(shortest, usage, false, attempts);
  }
}
