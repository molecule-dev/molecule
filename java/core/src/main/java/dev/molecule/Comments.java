package dev.molecule;

import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.time.format.DateTimeFormatterBuilder;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

public final class Comments {
  public record Input(String body, String parentId, String authorName) {}

  private static String field(Map<?, ?> body, String name, int max, List<String> issues) {
    return ResourceFields.string(body, name, max, issues, true);
  }

  public static Input validate(Object input, boolean create) {
    if (!(input instanceof Map<?, ?> object))
      throw new IllegalArgumentException(
          ": Invalid input: expected object, received " + ValidationMiddleware.type(input));
    var issues = new ArrayList<String>();
    var body = field(object, "body", 10000, issues);
    String parent =
        create && object.containsKey("parentId") ? field(object, "parentId", 0, issues) : null;
    String author =
        create && object.containsKey("authorName")
            ? field(object, "authorName", 120, issues)
            : null;
    if (!issues.isEmpty()) throw new IllegalArgumentException(String.join(", ", issues));
    return new Input(body, parent, author);
  }

  public record Page(List<Map<String, Object>> data, long total, int limit, int offset) {}

  public record Access(String resourceType, String resourceId, String action, String viewerId) {}

  @FunctionalInterface
  public interface Policy {
    boolean allow(Access request);
  }

  @FunctionalInterface
  public interface Profiles {
    Map<String, Map<String, Object>> load(List<String> users) throws Exception;
  }

  public static final class Denied extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final String resourceType, resourceId;

    public Denied() {
      this(null, null);
    }

