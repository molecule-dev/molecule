package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import dev.molecule.Database.*;
import dev.molecule.NotificationCenter.*;
import dev.molecule.NotificationCenter.NotificationPreferences;
import java.sql.SQLException;
import java.time.*;
import java.util.*;
import java.util.concurrent.Callable;

public final class DatabaseNotifications implements NotificationCenter.Provider {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final java.time.format.DateTimeFormatter TIME =
      new java.time.format.DateTimeFormatterBuilder().appendInstant(3).toFormatter();
  private final Database database;
  private final String table, prefs;

  public DatabaseNotifications(Database database) {
    this(database, "notifications", "notification_preferences");
  }

  public DatabaseNotifications(Database database, String table, String prefs) {
    this.database = database;
    this.table = table;
    this.prefs = prefs;
  }

  private static <T> T execute(Callable<T> work) {
    try {
      return work.call();
    } catch (RuntimeException e) {
      throw e;
    } catch (Exception e) {
      throw new IllegalStateException("Notification storage failed", e);
    }
  }

  private static <T> T object(Object raw, TypeReference<T> type) {
    if (raw == null) return null;
    try {
      var node = raw instanceof String text ? JSON.readTree(text) : JSON.<JsonNode>valueToTree(raw);
      return node != null && node.isObject() ? JSON.convertValue(node, type) : null;
    } catch (java.io.IOException | IllegalArgumentException malformed) {
      return null;
    }
  }

  private static boolean bool(Object value) {
    return Boolean.TRUE.equals(value) || value instanceof Number n && n.intValue() != 0;
  }

  private static Notification decode(Map<String, Object> r) {
    return new Notification(
        (String) r.get("id"),
        (String) r.get("user_id"),
        (String) r.get("type"),
        (String) r.get("title"),
        (String) r.get("body"),
        bool(r.get("read")),
        object(r.get("data"), new TypeReference<Map<String, Object>>() {}),
        Instant.parse((String) r.get("created_at")));
  }

  private static Where owner(String user) {
    return new Where("user_id", "=", Objects.requireNonNull(user));
  }

  private static List<Where> owned(String user, String id) {
    return List.of(new Where("id", "=", id), owner(user));
  }

  private static List<Where> unread(String user) {
    return List.of(owner(user), new Where("read", "=", false));
  }

  @Override
  public Notification send(String user, CreateNotification n) {
    return execute(
        () -> {
          var row = new LinkedHashMap<String, Object>();
          row.put("id", UUID.randomUUID().toString());
          row.put("user_id", user);
          row.put("type", n.type());
          row.put("title", n.title());
          row.put("body", n.body());
          row.put("read", false);
          row.put("data", n.data() == null ? null : JSON.writeValueAsString(n.data()));
          row.put("channels", n.channels() == null ? null : JSON.writeValueAsString(n.channels()));
          row.put("created_at", TIME.format(Instant.now()));
          var stored = database.create(table, row).data();
          return decode(stored == null ? row : stored);
        });
  }

  @Override
  public List<Notification> sendBulk(List<BulkNotification> batch) {
    if (batch.isEmpty()) return List.of();
    Callable<List<Notification>> work =
        () -> batch.stream().map(b -> send(b.userId(), b.notification())).toList();
    return database.hasPool() ? execute(() -> database.withTransaction(work)) : execute(work);
  }

  @Override
  public PaginatedResult<Notification> getAll(String user, NotificationQuery options) {
    var q = options == null ? new NotificationQuery(null, null, null, null) : options;
    var where = new ArrayList<>(List.of(owner(user)));
    if (q.read() != null) where.add(new Where("read", "=", q.read()));
    if (q.type() != null && !q.type().isEmpty()) where.add(new Where("type", "=", q.type()));
    var limit = Objects.requireNonNullElse(q.limit(), 50d);
    var offset = Objects.requireNonNullElse(q.offset(), 0d);
    var query =
        new Options(
            where,
            List.of(new OrderBy("created_at", "desc"), new OrderBy("id", "desc")),
            limit.intValue(),
            offset.intValue(),
            null);
    return execute(
        () ->
            new PaginatedResult<>(
                database.findMany(table, query).stream()
                    .map(DatabaseNotifications::decode)
                    .toList(),
                (double) database.count(table, where),
                offset,
                limit));
  }

  @Override
  public Double getUnreadCount(String user) {
    return execute(() -> (double) database.count(table, unread(user)));
  }

  @Override
  public Boolean markRead(String user, String id) {
    return execute(
        () -> database.updateMany(table, owned(user, id), Map.of("read", true)).affected() > 0);
  }

  @Override
  public void markAllRead(String user) {
    execute(() -> database.updateMany(table, unread(user), Map.of("read", true)));
  }

  @Override
  public Boolean delete(String user, String id) {
    return execute(() -> database.deleteMany(table, owned(user, id)).affected() > 0);
  }

  @Override
  public NotificationPreferences getPreferences(String user) {
    var r = execute(() -> database.findOne(prefs, List.of(owner(user)))).orElse(null);
    if (r == null) return new NotificationPreferences(true, true, false, new LinkedHashMap<>());
    var channels = object(r.get("channels"), new TypeReference<Map<String, Boolean>>() {});
    return new NotificationPreferences(
        bool(r.get("email")),
        bool(r.get("push")),
        bool(r.get("sms")),
        channels == null ? new LinkedHashMap<>() : channels);
  }

  @Override
  public void setPreferences(String user, NotificationPreferences patch) {
    execute(
        () -> {
          var where = List.of(owner(user));
          var fields = new LinkedHashMap<String, Object>();
          if (patch.email() != null) fields.put("email", patch.email());
          if (patch.push() != null) fields.put("push", patch.push());
          if (patch.sms() != null) fields.put("sms", patch.sms());
          if (patch.channels() != null)
            fields.put("channels", JSON.writeValueAsString(patch.channels()));
          if (database.findOne(prefs, where).isEmpty()) {
            var initial =
                new LinkedHashMap<String, Object>(
                    Map.of(
                        "id",
                        UUID.randomUUID().toString(),
                        "user_id",
                        user,
                        "email",
                        true,
                        "push",
                        true,
                        "sms",
                        false,
                        "channels",
                        "{}"));
            initial.putAll(fields);
            try {
              database.create(prefs, initial);
              return null;
            } catch (SQLException race) {
              if (database.findOne(prefs, where).isEmpty()) throw race;
            }
          }
          if (!fields.isEmpty()) database.updateMany(prefs, where, fields);
          return null;
        });
  }
}
