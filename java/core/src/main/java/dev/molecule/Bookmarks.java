package dev.molecule;

import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.util.*;

public final class Bookmarks {
  public record Input(String resourceType, String resourceId, String folder) {}

  public record Query(String resourceType, String folder, Integer limit, Integer offset) {}

  public record Page(List<Map<String, Object>> data, long total, int limit, int offset) {}

  private final Database db;
  private final Clock clock;
  private static final String TABLE = "bookmarks";

  public Bookmarks(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  public static Input validate(Object input) {
    var fields = ResourceFields.object(input);
    var errors = new ArrayList<String>();
    var type = ResourceFields.string(fields, "resourceType", 255, errors, false);
    var id = ResourceFields.string(fields, "resourceId", 255, errors, false);
    var folder =
        fields.containsKey("folder")
            ? ResourceFields.string(fields, "folder", 255, errors, false)
            : null;
    ResourceFields.check(errors);
    return new Input(type, id, folder);
  }

  private static List<Where> where(String user, String kind, String target) {
    return List.of(
        new Where("userId", "=", user),
        new Where("resourceType", "=", kind),
        new Where("resourceId", "=", target));
  }

  public Map<String, Object> addBookmark(String user, String kind, String target, String folder)
      throws SQLException {
    var filters = where(user, kind, target);
    var row = ResourceFields.row(filters, clock);
    row.put("folder", folder);
    return ResourceFields.add(db, TABLE, filters, row);
  }

  public void removeBookmark(String user, String kind, String target) throws SQLException {
    db.deleteMany(TABLE, where(user, kind, target));
  }

  public boolean isBookmarked(String user, String kind, String target) throws SQLException {
    return db.findOne(TABLE, where(user, kind, target)).isPresent();
  }

  public List<String> getFolders(String user) throws SQLException {
    return db
        .findMany(
            TABLE,
            new Options(
                List.of(new Where("userId", "=", user)), null, null, null, List.of("folder")))
        .stream()
        .map(r -> (String) r.get("folder"))
        .filter(s -> s != null && !s.isEmpty())
        .distinct()
        .sorted()
        .toList();
  }

  public Page getBookmarks(String user, Query q) throws SQLException {
    if (q == null) q = new Query(null, null, null, null);
    int limit = Objects.requireNonNullElse(q.limit(), 20),
        offset = Objects.requireNonNullElse(q.offset(), 0);
    var filters = new ArrayList<Where>();
    filters.add(new Where("userId", "=", user));
    if (q.resourceType() != null && !q.resourceType().isEmpty())
      filters.add(new Where("resourceType", "=", q.resourceType()));
    if (q.folder() != null && !q.folder().isEmpty())
      filters.add(new Where("folder", "=", q.folder()));
    var rows =
        db.findMany(
            TABLE,
            new Options(filters, List.of(new OrderBy("createdAt", "desc")), limit, offset, null));
    return new Page(rows, db.count(TABLE, filters), limit, offset);
  }
}
