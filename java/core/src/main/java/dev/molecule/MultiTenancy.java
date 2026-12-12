package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-multi-tenancy. */
public final class MultiTenancy extends RequiredBond<MultiTenancy.Provider> {
  public record TenancyConfig(String defaultTenantId, Boolean strictMode) {}

  public record Tenant(
      String id,
      String name,
      String status,
      Map<String, Object> metadata,
      java.time.Instant createdAt,
      java.time.Instant updatedAt) {}

  public record CreateTenant(String name, Map<String, Object> metadata) {}

  public record Request(Map<String, Object> headers, Map<String, Object> attributes) {}

  public interface Response {
    Response status(int code);

    Response json(Object body);
  }

  public interface Handler {
    void handle(Request req, Response res, java.util.function.Consumer<Object> next);
  }

  public interface Provider {
    void setTenant(String tenantId);

    String getTenant();

    Tenant createTenant(CreateTenant tenant);

    void deleteTenant(String tenantId);

    List<Tenant> listTenants();

    Handler getTenantMiddleware();
  }

  public MultiTenancy(BondRegistry registry) {
    super(
        registry,
        "multi-tenancy",
        Provider.class,
        "Multi-tenancy provider not configured. Bond one first using bond('multi-tenancy', provider).",
        true);
  }

  public void setTenant(String tenantId) {
    getProvider().setTenant(tenantId);
  }

  public String getTenant() {
    return getProvider().getTenant();
  }

  public Tenant createTenant(CreateTenant tenant) {
    return getProvider().createTenant(tenant);
  }

  public void deleteTenant(String tenantId) {
    getProvider().deleteTenant(tenantId);
  }

  public List<Tenant> listTenants() {
    return getProvider().listTenants();
  }

  public Handler getTenantMiddleware() {
    return getProvider().getTenantMiddleware();
  }
}
