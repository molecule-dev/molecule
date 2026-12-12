package dev.molecule;

import java.util.Optional;
import java.util.function.UnaryOperator;

/** A typed, late-bound handle. The implementation is resolved on each access. */
public final class Provider<T> {
  public enum Category {
    AGENT_RUN(
        "agent-runtime",
        "Agent runtime provider not configured. Bond an agent-runtime provider first (e.g. @molecule/api-agent-runtime-claude-code)."),
    AI_EMBEDDINGS("ai-embeddings", "AIEmbeddings"),
    AI_IMAGE_GENERATION("ai-image-generation", "AIImageGeneration"),
    AI_SPEECH("ai-speech", "AISpeech"),
    AI_TRANSLATION("ai-translation", "AITranslation"),
    AI_VECTOR_STORE("ai-vector-store", "AIVectorStore"),
    AI_VIDEO_GENERATION("ai-video-generation", "AIVideoGeneration"),
    CODE_SANDBOX(
        "code-sandbox",
        "Code sandbox provider not configured. Bond a code-sandbox provider first."),
    OCR(
        "ocr",
        "OCR provider not configured. Bond an ocr provider first (e.g. @molecule/api-ocr-llm)."),
    PARACRINE(
        "paracrine",
        "No paracrine store is bonded. Bond one with setProvider(provider) — @molecule/api-paracrine-file is the zero-config local one."),
    WEB_SEARCH(
        "web-search",
        "Web search provider not configured. Bond a web-search provider first (e.g. @molecule/api-web-search-brave).");
    private final String key;
    private final String message;

    Category(String key, String message) {
      this.key = key;
      this.message =
          key.startsWith("ai-")
              ? message + " provider not configured. Bond a " + key + " provider first."
              : message;
    }

    public String key() {
      return key;
    }
  }

  private final BondRegistry registry;
  private final Category category;
  private final Class<T> contract;
  private final UnaryOperator<String> localize;

  public Provider(BondRegistry registry, Category category, Class<T> contract) {
    this(registry, category, contract, UnaryOperator.identity());
  }

  public Provider(
      BondRegistry registry, Category category, Class<T> contract, UnaryOperator<String> localize) {
    this.registry = registry;
    this.contract = contract;
    this.category = category;
    this.localize = localize;
    if (category != Category.PARACRINE) registry.expectBond(category.key);
  }

  public void setProvider(T provider) {
    setProvider(provider, null);
  }

  public void setProvider(T provider, String name) {
    registry.bond(category.key, name, provider);
  }

  public Optional<T> getProvider() {
    return getProvider(null);
  }

  public Optional<T> getProvider(String name) {
    return registry.get(category.key, name, contract);
  }

  public boolean hasProvider() {
    return getProvider().isPresent();
  }

  public boolean hasProvider(String name) {
    return getProvider(name).isPresent();
  }

  public T requireProvider() {
    return requireProvider(null);
  }

  public T requireProvider(String name) {
    try {
      return registry.require(category.key, name, contract);
    } catch (IllegalStateException missing) {
      var message =
          localize.apply(category.message)
              + (name == null ? "" : " (named provider: '" + name + "')");
      throw new IllegalStateException(message, category == Category.PARACRINE ? null : missing);
    }
  }
}
