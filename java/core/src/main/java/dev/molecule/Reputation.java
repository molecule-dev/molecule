package dev.molecule;

import com.fasterxml.jackson.databind.*;
import dev.molecule.Database.*;
import java.sql.SQLException;
import java.time.*;
import java.time.format.DateTimeFormatterBuilder;
import java.util.*;

public final class Reputation {
  public record Score(String userId, int score, int level, String updatedAt) {}

  public record Event(
      String id,
      String userId,
      String kind,
      int delta,
      String sourceId,
      JsonNode metadata,
      String createdAt) {}

  public record Source(String sourceId, JsonNode metadata) {}

  public record Badge(String id, String userId, String kind, String awardedAt) {}

  public static final List<Integer> DEFAULT_LEVEL_THRESHOLDS = List.of(0, 100, 500, 1000, 5000);
  private static final String SCORES = "reputation_scores",
      EVENTS = "reputation_events",
      BADGES = "badges";
  private static final ObjectMapper JSON = new ObjectMapper();
  private final Database db;
  private final Clock clock;

  public Reputation(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  public static int computeLevel(double score, List<? extends Number> thresholds) {
    int level = 0;
    for (int i = 0; i < thresholds.size() && score >= thresholds.get(i).doubleValue(); i++)
      level = i;
    return level;
  }

  public static int computeLevel(double score) {
    return computeLevel(score, DEFAULT_LEVEL_THRESHOLDS);
  }

  private static Where user(String id) {
    return new Where("userId", "=", id);
  }

  private static String stamp(Instant when) {
    return new DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(when);
  }

  public Score getScore(String id) throws SQLException {
    return db.findOne(SCORES, List.of(user(id)))
        .map(row -> JSON.convertValue(row, Score.class))
        .orElse(new Score(id, 0, 0, stamp(Instant.EPOCH)));
  }

  public Score recordEvent(String id, String kind, int delta, Source source) throws Exception {
    return db.withTransaction(
        () -> {
          String time = stamp(clock.instant());
          var data = new LinkedHashMap<String, Object>();
          data.put("userId", id);
          data.put("kind", kind);
          data.put("delta", delta);
          data.put("sourceId", source == null ? null : source.sourceId());
          data.put(
              "metadata",
              source == null || source.metadata() == null
                  ? null
                  : JSON.writeValueAsString(source.metadata()));
          data.put("createdAt", time);
          db.create(EVENTS, data);
          var before = db.findOne(SCORES, List.of(user(id)));
          int previous = before.map(row -> ((Number) row.get("score")).intValue()).orElse(0);
          int score = Math.addExact(previous, delta);
          int level = computeLevel(score);
          if (before.isEmpty())
            db.create(
                SCORES, Map.of("userId", id, "score", score, "level", level, "updatedAt", time));
          else if (db.updateMany(
                      SCORES,
                      List.of(user(id), new Where("score", "=", previous)),
                      Map.of("score", score, "level", level, "updatedAt", time))
                  .affected()
              != 1) throw new SQLException("Concurrent reputation update");
          return new Score(id, score, level, time);
        });
  }

  public List<Event> getEvents(String id, Integer limit) throws java.io.IOException, SQLException {
    var events = new ArrayList<Event>();
    for (var row :
        db.findMany(
            EVENTS,
            new Options(
                List.of(user(id)),
                List.of(new OrderBy("createdAt", "desc")),
                Objects.requireNonNullElse(limit, 50),
                null,
                null))) {
      var item = new LinkedHashMap<>(row);
      if (item.get("metadata") instanceof String text) item.put("metadata", JSON.readTree(text));
      events.add(JSON.convertValue(item, Event.class));
    }
    return events;
  }

  private static List<Where> badge(String id, String kind) {
    return List.of(user(id), new Where("kind", "=", kind));
  }

  public Badge awardBadge(String id, String kind) throws SQLException {
    var row =
        ResourceFields.add(
            db,
            BADGES,
            badge(id, kind),
            Map.of("userId", id, "kind", kind, "awardedAt", stamp(clock.instant())));
    return JSON.convertValue(row, Badge.class);
  }

  public List<Badge> listBadges(String id) throws SQLException {
    return db
        .findMany(
            BADGES,
            new Options(
                List.of(user(id)), List.of(new OrderBy("awardedAt", "desc")), null, null, null))
        .stream()
        .map(row -> JSON.convertValue(row, Badge.class))
        .toList();
  }

  public boolean revokeBadge(String id, String kind) throws SQLException {
    return db.deleteMany(BADGES, badge(id, kind)).affected() > 0;
  }
}
