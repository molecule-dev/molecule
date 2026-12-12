package dev.molecule;

import com.fasterxml.jackson.annotation.JsonProperty;
import dev.molecule.Database.Where;
import java.sql.SQLException;
import java.time.*;
import java.util.*;

public final class Streaks {
  public record Config(
      @JsonProperty("activity_kind") String activityKind,
      @JsonProperty("reset_after_hours") Double resetAfterHours,
      @JsonProperty("freezes_per_period") Integer freezesPerPeriod) {
    double window() {
      return Objects.requireNonNullElse(resetAfterHours, 24.0) * 3600000;
    }

    int cap() {
      return Objects.requireNonNullElse(freezesPerPeriod, 0);
    }
  }

  public record State(
      @JsonProperty("user_id") String userId,
      @JsonProperty("activity_kind") String activityKind,
      @JsonProperty("current_streak") int current,
      @JsonProperty("longest_streak") int longest,
      @JsonProperty("last_activity_date") String last,
      @JsonProperty("freezes_used") int freezes) {}

  public record Update(State state, boolean freezeConsumed, boolean reset) {}

  public record Context(String activityKind, String userId) {}

  @FunctionalInterface
  public interface Resolver {
    Config resolve(Context context) throws Exception;
  }

  private final java.util.concurrent.atomic.AtomicReference<Resolver> resolver =
      new java.util.concurrent.atomic.AtomicReference<>();
  private static final String TABLE = "streaks";
  private final Database db;
  private final Clock clock;

  public Streaks(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  public void setStreakConfigResolver(Resolver value) {
    resolver.set(value);
  }

  public Optional<Resolver> getStreakConfigResolver() {
    return Optional.ofNullable(resolver.get());
  }

  public boolean clearStreakConfigResolver() {
    return resolver.getAndSet(null) != null;
  }

  public Config resolveStreakConfig(Context ctx) {
    var custom = resolver.get();
    if (custom != null) {
      try {
        var overrides = custom.resolve(ctx);
        return new Config(
            ctx.activityKind(), overrides.resetAfterHours(), overrides.freezesPerPeriod());
      } catch (Exception invalid) {
        if (invalid instanceof InterruptedException) Thread.currentThread().interrupt();
        System.getLogger(Streaks.class.getName())
            .log(
                System.Logger.Level.WARNING,
                "streak config resolver threw; using platform defaults");
      }
    }
    return new Config(ctx.activityKind(), null, null);
  }

  private static String stamp(Instant now) {
    return new java.time.format.DateTimeFormatterBuilder()
        .appendInstant(3)
        .toFormatter()
        .format(now);
  }

  public static State initialState(String user, String kind, Instant when) {
    return new State(user, kind, 1, 1, stamp(when), 0);
  }

  private static State empty(String user, String kind) {
    return new State(user, kind, 0, 0, null, 0);
  }

  public static Update computeStreakUpdate(State previous, Config config, Instant when) {
    if (previous == null || previous.last() == null)
      return new Update(
          initialState(previous == null ? "" : previous.userId(), config.activityKind(), when),
          false,
          false);
    long delta = when.toEpochMilli() - Instant.parse(previous.last()).toEpochMilli();
    if (delta < 0) return new Update(previous, false, false);
    boolean same = delta < config.window();
    boolean gap = delta >= config.window() * 2;
    boolean freeze = gap && previous.freezes() < config.cap();
    boolean reset = gap && !freeze;
    int current = reset ? 1 : previous.current() + (same ? 0 : 1);
    int used = reset ? 0 : previous.freezes() + (freeze ? 1 : 0);
    return new Update(
        new State(
            previous.userId(),
            previous.activityKind(),
            current,
            Math.max(previous.longest(), current),
            stamp(when),
            used),
        freeze,
        reset);
  }

  public static Update consumeFreezeUpdate(State state, Config config) {
    if (state.freezes() >= config.cap()) return new Update(state, false, false);
    return new Update(
        new State(
            state.userId(),
            state.activityKind(),
            state.current(),
            state.longest(),
            state.last(),
            state.freezes() + 1),
        true,
        false);
  }

  public static boolean isStale(State state, Config config, Instant now) {
    return state.last() != null
        && now.toEpochMilli() - Instant.parse(state.last()).toEpochMilli() >= config.window() * 2;
  }

  private static List<Where> where(String user, String kind) {
    return List.of(new Where("user_id", "=", user), new Where("activity_kind", "=", kind));
  }

  private static int number(Map<String, Object> row, String key) {
    return ((Number) row.get(key)).intValue();
  }

  private static State state(Map<String, Object> row) {
    return new State(
        (String) row.get("user_id"),
        (String) row.get("activity_kind"),
        number(row, "current_streak"),
        number(row, "longest_streak"),
        (String) row.get("last_activity_date"),
        number(row, "freezes_used"));
  }

  public State getStreak(String user, String kind) throws SQLException {
    return db.findOne(TABLE, where(user, kind)).map(Streaks::state).orElse(empty(user, kind));
  }

  public Update recordActivity(String user, Config config, Instant at) throws SQLException {
    var when = Objects.requireNonNullElseGet(at, clock::instant);
    var keys = where(user, config.activityKind());
    var existing = db.findOne(TABLE, keys);
    if (existing.isEmpty()) {
      var initial = initialState(user, config.activityKind(), when);
      var data = ResourceFields.row(keys, clock);
      data.putAll(
          Map.of(
              "current_streak",
              1,
              "longest_streak",
              1,
              "last_activity_date",
              initial.last(),
              "freezes_used",
              0));
      db.create(TABLE, data);
      return new Update(initial, false, false);
    }
    var row = existing.get();
    var update = computeStreakUpdate(state(row), config, when);
    var next = update.state();
    persist(
        row,
        Map.of(
            "current_streak",
            next.current(),
            "longest_streak",
            next.longest(),
            "freezes_used",
            next.freezes(),
            "last_activity_date",
            next.last()));
    return update;
  }

  private void persist(Map<String, Object> row, Map<String, Object> values) throws SQLException {
    var filters =
        List.of(
            new Where("id", "=", row.get("id")),
            new Where("freezes_used", "=", row.get("freezes_used")),
            new Where("current_streak", "=", row.get("current_streak")),
            new Where(
                "last_activity_date",
                row.get("last_activity_date") == null ? "is_null" : "=",
                row.get("last_activity_date")));
    if (db.updateMany(TABLE, filters, values).affected() != 1)
      throw new SQLException("Concurrent streak update");
  }

  public Update consumeFreeze(String user, Config config) throws SQLException {
    var existing = db.findOne(TABLE, where(user, config.activityKind()));
    if (existing.isEmpty()) return new Update(empty(user, config.activityKind()), false, false);
    var row = existing.get();
    var update = consumeFreezeUpdate(state(row), config);
    if (update.freezeConsumed()) persist(row, Map.of("freezes_used", update.state().freezes()));
    return update;
  }

  public boolean auditStreak(String user, Config config, Instant now) throws SQLException {
    var existing = db.findOne(TABLE, where(user, config.activityKind()));
    if (existing.isEmpty()
        || !isStale(
            state(existing.get()), config, Objects.requireNonNullElseGet(now, clock::instant)))
      return false;
    persist(existing.get(), Map.of("current_streak", 0, "freezes_used", 0));
    return true;
  }
}
