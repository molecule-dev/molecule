package dev.molecule;

import java.util.*;

public final class Speech {
  private Speech() {}

  public record Synthesis(
      String input,
      String voice,
      String model,
      String responseFormat,
      Double speed,
      String instructions) {}

  public record Audio(byte[] audio, String contentType) {}

  public record Recording(
      byte[] audio, String filename, String model, String language, String prompt) {}

  public record Segment(int id, double start, double end, String text, String speaker) {}

  public record Word(String word, double start, double end, String speaker) {}

  public record Transcript(
      String text, String language, Double duration, List<Segment> segments, List<Word> words) {}

  public interface Provider {
    String name();

    Audio synthesize(Synthesis input);

    Transcript transcribe(Recording input);
  }

  public static dev.molecule.Provider<Provider> providers(BondRegistry registry) {
    return new dev.molecule.Provider<>(
        registry, dev.molecule.Provider.Category.AI_SPEECH, Provider.class);
  }
}
