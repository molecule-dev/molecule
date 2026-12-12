package dev.molecule;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.util.*;
import java.util.regex.*;

public final class Tasks {
  public record Task(
      String id,
      String title,
      String description,
      int priority,
      @JsonProperty("due_date") String dueDate,
      @JsonProperty("due_time") String dueTime,
      @JsonProperty("parent_id") String parentId,
      @JsonProperty("recurrence_rule") String recurrenceRule,
      String recurring,
      boolean completed,
      @JsonProperty("completed_at") String completedAt,
      @JsonSerialize(using = JsonNumber.class) Double position,
      @JsonProperty("created_at") String createdAt,
      @JsonProperty("updated_at") String updatedAt) {}

  public record Position(String id, double position) {}

  public record Query(
      String parentId,
      boolean rootsOnly,
      Boolean completed,
      String dueDate,
      String filter,
      Integer limit,
      Integer offset) {}

  private static final Pattern REPEAT =
      Pattern.compile("(?i)^every\\s+\\d+\\s+(day|week|month|year)s?$");
  private static final String TABLE = "tasks";
  private final Database db;
  private final Clock clock;

  public Tasks(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  private static String recurring(String rule) {
    if (rule == null) return null;
    var m = REPEAT.matcher(rule);
    if (!m.matches()) return null;
    var unit = m.group(1).toLowerCase(Locale.ROOT);
    return unit.equals("day") ? "daily" : unit + "ly";
  }

  private static int priority(Object n) {
    return n instanceof Number num && num.intValue() >= 1 && num.intValue() <= 4
        ? num.intValue()
        : 4;
  }

  public static Task toTask(Map<String, Object> row) {
    var date = (String) row.get("due_date");
    var rule = (String) row.get("recurrence_rule");
    var completed = row.get("is_completed");
    return new Task(
        (String) row.get("id"),
        (String) row.get("title"),
        (String) row.get("description"),
        priority(row.get("priority")),
        date == null ? null : date.substring(0, Math.min(date.length(), 10)),
        (String) row.get("due_time"),
        (String) row.get("parent_id"),
        rule,
        recurring(rule),
        Boolean.TRUE.equals(completed) || completed instanceof Number n && n.intValue() != 0,
        (String) row.get("completed_at"),
        Double.valueOf(Objects.toString(row.get("position"), "0")),
        Objects.toString(row.get("created_at"), ""),
        Objects.toString(row.get("updated_at"), ""));
  }

  private static Where owner(String user) {
    return new Where("owner_id", "=", Objects.requireNonNull(user));
  }

  public List<Task> listTasksForOwner(String user, Query q) throws SQLException {
    var filters = new ArrayList<>(List.of(owner(user)));
    if (q.rootsOnly()) filters.add(new Where("parent_id", "is_null", null));
    else if (q.parentId() != null) filters.add(new Where("parent_id", "=", q.parentId()));
    if (q.completed() != null) filters.add(new Where("is_completed", "=", q.completed()));
    if (q.dueDate() != null) filters.add(new Where("due_date", "=", q.dueDate()));
    if ("today".equals(q.filter()) || "upcoming".equals(q.filter())) {
      filters.add(
          "today".equals(q.filter())
              ? new Where("due_date", "=", LocalDate.now(clock.withZone(ZoneOffset.UTC)).toString())
              : new Where("due_date", "is_not_null", null));
      filters.add(new Where("is_completed", "=", false));
    }
    return db
        .findMany(
            TABLE,
            new Options(
                filters,
                List.of(new OrderBy("priority", "desc"), new OrderBy("position", "asc")),
                q.limit(),
                q.offset(),
                null))
        .stream()
        .map(Tasks::toTask)
        .toList();
  }

  public Optional<Task> getTaskForOwner(String id, String user) throws SQLException {
    return db.findOne(TABLE, List.of(owner(user), new Where("id", "=", id))).map(Tasks::toTask);
  }

  public Task createTaskForOwner(String user, Map<String, Object> data) throws SQLException {
    var row = new LinkedHashMap<String, Object>();
    row.put("owner_id", Objects.requireNonNull(user));
    for (String k :
        List.of("title", "description", "parent_id", "due_date", "due_time", "recurrence_rule"))
      row.put(k, data.get(k));
    row.put("priority", priority(data.get("priority")));
    row.put("position", data.getOrDefault("position", 0));
    row.put("is_completed", false);
    row.put("completed_at", null);
    String now = HttpAnalytics.iso(clock.instant());
    row.put("created_at", now);
    row.put("updated_at", now);
    return toTask(db.create(TABLE, row).data());
  }

  public Optional<Task> updateTaskForOwner(String id, String user, Map<String, Object> data)
      throws SQLException {
    var existing = getTaskForOwner(id, user);
    if (existing.isEmpty()) return existing;
    var patch = new LinkedHashMap<String, Object>();
    for (String key :
        List.of(
            "title",
            "description",
            "parent_id",
            "priority",
            "due_date",
            "due_time",
            "recurrence_rule",
            "position",
            "is_completed")) if (data.containsKey(key)) patch.put(key, data.get(key));
    if (patch.containsKey("priority")) patch.put("priority", priority(patch.get("priority")));
    if (patch.get("is_completed") instanceof Boolean value && value != existing.get().completed())
      patch.put("completed_at", value ? HttpAnalytics.iso(clock.instant()) : null);
    if (!patch.isEmpty()) db.updateById(TABLE, id, patch);
    return getTaskForOwner(id, user);
  }

  public boolean deleteTaskForOwner(String id, String user) throws SQLException {
    if (getTaskForOwner(id, user).isEmpty()) return false;
    db.deleteById(TABLE, id);
    return true;
  }

  public int reorderTasksForOwner(String user, List<Position> items) throws SQLException {
    int count = 0;
    for (var item : items)
      if (getTaskForOwner(item.id(), user).isPresent()) {
        db.updateById(TABLE, item.id(), Map.of("position", item.position()));
        count++;
      }
    return count;
  }
}
