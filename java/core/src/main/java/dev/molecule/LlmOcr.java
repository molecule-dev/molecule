package dev.molecule;

import java.io.*;
import java.util.*;
import java.util.regex.*;

public final class LlmOcr implements Ocr.Provider {
  private static final Pattern FENCED =
      Pattern.compile("^```[a-zA-Z]*\\n(.*?)\\n```$", Pattern.DOTALL);

  public record Config(
      Ai.Provider ai,
      String language,
      String instructions,
      String model,
      Double temperature,
      Integer maxOutputTokens) {}

  private final Ai ai;
  private final Config config;

  public LlmOcr(BondRegistry registry) {
    this(registry, new Config(null, null, null, null, null, null));
  }

  public LlmOcr(BondRegistry registry, Config config) {
    this.config = config;
    ai = new Ai(registry);
  }

  @Override
  public String name() {
    return "llm";
  }

  private static boolean present(String value) {
    return value != null && !value.isEmpty();
  }

  public static String systemPrompt(String instructions) {
    return String.join(
            "\n",
            "You are an OCR engine. Transcribe EXACTLY the text visible in the image.",
            "- Output only recognized text: no commentary, no markdown fences, no preamble.",
            "- Preserve reading order (top to bottom, left to right) and original line breaks.",
            "- Transcribe text in its original language and script; do not translate.",
            "- Illegible text becomes a single \"?\" per unreadable word — never guess a plausible reading.",
            "- If the image contains no text, return an empty response.")
        + (present(instructions) ? "\n- " + instructions : "");
  }

  public static String userPrompt(String language) {
    return "Transcribe all text in this image."
        + (present(language)
            ? " The text is expected to be in \""
                + language
                + "\" — transcribe it in that language."
            : "");
  }

  @Override
  public Ocr.Result recognize(Ocr.Input input, Ocr.Options options) {
    var language =
        options != null && options.language() != null ? options.language() : config.language();
    var provider = config.ai() != null ? config.ai() : ai.requireProvider();
    var image = new Ai.Image(input.mimeType(), Base64.getEncoder().encodeToString(input.data()));
    var message = new Ai.Message("user", userPrompt(language), List.of(image));
    var max =
        config.maxOutputTokens() != null
            ? config.maxOutputTokens()
            : Math.clamp((input.data().length + 1L) / 2, 1024, 32000);
    var chat =
        new Ai.Chat(
            List.of(message),
            systemPrompt(config.instructions()),
            present(config.model()) ? config.model() : null,
            max,
            config.temperature());
    try {
      var answer =
          LlmTasks.complete(provider, chat, "The OCR model returned an error").text().strip();
      var m = FENCED.matcher(answer);
      if (m.matches()) answer = m.group(1);
      return new Ocr.Result(answer, List.of(new Ocr.Page(1, answer, null)));
    } catch (IOException e) {
      throw new UncheckedIOException(e.getMessage(), e);
    }
  }
}
