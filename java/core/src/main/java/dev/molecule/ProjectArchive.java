package dev.molecule;

import java.util.*;

public final class ProjectArchive<T, E extends ProjectArchive.ExternalState> {
  public interface ExternalState {
    String kind();
  }

  public static final int ARCHIVE_FORMAT_VERSION = 3;
  private static final String STATE = "project-archive-external-state";
  private final BondRegistry registry;
  private final RequiredBond<T> provider;
  private final Class<E> stateClass;

  public ProjectArchive(BondRegistry registry, Class<T> contract, Class<E> stateClass) {
    this.registry = registry;
    this.stateClass = stateClass;
    provider =
        new RequiredBond<>(
            registry,
            "project-archive",
            contract,
            "ProjectArchive provider not configured. Bond a project-archive provider first.",
            true);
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

  public void setExternalStateProvider(E value) {
    registry.bond(STATE, value.kind(), value);
  }

  public Optional<E> getExternalStateProvider(String kind) {
    return registry.get(STATE, kind, stateClass);
  }

  public Map<String, E> getExternalStateProviders() {
    return registry.getAll(STATE, stateClass);
  }

  public boolean hasExternalStateProviders() {
    return !getExternalStateProviders().isEmpty();
  }
}
