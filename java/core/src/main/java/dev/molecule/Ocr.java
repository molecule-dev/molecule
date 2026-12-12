package dev.molecule;

import java.util.*;

public final class Ocr {
  private Ocr() {}

  public record Input(byte[] data, String mimeType) {}

  public record Options(String language) {}

  public record Page(int pageNumber, String text, Double confidence) {}

  public record Result(String text, List<Page> pages) {}

  public interface Provider extends AutoCloseable {
    String name();

    Result recognize(Input input, Options options);

    @Override
    default void close() {}
  }

  public static dev.molecule.Provider<Provider> providers(BondRegistry registry) {
    return new dev.molecule.Provider<>(
        registry, dev.molecule.Provider.Category.OCR, Provider.class);
  }
}
