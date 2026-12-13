package dev.molecule;

import java.util.*;

public final class GitProviders<T extends GitProviders.Provider> {
  public interface Provider {
    String id();
  }

  private final SortedMap<String, T> wired = new TreeMap<>();

  public synchronized void registerGitProvider(T provider) {
    wired.put(provider.id(), provider);
  }

  public synchronized Optional<T> getGitProvider(String id) {
    return Optional.ofNullable(wired.get(id));
  }

  public synchronized T requireGitProvider(String id) {
    return getGitProvider(id)
        .orElseThrow(
            () ->
                new IllegalStateException(
                    "No git provider is wired for \""
                        + id
                        + "\". "
                        + (wired.isEmpty()
                            ? "None are wired — call registerGitProvider() in setupBonds()."
                            : "Wired: " + String.join(", ", wired.keySet()) + ".")));
  }

  public synchronized List<T> listGitProviders() {
    var collation = java.text.Collator.getInstance(Locale.US);
    return wired.values().stream().sorted(Comparator.comparing(Provider::id, collation)).toList();
  }

  public synchronized boolean hasGitProvider(String id) {
    return wired.containsKey(id);
  }

  public synchronized void clearGitProviders() {
    wired.clear();
  }
}
