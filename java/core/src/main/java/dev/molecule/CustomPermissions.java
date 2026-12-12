package dev.molecule;

import dev.molecule.Permissions.*;
import java.util.*;
import java.util.concurrent.ThreadLocalRandom;

public final class CustomPermissions implements Permissions.Provider {
  private record Assignment(String name, String scope) {}

  private final Map<String, Role> roles = new LinkedHashMap<>();
  private final Map<String, Set<Assignment>> assignments = new HashMap<>();
  private final boolean wildcards;
  private long counter;

  public CustomPermissions() {
    this(true);
  }

  public CustomPermissions(boolean wildcards) {
    this.wildcards = wildcards;
  }

  private boolean matches(String value, String pattern) {
    return wildcards && "*".equals(pattern) || Objects.equals(pattern, value);
  }

  private static boolean same(Object a, Object b) {
    if (a instanceof Number x && b instanceof Number y) return x.doubleValue() == y.doubleValue();
    if (a instanceof String || a instanceof Boolean) return a.equals(b);
    return a == b;
  }

  private static boolean satisfies(Map<String, ?> conditions, Map<String, ?> context) {
    if (conditions == null || conditions.isEmpty()) return true;
    return context != null
        && conditions.entrySet().stream()
            .allMatch(
                e ->
                    context.containsKey(e.getKey()) && same(e.getValue(), context.get(e.getKey())));
  }

  private Role find(String name) {
    return roles.values().stream().filter(r -> r.name().equals(name)).findFirst().orElse(null);
  }

  public synchronized boolean can(
      String subject, String action, String resource, Map<String, ?> context) {
    for (var assignment : assignments.getOrDefault(subject, Set.of())) {
      if (assignment.scope() != null
          && (context == null || !assignment.scope().equals(context.get("scope")))) continue;
      for (var p : getPermissions(assignment.name()))
        if (matches(action, p.action())
            && matches(resource, p.resource())
            && satisfies(p.conditions(), context)) return true;
    }
    return false;
  }

  public synchronized void assign(String subject, String role, String scope) {
    assignments
        .computeIfAbsent(subject, k -> new LinkedHashSet<>())
        .add(new Assignment(role, scope));
  }

  public synchronized void revoke(String subject, String role, String scope) {
    var existing = assignments.get(subject);
    if (existing == null) return;
    existing.remove(new Assignment(role, scope));
    if (existing.isEmpty()) assignments.remove(subject);
  }

  public synchronized List<Role> getRoles(String subject) {
    return assignments.getOrDefault(subject, Set.of()).stream()
        .map(
            a -> {
              var r = find(a.name());
              return r == null
                  ? new Role(a.name(), a.name(), null, List.of(), a.scope())
                  : new Role(r.id(), r.name(), r.description(), r.permissions(), a.scope());
            })
        .toList();
  }

  private static Permission identify(Permission p) {
    if (p.id() != null && !p.id().isEmpty()) return p;
    return new Permission(
        "perm-"
            + System.currentTimeMillis()
            + "-"
            + Integer.toString(
                ThreadLocalRandom.current().nextInt(60466176, Integer.MAX_VALUE), 36),
        p.action(),
        p.resource(),
        p.conditions());
  }

  public synchronized Role createRole(
      String name, String description, List<Permission> permissions) {
    var role =
        new Role(
            "role-" + (++counter),
            name,
            description,
            permissions.stream().map(CustomPermissions::identify).toList(),
            null);
    roles.put(role.id(), role);
    return role;
  }

  public synchronized void deleteRole(String id) {
    var r = roles.remove(id);
    if (r == null) return;
    assignments.values().forEach(set -> set.removeIf(a -> a.name().equals(r.name())));
    assignments.values().removeIf(Set::isEmpty);
  }

  public synchronized List<Permission> getPermissions(String name) {
    var r = find(name);
    return r == null ? List.of() : r.permissions();
  }

  private void update(Role role, List<Permission> permissions) {
    roles.put(role.id(), new Role(role.id(), role.name(), role.description(), permissions, null));
  }

  public synchronized void addPermission(String name, Permission permission) {
    var r = find(name);
    if (r == null) return;
    var updated = new ArrayList<>(r.permissions());
    updated.add(identify(permission));
    update(r, updated);
  }

  public synchronized void removePermission(String name, String id) {
    var r = find(name);
    if (r != null) update(r, r.permissions().stream().filter(p -> !p.id().equals(id)).toList());
  }
}
