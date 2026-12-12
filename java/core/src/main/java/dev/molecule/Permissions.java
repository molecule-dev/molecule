package dev.molecule;

import java.util.*;

public final class Permissions extends RequiredBond<Permissions.Provider> {
  public record Permission(String id, String action, String resource, Map<String, ?> conditions) {
    public Permission {
      if (conditions != null)
        conditions = Collections.unmodifiableMap(new LinkedHashMap<>(conditions));
    }
  }

  public record Role(
      String id, String name, String description, List<Permission> permissions, String scope) {
    public Role {
      permissions = List.copyOf(permissions);
    }
  }

  public interface Provider {
    boolean can(String subject, String action, String resource, Map<String, ?> context);

    void assign(String subject, String role, String scope);

    void revoke(String subject, String role, String scope);

    List<Role> getRoles(String subject);

    Role createRole(String name, String description, List<Permission> permissions);

    void deleteRole(String id);

    List<Permission> getPermissions(String role);

    void addPermission(String role, Permission permission);

    void removePermission(String role, String id);
  }

  public Permissions(BondRegistry registry) {
    super(
        registry,
        "permissions",
        Provider.class,
        "Permissions provider not configured. Bond one first using bond('permissions', provider).",
        true);
  }

  public boolean can(String subject, String action, String resource, Map<String, ?> context) {
    return getProvider().can(subject, action, resource, context);
  }

  public void assign(String subject, String role, String scope) {
    getProvider().assign(subject, role, scope);
  }

  public void revoke(String subject, String role, String scope) {
    getProvider().revoke(subject, role, scope);
  }

  public List<Role> getRoles(String subject) {
    return getProvider().getRoles(subject);
  }

  public Role createRole(String name, String description, List<Permission> permissions) {
    return getProvider().createRole(name, description, permissions);
  }

  public void deleteRole(String id) {
    getProvider().deleteRole(id);
  }

  public List<Permission> getPermissions(String role) {
    return getProvider().getPermissions(role);
  }

  public void addPermission(String role, Permission permission) {
    getProvider().addPermission(role, permission);
  }

  public void removePermission(String role, String id) {
    getProvider().removePermission(role, id);
  }
}