    public Denied(String resourceType, String resourceId) {
      super(
          resourceType == null
              ? "Resource not accessible for comments"
              : "Resource not accessible for comments: " + resourceType + "/" + resourceId);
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

  private final ResourceAccessPolicies sharedPolicies;
  private final Map<String, Policy> policies = new ConcurrentHashMap<>();
  private final Database db;
  private final Clock clock;
  private final Profiles profiles;
  private static final String TABLE = "comments", NUMBERS = "comment_numbers";

  public Comments(Database db, Clock clock, Profiles profiles) {
    this(db, clock, profiles, new ResourceAccessPolicies());
  }

  public Comments(
      Database db, Clock clock, Profiles profiles, ResourceAccessPolicies sharedPolicies) {
    this.db = db;
    this.clock = clock;
    this.profiles = profiles;
    this.sharedPolicies = sharedPolicies == null ? new ResourceAccessPolicies() : sharedPolicies;
  }

  public void registerResourceAccessPolicy(String kind, Policy value) {
    policies.put(kind, value);
    sharedPolicies.register(
        kind,
        req ->
            value.allow(
                new Access(req.resourceType(), req.resourceId(), req.action(), req.viewerId())));
  }

  public void unregisterResourceAccessPolicy(String kind) {
    policies.remove(kind);
    sharedPolicies.unregister(kind);
  }

  public void clearResourceAccessPolicies() {
    policies.clear();
    sharedPolicies.clear();
  }

  public boolean hasResourceAccessPolicies() {
    return sharedPolicies.hasAny();
  }

  public Optional<Policy> getResourceAccessPolicy(String kind) {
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

  public boolean canAccessCommentResource(
      String kind, String target, String action, String viewer) {
    return sharedPolicies.canAccess(kind, target, action, viewer);
  }

  private static Where eq(String field, Object value) {
    return new Where(field, "=", value);
  }

  private static String time(long millis) {
    return new DateTimeFormatterBuilder()
        .appendInstant(3)
        .toFormatter()
        .format(Instant.ofEpochMilli(millis));
  }

  private List<Map<String, Object>> hydrate(List<Map<String, Object>> rows) {
    if (profiles == null || rows.isEmpty()) return rows;
    var users =
        rows.stream().map(row -> (String) row.get("userId")).filter(Objects::nonNull).toList();
    if (users.isEmpty()) return rows;
    try {
      var authors = profiles.load(users);
      for (var row : rows)
        if (row.get("userId") instanceof String id && authors.containsKey(id))
          row.put("author", authors.get(id));
    } catch (Exception error) {
      System.getLogger(Comments.class.getName())
          .log(System.Logger.Level.WARNING, "Public profile lookup failed", error);
    }
    return rows;
  }

  private static Map<String, Object> copy(Map<String, Object> row) {
    return new LinkedHashMap<>(row);
  }

  public int numberComment(String id) throws SQLException {
    var current = db.findOne(NUMBERS, List.of(eq("commentId", id)));
    if (current.isPresent()) return ((Number) current.get().get("number")).intValue();
    var last =
        db.findMany(
            NUMBERS, new Options(null, List.of(new OrderBy("number", "desc")), 1, null, null));
    int number =
        last.isEmpty()
            ? 1
            : Math.incrementExact(((Number) last.getFirst().get("number")).intValue());
    db.create(NUMBERS, Map.of("commentId", id, "number", number));
    return number;
  }

  public Optional<Map<String, Object>> getCommentByNumber(int number) throws SQLException {
    if (number < 1) return Optional.empty();
    var id = commentIdForNumber(number);
    if (id.isEmpty()) return Optional.empty();
    return getCommentById(id.get())
        .map(
            row -> {
              row.put("number", number);
              return row;
            });
  }

  public Map<String, Integer> commentNumbers(List<String> ids) throws SQLException {
    Map<String, Integer> result = new LinkedHashMap<>();
    if (!ids.isEmpty())
      for (var row :
          db.findMany(
              NUMBERS,
              new Options(List.of(new Where("commentId", "in", ids)), null, null, null, null)))
        result.put((String) row.get("commentId"), ((Number) row.get("number")).intValue());
    return result;
  }

  public Map<String, Object> createNumberedComment(
      String kind, String target, String user, Input input) throws Exception {
    return createComment(kind, target, user, input);
  }

  public Optional<String> commentIdForNumber(int number) throws SQLException {
    return db.findOne(NUMBERS, List.of(eq("number", number))).map(r -> (String) r.get("commentId"));
  }

  public Map<String, Object> createComment(String kind, String target, String user, Input input)
      throws Exception {
    if (input.body().isBlank()) throw new IllegalArgumentException("Comment body is required");
    if (user == null && (input.authorName() == null || input.authorName().isBlank()))
      throw new IllegalArgumentException("Author name is required for guest comments");
    for (int attempt = 1; ; attempt++) {
      try {
        return db.withTransaction(
            () -> {
              if (!canAccessCommentResource(kind, target, "create", user)) throw new Denied();
              if (input.parentId() != null) {
                var parent = db.findById(TABLE, input.parentId()).orElseThrow(Denied::new);
                if (!kind.equals(parent.get("resourceType"))
                    || !target.equals(parent.get("resourceId"))) throw new Denied();
              }
              String now = time(clock.millis());
              var fields = new LinkedHashMap<String, Object>();
              fields.put("id", UUID.randomUUID().toString());
              fields.put("userId", user);
              fields.put("resourceType", kind);
              fields.put("resourceId", target);
              fields.put("parentId", input.parentId());
              fields.put("authorName", user == null ? input.authorName().strip() : null);
              fields.put("body", input.body().strip());
              fields.put("createdAt", now);
              fields.put("updatedAt", now);
              fields.put("editedAt", null);
              var row = copy(db.create(TABLE, fields).data());
              row.put("number", numberComment((String) row.get("id")));
              return hydrate(List.of(row)).getFirst();
            });
      } catch (SQLException ex) {
        if (attempt >= 5
            || db.getActiveTransaction().isPresent()
            || !("23505".equals(ex.getSQLState())
                || ex.getErrorCode() == 19
                || ex.getErrorCode() == 5)) throw ex;
      }
    }
  }

  public Optional<Map<String, Object>> getCommentById(String id) throws SQLException {
    return db.findById(TABLE, id).map(row -> hydrate(List.of(copy(row))).getFirst());
  }

  private Page page(List<Where> where, int limit, int offset, String order) throws SQLException {
    var rows =
        db
            .findMany(
                TABLE,
                new Options(where, List.of(new OrderBy("createdAt", order)), limit, offset, null))
            .stream()
            .map(Comments::copy)
            .toList();
    if (!rows.isEmpty()) {
      var ids = rows.stream().map(row -> row.get("id")).toList();
      var numbers = new HashMap<Object, Object>();
      for (var item :
          db.findMany(
              NUMBERS,
              new Options(List.of(new Where("commentId", "in", ids)), null, null, null, null)))
        numbers.put(item.get("commentId"), item.get("number"));
      for (var row : rows)
        if (numbers.containsKey(row.get("id"))) row.put("number", numbers.get(row.get("id")));
    }
    return new Page(hydrate(rows), db.count(TABLE, where), limit, offset);
  }

  public Page getCommentsByResource(String kind, String target, int limit, int offset, String order)
      throws SQLException {
    return page(
        List.of(
            eq("resourceType", kind),
            eq("resourceId", target),
            new Where("parentId", "is_null", null)),
        limit,
        offset,
        "asc".equals(order) ? "asc" : "desc");
  }

  public Page getReplies(String id, int limit, int offset, String order) throws SQLException {
    return page(List.of(eq("parentId", id)), limit, offset, "desc".equals(order) ? "desc" : "asc");
  }

  public long getCommentCount(String kind, String target) throws SQLException {
    return db.count(TABLE, List.of(eq("resourceType", kind), eq("resourceId", target)));
  }

  public Optional<Map<String, Object>> updateComment(String id, String user, String body)
      throws SQLException {
    var found = db.findById(TABLE, id);
    if (user == null || found.isEmpty() || !user.equals(found.get().get("userId")))
      return Optional.empty();
    long now = clock.millis();
    long updated =
        Math.max(now, Instant.parse((String) found.get().get("updatedAt")).toEpochMilli() + 1);
    db.updateById(
        TABLE, id, Map.of("body", body.strip(), "editedAt", time(now), "updatedAt", time(updated)));
    return getCommentById(id);
  }

  public boolean deleteComment(String id, String user) throws Exception {
    return db.withTransaction(
        () -> {
          var found = db.findById(TABLE, id);
          if (found.isEmpty() || user == null) return false;
          var row = found.get();
          String kind = (String) row.get("resourceType");
          if (!user.equals(row.get("userId"))
              && !getResourceAccessPolicy(kind)
                  .map(
                      p ->
                          p.allow(
                              new Access(kind, (String) row.get("resourceId"), "moderate", user)))
                  .orElse(false)) return false;
          var ids = new LinkedHashSet<String>();
          ids.add(id);
          List<String> layer = List.of(id);
          while (!layer.isEmpty()) {
            var next = new ArrayList<String>();
            for (var child :
                db.findMany(
                    TABLE,
                    new Options(
                        List.of(new Where("parentId", "in", layer)),
                        null,
                        null,
                        null,
                        List.of("id")))) {
              String key = (String) child.get("id");
              if (ids.add(key)) next.add(key);
            }
            layer = next;
          }
          var all = List.copyOf(ids);
          db.deleteMany(NUMBERS, List.of(new Where("commentId", "in", all)));
          return db.deleteMany(TABLE, List.of(new Where("id", "in", all))).affected() > 0;
        });
  }
}
