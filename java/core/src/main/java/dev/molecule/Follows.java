package dev.molecule;

import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.Clock;
import java.util.*;

public final class Follows {
  public record Page(List<Map<String, Object>> data, long total, int limit, int offset) {}

  public record Pagination(Integer limit, Integer offset) {}

  private final Database db;
  private final Clock clock;
  private static final String TABLE = "follows";

  public Follows(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  private static Where eq(String name, String value) {
    return new Where(name, "=", Objects.requireNonNull(value));
  }

  private static List<Where> where(String user, String kind, String target) {
    return List.of(eq("followerId", user), eq("targetType", kind), eq("targetId", target));
  }

  private static List<Where> target(String kind, String target) {
    return List.of(eq("targetType", kind), eq("targetId", target));
  }

  private static List<Where> user(String id) {
    return List.of(eq("followerId", id));
  }

  public Map<String, Object> follow(String user, String kind, String target) throws SQLException {
    var filters = where(user, kind, target);
    return ResourceFields.add(db, TABLE, filters, ResourceFields.row(filters, clock));
  }

  public void unfollow(String user, String kind, String target) throws SQLException {
    db.deleteMany(TABLE, where(user, kind, target));
  }

  public boolean isFollowing(String user, String kind, String target) throws SQLException {
    return user != null
        && !user.isEmpty()
        && db.findOne(TABLE, where(user, kind, target)).isPresent();
  }

  public Set<String> getFollowedIds(String user, String kind, List<String> ids)
      throws SQLException {
    if (user == null || user.isEmpty() || ids.isEmpty()) return Set.of();
    var selected = new LinkedHashSet<String>();
    var options =
        new Options(
            List.of(
                eq("followerId", user),
                eq("targetType", kind),
                new Where("targetId", "in", ids.stream().distinct().toList())),
            null,
            null,
            null,
            List.of("targetId"));
    for (var row : db.findMany(TABLE, options)) selected.add((String) row.get("targetId"));
    return selected;
  }

  public long getFollowerCount(String kind, String target) throws SQLException {
    return db.count(TABLE, target(kind, target));
  }

  public long getFollowingCount(String id) throws SQLException {
    return db.count(TABLE, user(id));
  }

  public Page getFollowers(String kind, String target, Pagination opts) throws SQLException {
    return page(target(kind, target), opts);
  }

  public Page getFollowing(String id, Pagination opts) throws SQLException {
    return page(user(id), opts);
  }

  private Page page(List<Where> filters, Pagination q) throws SQLException {
    if (q == null) q = new Pagination(null, null);
    int limit = Objects.requireNonNullElse(q.limit(), 20),
        offset = Objects.requireNonNullElse(q.offset(), 0);
    var rows =
        db.findMany(
            TABLE,
            new Options(filters, List.of(new OrderBy("createdAt", "desc")), limit, offset, null));
    return new Page(rows, db.count(TABLE, filters), limit, offset);
  }
}
