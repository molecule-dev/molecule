package dev.molecule;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.molecule.Database.Where;
import java.io.IOException;
import java.sql.SQLException;
import java.time.*;
import java.util.*;

public final class NotificationPreferences {
  public enum Channel {
    EMAIL("email"),
    PUSH("push"),
    SMS("sms"),
    IN_APP("inApp");
    private final String key;

    Channel(String key) {
      this.key = key;
    }

    public String key() {
      return key;
    }
  }

  public record Toggles(boolean email, boolean push, boolean sms, boolean inApp) {
    boolean enabled(Channel channel) {
      return switch (channel) {
        case EMAIL -> email;
        case PUSH -> push;
        case SMS -> sms;
        case IN_APP -> inApp;
      };
    }

    Toggles apply(Map<String, Boolean> patch) {
      return new Toggles(
          patch.getOrDefault("email", email),
          patch.getOrDefault("push", push),
          patch.getOrDefault("sms", sms),
          patch.getOrDefault("inApp", inApp));
    }
  }

  private static final Toggles DEFAULTS = new Toggles(true, true, true, true);
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final String TABLE = "notifications_preferences";
  private final Database db;
  private final Clock clock;

  public NotificationPreferences(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  public static Map<String, Map<String, Boolean>> parsePatch(Object body) {
    if (!(body instanceof Map<?, ?> object)) throw new IllegalArgumentException();
    var patch = new LinkedHashMap<String, Map<String, Boolean>>();
    for (var entry : object.entrySet()) {
      if (!(entry.getKey() instanceof String name)
          || name.isEmpty()
          || !(entry.getValue() instanceof Map<?, ?> fields)) throw new IllegalArgumentException();
      var partial = new LinkedHashMap<String, Boolean>();
      for (var item : fields.entrySet()) {
        if (!(item.getKey() instanceof String channel)
            || !Set.of("email", "push", "sms", "inApp").contains(channel)
            || !(item.getValue() instanceof Boolean value)) throw new IllegalArgumentException();
        partial.put(channel, value);
      }
      patch.put(name, partial);
    }
    return patch;
  }

  private static Where user(String userId) {
    return new Where("userId", "=", Objects.requireNonNull(userId));
  }

  private Map<String, Toggles> decode(Object value) throws IOException {
    return JSON.readValue(
        value instanceof String text ? text : JSON.writeValueAsString(value),
        new TypeReference<LinkedHashMap<String, Toggles>>() {});
  }

  public Map<String, Toggles> getPreferences(String userId) throws SQLException, IOException {
    var row = db.findOne(TABLE, List.of(user(userId)));
    return row.isEmpty() ? Map.of() : decode(row.get().get("preferences"));
  }

  public boolean isEnabled(String userId, String type, Channel channel)
      throws SQLException, IOException {
    return getPreferences(userId).getOrDefault(type, DEFAULTS).enabled(channel);
  }

  public Map<String, Toggles> updatePreferences(
      String userId, Map<String, Map<String, Boolean>> patch) throws SQLException, IOException {
    var normalized = parsePatch(patch);
    var where = List.of(user(userId));
    for (int attempt = 0; attempt < 8; attempt++) {
      var row = db.findOne(TABLE, where);
      Object raw = row.isEmpty() ? null : row.get().get("preferences");
      var merged = raw == null ? new LinkedHashMap<String, Toggles>() : decode(raw);
      normalized.forEach(
          (type, values) -> merged.put(type, merged.getOrDefault(type, DEFAULTS).apply(values)));
      var packed = JSON.writeValueAsString(merged);
      if (row.isEmpty()) {
        var values = ResourceFields.row(where, clock);
        values.put("preferences", packed);
        try {
          db.create(TABLE, values);
          return merged;
        } catch (SQLException conflict) {
          if (db.getActiveTransaction().isPresent()
              || !("23505".equals(conflict.getSQLState())
                  || conflict.getErrorCode() == 19
                  || conflict.getErrorCode() == 1062)) throw conflict;
        }
      } else if (db.updateMany(
                  TABLE,
                  List.of(user(userId), new Where("preferences", "=", raw)),
                  Map.of("preferences", packed))
              .affected()
          == 1) return merged;
    }
    throw new SQLException("Concurrent notification preference updates");
  }
}
