package dev.molecule;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.util.*;

public interface Translation {
  record Params(
      List<String> text,
      String targetLang,
      String sourceLang,
      String formality,
      Boolean preserveFormatting,
      String glossaryId,
      String tagHandling,
      String context,
      String modelType,
      List<String> protect,
      @com.fasterxml.jackson.annotation.JsonIgnore boolean scalar) {
    public Params(
        List<String> text,
        String targetLang,
        String sourceLang,
        String formality,
        Boolean preserveFormatting,
        String glossaryId,
        String tagHandling,
        String context,
        String modelType,
        List<String> protect) {
      this(
          text,
          targetLang,
          sourceLang,
          formality,
          preserveFormatting,
          glossaryId,
          tagHandling,
          context,
          modelType,
          protect,
          false);
    }

    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public static Params from(JsonNode node) {
      var text = node.required("text");
      boolean scalar = text.isTextual();
      if (!scalar && !text.isArray())
        throw new IllegalArgumentException("Expected translation text or array");
      return new Params(
          scalar ? List.of(text.textValue()) : text.valueStream().map(JsonNode::textValue).toList(),
          node.required("targetLang").textValue(),
          node.path("sourceLang").textValue(),
          node.path("formality").textValue(),
          node.hasNonNull("preserveFormatting")
              ? node.get("preserveFormatting").booleanValue()
              : null,
          node.path("glossaryId").textValue(),
          node.path("tagHandling").textValue(),
          node.path("context").textValue(),
          node.path("modelType").textValue(),
          node.path("protect").valueStream().map(JsonNode::textValue).toList(),
          scalar);
    }

    public Params {
      text = List.copyOf(text);
      if (scalar && text.size() != 1)
        throw new IllegalArgumentException("Scalar translation expects one string");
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
