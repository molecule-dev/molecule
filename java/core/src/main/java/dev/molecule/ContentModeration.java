package dev.molecule;

import java.util.Optional;

public final class ContentModeration<T, C> {
  private final RequiredBond<T> provider;
  private final RequiredBond<C> classifier;

  public ContentModeration(BondRegistry registry, Class<T> contract, Class<C> classification) {
    provider =
        new RequiredBond<>(
            registry,
            "content-moderation",
            contract,
            "Content moderation provider not configured. Bond a content-moderation provider first.",
            true);
    classifier =
        new RequiredBond<>(
            registry,
            "content-classifier",
            classification,
            "Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai).",
            false);
  }

  public void setProvider(T value) {
    provider.setProvider(value);
  }

  public Optional<T> getProvider() {
    return hasProvider() ? Optional.of(requireProvider()) : Optional.empty();
  }

  public boolean hasProvider() {
    return provider.hasProvider();
  }

  public T requireProvider() {
    return provider.getProvider();
  }

  public void setClassifier(C value) {
    classifier.setProvider(value);
  }

  public Optional<C> getClassifier() {
    return hasClassifier() ? Optional.of(requireClassifier()) : Optional.empty();
  }

  public boolean hasClassifier() {
    return classifier.hasProvider();
  }

  public C requireClassifier() {
    return classifier.getProvider();
  }
}
