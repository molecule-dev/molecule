package dev.molecule;

import java.time.Instant;
import java.util.*;

public final class FeatureFlags extends RequiredBond<FeatureFlags.Provider> {
  public enum Operator {
    eq,
    neq,
    in,
    notIn,
    gt,
    lt
  }

  public record Rule(String attribute, Operator operator, Object value) {}

  public record Context(String userId, Map<String, Object> attributes) {}

  public record Update(
      String name, boolean enabled, String description, List<Rule> rules, Double percentage) {}

  public record Flag(
      String name,
      boolean enabled,
      String description,
      List<Rule> rules,
      Double percentage,
      Instant createdAt,
      Instant updatedAt) {}

  public interface Provider {
    boolean isEnabled(String name, Context context);

    Optional<Flag> getFlag(String name);

    Flag setFlag(Update flag);

    List<Flag> getAllFlags();

    void deleteFlag(String name);

    Map<String, Boolean> evaluateForUser(String userId, List<String> flags);
  }

  public FeatureFlags(BondRegistry registry) {
    super(
        registry,
        "feature-flags",
        Provider.class,
        "Feature flag provider not configured. Bond one first using bond('feature-flags', provider).",
        true);
  }

  public boolean isEnabled(String name, Context context) {
    return getProvider().isEnabled(name, context);
  }

  public Optional<Flag> getFlag(String name) {
    return getProvider().getFlag(name);
  }

  public Flag setFlag(Update flag) {
    return getProvider().setFlag(flag);
  }

  public List<Flag> getAllFlags() {
    return getProvider().getAllFlags();
  }

  public void deleteFlag(String name) {
    getProvider().deleteFlag(name);
  }

  public Map<String, Boolean> evaluateForUser(String userId, List<String> flags) {
    return getProvider().evaluateForUser(userId, flags);
  }
}
