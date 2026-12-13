package dev.molecule;

import java.util.*;
import java.util.function.BiFunction;

public final class ImagePipeline {
  public record Options(
      String prompt,
      String size,
      String style,
      String model,
      String provider,
      String stylePromptModifier) {}

  public record Parameters(String prompt, String size, String style, String model) {}

  public record Image(String url, String base64, String revisedPrompt) {}

  public interface Generator {
    List<Image> generate(Parameters parameters) throws Exception;
  }

  public record Outcome(String imageUrl, String revisedPrompt, String status, String error) {}

  public record Enhance(
      String prompt, String providerName, String system, Integer maxTokens, Double temperature) {}

  public record Revision(String text, boolean enhanced) {}

  private final BondRegistry registry;

  public ImagePipeline(BondRegistry registry) {
    this.registry = registry;
  }

  public static String applyStyleToPrompt(String prompt, String modifier) {
    return modifier == null || modifier.isBlank() ? prompt : prompt + ", " + modifier.strip();
  }

  public static String defaultResolveModel(String model, String provider) {
    if (model == null || model.isEmpty()) return null;
    if (model.startsWith("gpt-image") || model.startsWith("dall-e")) return model;
    if (!"openai".equals(provider)) return null;
    return model.equals("reverie-print") ? "dall-e-3" : "gpt-image-1";
  }

  public Outcome runImageGeneration(Options options) {
    return runImageGeneration(options, ImagePipeline::defaultResolveModel);
  }

  public Outcome runImageGeneration(Options opts, BiFunction<String, String, String> resolver) {
    var provider = registry.get("ai-image-generation", Generator.class);
    if (provider.isEmpty()) return new Outcome(null, null, "queued", null);
    var params =
        new Parameters(
            applyStyleToPrompt(opts.prompt(), opts.stylePromptModifier()),
            Objects.requireNonNullElse(opts.size(), "1024x1024"),
            Objects.requireNonNullElse(opts.style(), "natural"),
            resolver.apply(opts.model(), Objects.requireNonNullElse(opts.provider(), "openai")));
    try {
      var result = provider.get().generate(params);
      var first = result == null || result.isEmpty() ? null : result.getFirst();
      String url = first == null ? null : first.url();
      if (url == null && first != null && first.base64() != null && !first.base64().isEmpty())
        url = "data:image/png;base64," + first.base64();
      boolean success = url != null && !url.isEmpty();
      return new Outcome(
          url,
          first == null ? null : first.revisedPrompt(),
          success ? "succeeded" : "failed",
          success ? null : "Provider returned no image");
    } catch (Exception failure) {
      if (failure instanceof InterruptedException) Thread.currentThread().interrupt();
      return new Outcome(null, null, "failed", failure.getMessage());
    }
  }

  public Revision enhancePrompt(Enhance opts) {
    var ai = new Ai(registry);
    var provider =
        Optional.ofNullable(opts.providerName())
            .filter(s -> !s.isEmpty())
            .flatMap(ai::getProviderByName)
            .or(ai::getProvider);
    var fallback = new Revision(opts.prompt(), false);
    if (provider.isEmpty()) return fallback;
    var params =
        new Ai.Chat(
            List.of(new Ai.Message("user", opts.prompt())),
            Objects.requireNonNullElse(
                opts.system(), AiStructured.PROMPTS.required("DEFAULT_ENHANCE_SYSTEM").asText()),
            null,
            Objects.requireNonNullElse(opts.maxTokens(), 600),
            Objects.requireNonNullElse(opts.temperature(), 0.7));
    var text = new StringBuilder();
    try {
      for (var event : provider.get().chat(params)) {
        if (event instanceof Ai.Error) return fallback;
        if (event instanceof Ai.Text token && token.content() != null) text.append(token.content());
      }
    } catch (java.io.IOException | RuntimeException failure) {
      return fallback;
    }
    var output = text.toString().strip();
    return output.isEmpty() ? fallback : new Revision(output, true);
  }
}
