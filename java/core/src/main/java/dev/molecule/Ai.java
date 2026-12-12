package dev.molecule;

import java.io.IOException;
import java.util.*;

/** One AI selection policy per application registry. */
public final class Ai {
  public record Message(String role, String content) {
    public Message {
      if (!Set.of("user", "assistant").contains(role))
        throw new IllegalArgumentException("Invalid role");
      Objects.requireNonNull(content);
    }
  }

  public record Chat(
      List<Message> messages, String system, String model, Integer maxTokens, Double temperature) {
    public Chat(List<Message> messages, String system, String model, Integer maxTokens) {
      this(messages, system, model, maxTokens, null);
    }

    public Chat {
      messages = List.copyOf(messages);
    }
  }

  public sealed interface Event permits Text, Done, Error {}

  public record Error(String message) implements Event {
    public String type() {
      return "error";
    }
  }

  public record Text(String content) implements Event {
    public String type() {
      return "text";
    }
  }

  public record Usage(int inputTokens, int outputTokens, Integer cacheReadInputTokens) {}

  public record Done(Usage usage) implements Event {
    public String type() {
      return "done";
    }
  }

  public record ImageInputSize(String model, String mediaType) {}

  public record ImageInputTokenEstimate(boolean known, Double upperBoundTokens) {
    public static ImageInputTokenEstimate unknown() {
      return new ImageInputTokenEstimate(false, null);
    }
  }

  public static ImageInputTokenEstimate estimateImageInputTokens(
      Provider provider, ImageInputSize image) {
    var estimate = provider == null ? null : provider.estimateImageInputTokens(image);
    if (estimate == null
        || !estimate.known
        || estimate.upperBoundTokens == null
        || !Double.isFinite(estimate.upperBoundTokens)
        || estimate.upperBoundTokens < 0) return ImageInputTokenEstimate.unknown();
    return estimate;
  }

  public interface Provider {
    default ImageInputTokenEstimate estimateImageInputTokens(ImageInputSize image) {
      return ImageInputTokenEstimate.unknown();
    }

    String name();

    List<Event> chat(Chat params) throws IOException;
  }

  private final BondRegistry registry;

  public Ai(BondRegistry registry) {
    this.registry = registry;
    registry.expectBond("ai");
  }

  public synchronized void setProvider(String name, Provider provider) {
    synchronized (registry) {
      registry.bond("ai", name, provider);
      registry.promoteIfAbsent("ai", provider);
    }
  }

  public synchronized void setProvider(Provider provider) {
    registry.bond("ai", provider);
  }

  public Optional<Provider> getProviderByName(String name) {
    return registry.get("ai", name, Provider.class);
  }

  public Map<String, Provider> getAllProviders() {
    return registry.getAll("ai", Provider.class);
  }

  public synchronized Optional<Provider> getProvider() {
    var singleton = registry.get("ai", Provider.class);
    var all = getAllProviders();
    if (singleton.isPresent())
      return registry.promoted("ai") && all.size() > 1 ? Optional.empty() : singleton;
    return all.size() == 1 ? all.values().stream().findFirst() : Optional.empty();
  }

  public boolean hasProvider() {
    return getProvider().isPresent();
  }

  public boolean hasProvider(String name) {
    return name == null || name.isEmpty() ? hasProvider() : getProviderByName(name).isPresent();
  }

  public synchronized Provider requireProvider() {
    return getProvider()
        .orElseThrow(
            () ->
                new IllegalStateException(
                    getAllProviders().size() > 1
                        ? "Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one."
                        : "AI provider not configured. Bond an AI provider first."));
  }
}
