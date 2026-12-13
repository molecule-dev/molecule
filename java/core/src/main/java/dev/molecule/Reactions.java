package dev.molecule;

import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

public final class Reactions {
  public record Summary(long total, Map<String, Integer> counts, List<String> userReactions) {}

  public record Access(String resourceType, String resourceId, String action, String viewerId) {}

  @FunctionalInterface
  public interface Policy {
    boolean allows(Access request);
  }

  public static final class Denied extends RuntimeException {
    @java.io.Serial private static final long serialVersionUID = 1L;
    private final String resourceType, resourceId;

    public Denied(String resourceType, String resourceId) {
      super("Resource not accessible for reactions: " + resourceType + "/" + resourceId);
      this.resourceType = resourceType;
      this.resourceId = resourceId;
    }

    public int statusCode() {
      return 404;
    }

    public String errorKey() {
      return "resource.error.notFound";
    }

    public String resourceType() {
      return resourceType;
    }

    public String resourceId() {
      return resourceId;
    }
  }

  private final Database db;
  private final Clock clock;
  private static final String TABLE = "reactions";
  private final ResourceAccessPolicies sharedPolicies;
  private final Map<String, Policy> policies = new ConcurrentHashMap<>();

  public Reactions(Database db, Clock clock) {
    this(db, clock, new ResourceAccessPolicies());
  }

  public Reactions(Database db, Clock clock, ResourceAccessPolicies sharedPolicies) {
    this.db = db;
    this.clock = clock;
    this.sharedPolicies = sharedPolicies == null ? new ResourceAccessPolicies() : sharedPolicies;
  }

  public static String validate(Object input, boolean optional) {
    var fields = ResourceFields.object(input);
    if (optional && !fields.containsKey("type")) return null;
    var errors = new ArrayList<String>();
    var type = ResourceFields.string(fields, "type", 50, errors, false);
    ResourceFields.check(errors);
    return type;
  }

  public void registerReactionResourceAccessPolicy(String kind, Policy value) {
    policies.put(kind, value);
    sharedPolicies.register(
        kind,
        req ->
            value.allows(
                new Access(req.resourceType(), req.resourceId(), req.action(), req.viewerId())));
  }

  public void unregisterReactionResourceAccessPolicy(String kind) {
    policies.remove(kind);
    sharedPolicies.unregister(kind);
  }

  public void clearReactionResourceAccessPolicies() {
    policies.clear();
    sharedPolicies.clear();
  }

  public boolean hasReactionResourceAccessPolicies() {
    return sharedPolicies.hasAny();
  }

  public Optional<Policy> getReactionResourceAccessPolicy(String kind) {
    var local = policies.getOrDefault(kind, policies.get("*"));
    if (local != null) return Optional.of(local);
    return sharedPolicies
        .get(kind)
        .map(
            p ->
                req ->
                    p.allow(
                        new ResourceAccessPolicies.Access(
                            req.resourceType(), req.resourceId(), req.action(), req.viewerId())));
  }

  public boolean canAccessReactionResource(String kind, String target, String action, String user) {
    return sharedPolicies.canAccess(kind, target, action, user);
  }

  private static List<Where> where(String kind, String target, String user, String type) {
    var list = new ArrayList<Where>();
    list.add(new Where("resourceType", "=", kind));
    list.add(new Where("resourceId", "=", target));
    if (user != null) list.add(new Where("userId", "=", user));
    if (type != null && !type.isEmpty()) list.add(new Where("type", "=", type));
    return list;
  }

  public Map<String, Object> addReaction(String kind, String target, String user, String type)
      throws Exception {
    Objects.requireNonNull(user);
    if (type == null || type.isEmpty())
      throw new IllegalArgumentException("Reaction type required");
    var filters = where(kind, target, user, type);
    java.util.concurrent.Callable<Map<String, Object>> work =
        () -> {
          if (!canAccessReactionResource(kind, target, "create", user))
            throw new Denied(kind, target);
          return ResourceFields.add(db, TABLE, filters, ResourceFields.row(filters, clock));
        };
    return getReactionResourceAccessPolicy(kind).isPresent()
            && db.getActiveTransaction().isEmpty()
            && db.hasPool()
        ? db.withTransaction(work)
        : work.call();
  }

  public void removeReaction(String kind, String target, String user, String type)
      throws SQLException {
    db.deleteMany(TABLE, where(kind, target, Objects.requireNonNull(user), type));
  }

  public List<Map<String, Object>> getUserReactions(String kind, String target, String user)
      throws SQLException {
    return db.findMany(
        TABLE,
        new Options(
            where(kind, target, Objects.requireNonNull(user), null), null, null, null, null));
  }

  public Map<String, Integer> getReactionCounts(String kind, String target) throws SQLException {
    return counts(
        db.findMany(TABLE, new Options(where(kind, target, null, null), null, null, null, null)));
  }

  private static Map<String, Integer> counts(List<Map<String, Object>> rows) {
    var counts = new LinkedHashMap<String, Integer>();
    for (var row : rows) counts.merge((String) row.get("type"), 1, Integer::sum);
    return counts;
  }

  public Summary getReactionSummary(String kind, String target, String user) throws SQLException {
    var filters = where(kind, target, null, null);
    var rows =
        db.findMany(
            TABLE,
            new Options(filters, List.of(new OrderBy("createdAt", "asc")), null, null, null));
    return new Summary(
        db.count(TABLE, filters),
        counts(rows),
        rows.stream()
            .filter(row -> user != null && user.equals(row.get("userId")))
            .map(row -> (String) row.get("type"))
            .toList());
  }
}
