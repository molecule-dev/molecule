package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.util.*;
import java.util.regex.*;

final class AiStructured {
  private AiStructured() {}

  static final ObjectMapper JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
  static final JsonNode PROMPTS = load();
  private static final Pattern FENCE =
      Pattern.compile("```(?:json)?\\s*([\\s\\S]*?)```", Pattern.CASE_INSENSITIVE);

  private static JsonNode load() {
    try (var in = AiStructured.class.getResourceAsStream("ai-prompts.json")) {
      return JSON.readTree(in);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  static String chat(
      Ai.Provider provider, String prompt, String model, double temperature, boolean rejectError)
      throws IOException {
    var output = new StringBuilder();
    for (var event :
        provider.chat(
            new Ai.Chat(List.of(new Ai.Message("user", prompt)), null, model, null, temperature))) {
      if (event instanceof Ai.Text text) output.append(text.content());
      else if (event instanceof Ai.Error && rejectError)
        throw new IOException("AI provider failed");
    }
    return output.toString();
  }

  static JsonNode parse(String raw) {
    var match = FENCE.matcher(raw);
    String body = (match.find() ? match.group(1) : raw).strip();
    int obj = body.indexOf('{'), arr = body.indexOf('[');
    boolean array = arr >= 0 && (obj < 0 || arr < obj);
    int first = array ? arr : obj, last = body.lastIndexOf(array ? ']' : '}');
    try {
      var result =
          JSON.readTree(first >= 0 && last > first ? body.substring(first, last + 1) : body);
      return result == null || result.isMissingNode() ? null : result;
    } catch (IOException e) {
      return null;
    }
  }
}
