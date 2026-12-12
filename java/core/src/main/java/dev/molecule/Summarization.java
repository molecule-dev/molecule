package dev.molecule;

import java.util.*;

public final class Summarization {
  private Summarization() {}

  public record Input(
      String text,
      Double maxLength,
      Double maxWords,
      Double sentences,
      Double attempts,
      String format,
      String focus,
      String model,
      String provider) {}

  public record Result(String summary, Ai.Usage usage, Boolean withinCap, Integer attempts) {}

  public interface Provider {
    String name();

    Result summarize(Input input);
  }

  public static NamedProviders<Provider> providers(BondRegistry registry) {
    return new NamedProviders<>(registry, NamedProviders.Category.AI_SUMMARIZATION, Provider.class);
  }
}
