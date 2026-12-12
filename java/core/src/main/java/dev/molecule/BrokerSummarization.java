package dev.molecule;

import static dev.molecule.Broker.*;

import dev.molecule.Summarization.*;
import java.util.*;

public final class BrokerSummarization implements Summarization.Provider {
  private static final String NAME = "ai-summarization";
  private static final List<String> FORMATS = List.of("paragraph", "bullets", "tldr");
  private final Broker broker;

  public BrokerSummarization(Broker broker) {
    this.broker = broker;
  }

  public String name() {
    return "molecule";
  }

  private static void field(String name, Double value, String key) {
    if (value == null) return;
    int max = limit(NAME, key);
    if (!Double.isFinite(value) || value != Math.rint(value))
      throw invalid("\"" + name + "\" must be an integer.");
    if (value < 1 || value > max)
      throw invalid("\"" + name + "\" must be between 1 and " + max + ".");
  }

  public Result summarize(Input input) {
    if (input.text() == null || input.text().isEmpty())
      throw invalid("\"text\" must be non-empty text.");
    int max = limit(NAME, "maxTextChars");
    if (input.text().length() > max)
      throw large(
          "The text is "
              + input.text().length()
              + " characters; the limit is "
              + max
              + ". "
              + hint(NAME, 413));
    field("maxWords", input.maxWords(), "maxWords");
    field("maxLength", input.maxLength(), "maxLength");
    field("sentences", input.sentences(), "maxSentences");
    field("attempts", input.attempts(), "maxAttempts");
    int focus = limit(NAME, "maxFocusChars");
    if (input.focus() != null && input.focus().length() > focus)
      throw invalid("\"focus\" must be text of up to " + focus + " characters.");
    if (input.format() != null && !FORMATS.contains(input.format()))
      throw invalid("\"format\" must be one of: " + String.join(", ", FORMATS) + ".");
    if (!broker.hasKey())
      throw new Failure(
          "Set MOLECULE_API_KEY to use hosted summarization.",
          401,
          "hostedServices.error.tokenInvalid");
    var payload =
        new Input(
            input.text(),
            input.maxLength(),
            input.maxWords(),
            input.sentences(),
            input.attempts(),
            input.format(),
            input.focus(),
            null,
            null);
    var value = broker.post(NAME, "summarization/summarize", payload, 60000);
    if (!value.isObject())
      throw new Failure(
          "The hosted summarization response must be an object.",
          502,
          "hostedServices.error.upstreamFailed");
    if (!value.path("summary").isTextual())
      throw new Failure(
          "The service returned no summary text.", 502, "hostedServices.error.invalidResponse");
    return decode(value, Result.class);
  }
}
