package dev.molecule;

import static dev.molecule.Broker.*;

import dev.molecule.Speech.*;
import java.util.*;

public final class BrokerSpeech implements Speech.Provider {
  private static final String NAME = "ai-speech";
  private final Broker broker;
  private final String voice, model;

  public BrokerSpeech(Broker broker, String voice, String model) {
    this.broker = broker;
    this.voice = Objects.requireNonNullElse(voice, "alloy");
    this.model = Objects.requireNonNullElse(model, "tts-1");
  }

  public String name() {
    return "molecule";
  }

  private static void optional(Map<String, Object> body, String key, String value) {
    if (value != null && !value.isEmpty()) body.put(key, value);
  }

  public Audio synthesize(Synthesis input) {
    var body = new LinkedHashMap<String, Object>();
    body.put("input", input.input());
    body.put("voice", Objects.requireNonNullElse(input.voice(), voice));
    body.put("model", Objects.requireNonNullElse(input.model(), model));
    optional(body, "responseFormat", input.responseFormat());
    if (input.speed() != null && input.speed() != 0) body.put("speed", input.speed());
    return decode(broker.post(NAME, "speech/synthesize", body, 120000), Audio.class);
  }

  public Transcript transcribe(Recording input) {
    int max = limit(NAME, "maxTranscribeBytes");
    if (input.audio().length > max)
      throw large(
          "The audio is "
              + input.audio().length
              + " bytes; the hosted service accepts at most "
              + max
              + ". "
              + hint(NAME, 413));
    var body = new LinkedHashMap<String, Object>();
    body.put("audio", Base64.getEncoder().encodeToString(input.audio()));
    optional(body, "filename", input.filename());
    optional(body, "model", input.model());
    optional(body, "language", input.language());
    optional(body, "prompt", input.prompt());
    return decode(broker.post(NAME, "speech/transcribe", body, 120000), Transcript.class);
  }
}
