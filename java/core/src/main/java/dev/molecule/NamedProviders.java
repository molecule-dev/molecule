package dev.molecule;

import java.util.*;

public final class NamedProviders<T> {
  public enum Category {
    AI_AGENTS("AI agents provider not configured. Bond an ai-agents provider first."),
    AI_CLASSIFICATION(
        "AI classification provider not configured. Bond an ai-classification provider first."),
    AI_DECISIONS(
        "AI decisions provider not configured. Bond an ai-decisions provider (Laya, Jev or the LLM bond) first."),
    AI_RAG("AI RAG provider not configured. Bond an ai-rag provider first."),
    AI_SUMMARIZATION(
        "AI summarization provider not configured. Bond an AI summarization provider first."),
    MODEL_HOSTING(
        "Model hosting provider not configured. Bond a model-hosting provider (Cloud Run, Modal, RunPod, Koyeb or Docker) first."),
    CHANNEL("Channel provider not configured. Bond a channel provider first.");
    private final String missing;

    Category(String missing) {
      this.missing = missing;
    }

    public String key() {
      return name().toLowerCase(Locale.ROOT).replace('_', '-');
    }
  }

  private final Category category;
  private final BondRegistry registry;
  private final Class<T> contract;
  private final String key;

  public NamedProviders(BondRegistry registry, Category category, Class<T> contract) {
    this.category = category;
    this.registry = registry;
    this.contract = contract;
    key = category.key();
    registry.expectBond(key);
  }

  public synchronized void setProvider(T provider) {
    registry.bond(key, provider);
  }

  public synchronized void setProvider(String name, T provider) {
    registry.bond(key, name, provider);
    registry.promoteIfAbsent(key, provider);
  }

  public Optional<T> getProviderByName(String name) {
    return registry.get(key, name, contract);
  }

  public Map<String, T> getAllProviders() {
    return registry.getAll(key, contract);
  }

  public synchronized Optional<T> getProvider() {
    var singleton = registry.get(key, contract);
    if (category == Category.CHANNEL) return singleton;
    var all = getAllProviders();
    if (singleton.isPresent())
      return category == Category.AI_AGENTS && registry.promoted(key) && all.size() > 1
          ? Optional.empty()
          : singleton;
    return all.size() == 1 ? all.values().stream().findFirst() : Optional.empty();
  }

  public boolean hasProvider() {
    return getProvider().isPresent();
  }

  public boolean hasProvider(String name) {
    return name == null || name.isEmpty() ? hasProvider() : getProviderByName(name).isPresent();
  }

  public synchronized T requireProvider() {
    if (category == Category.CHANNEL) {
      try {
        return registry.require(key, contract);
      } catch (IllegalStateException missing) {
        throw new IllegalStateException(category.missing, missing);
      }
    }
    return getProvider()
        .orElseThrow(
            () ->
                new IllegalStateException(
                    category == Category.AI_AGENTS && getAllProviders().size() > 1
                        ? "Multiple named AI agents providers are bonded and no default was set. Use getProviderByName(name) to select one."
                        : category.missing));
  }

  public T requireProviderByName(String name) {
    if (category != Category.CHANNEL) return registry.require(key, name, contract);
    return getProviderByName(name)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "Channel provider \"" + name + "\" not configured. Bond it first."));
  }
}
