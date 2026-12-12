package dev.molecule;

import com.fasterxml.jackson.annotation.JsonFormat;
import java.io.IOException;
import java.util.*;

public interface Translation {
  record Params(
      @JsonFormat(with = JsonFormat.Feature.ACCEPT_SINGLE_VALUE_AS_ARRAY) List<String> text,
      String targetLang,
      String sourceLang,
      String formality,
      Boolean preserveFormatting,
      String glossaryId,
      String tagHandling,
      String context,
      String modelType,
      List<String> protect) {
    public Params {
      text = List.copyOf(text);
      protect = protect == null ? List.of() : List.copyOf(protect);
    }
  }

  record Text(String text, String detectedSourceLang) {}

  record Result(List<Text> translations) {}

  record Language(String language, String name, Boolean supportsFormality) {}

  record Usage(long characterCount, double characterLimit) {}

  String name();

  Result translate(Params params) throws IOException;

  List<Language> getSupportedLanguages(String type) throws IOException;

  Usage getUsage() throws IOException;

  static Provider<Translation> providers(BondRegistry registry) {
    return new Provider<>(registry, Provider.Category.AI_TRANSLATION, Translation.class);
  }
}
