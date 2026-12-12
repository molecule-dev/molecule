package dev.molecule;

import java.util.*;

public final class WebSearch {
  public record Options(Integer count, String country, String searchLang) {}

  public record Item(String title, String url, String description) {}

  public record Result(String query, List<Item> results) {}

  public interface Provider {
    String name();

    Result search(String query, Options options);
  }

  private final dev.molecule.Provider<Provider> access;

  public WebSearch(BondRegistry registry) {
    access =
        new dev.molecule.Provider<>(
            registry, dev.molecule.Provider.Category.WEB_SEARCH, Provider.class);
  }

  public void setProvider(Provider value) {
    access.setProvider(value);
  }

  public Optional<Provider> getProvider() {
    return access.getProvider();
  }

  public Provider requireProvider() {
    return access.requireProvider();
  }

  public boolean hasProvider() {
    return access.hasProvider();
  }

  public Result search(String query, Options options) {
    return requireProvider().search(query, options);
  }
}
