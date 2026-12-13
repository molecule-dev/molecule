package dev.molecule;

import java.util.*;

public final class Staging<T> {
  private final BondRegistry registry;
  private final Class<T> contract;

  public Staging(BondRegistry registry, Class<T> contract) {
    this.registry = registry;
    this.contract = contract;
  }

  public void setProvider(T provider) {
    registry.bond("staging", provider);
  }

  public Optional<T> getProvider() {
    return registry.get("staging", contract);
  }

  public boolean hasProvider() {
    return registry.isBonded("staging");
  }

  public static String branchToSlug(String branch) {
    return branchToSlug(branch, 40);
  }

  public static String branchToSlug(String branch, int max) {
    var slug =
        branch
            .toLowerCase(Locale.ROOT)
            .replaceFirst("^refs/heads/", "")
            .replaceAll("[^a-z0-9]+", "-")
            .replaceAll("^-|-$", "");
    int end = max < 0 ? Math.max(0, slug.length() + max) : Math.min(max, slug.length());
    return slug.substring(0, end).replaceFirst("-$", "");
  }
}
