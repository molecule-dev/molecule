package dev.molecule;

import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Shared resource access-policy registry matching TS
 * Symbol.for('@molecule/api-resource/access-policies').
 */
public final class ResourceAccessPolicies {
  public record Access(String resourceType, String resourceId, String action, String viewerId) {}

  @FunctionalInterface
  public interface Policy {
    boolean allow(Access request);
  }

  private final Map<String, Policy> policies = new ConcurrentHashMap<>();

  public void register(String kind, Policy policy) {
    policies.put(kind, policy);
  }

  public void unregister(String kind) {
    policies.remove(kind);
  }

  public void clear() {
    policies.clear();
  }

  public boolean hasAny() {
    return !policies.isEmpty();
  }

  public Optional<Policy> get(String kind) {
    return Optional.ofNullable(policies.getOrDefault(kind, policies.get("*")));
  }

  public boolean canAccess(String kind, String target, String action, String viewer) {
    if (policies.isEmpty()) return true;
    return get(kind).map(p -> p.allow(new Access(kind, target, action, viewer))).orElse(false);
  }
}
