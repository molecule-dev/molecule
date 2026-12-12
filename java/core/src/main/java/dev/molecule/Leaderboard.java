package dev.molecule;

import com.fasterxml.jackson.annotation.*;
import dev.molecule.Database.Where;
import java.sql.SQLException;
import java.time.*;
import java.util.*;

public final class Leaderboard {
  public enum Aggregation {
    SUM,
    MAX,
    COUNT,
    LATEST
  }

  public enum TieBreak {
    EARLIEST,
    USER_ID,
    NONE
  }

  public sealed interface Window permits Period, CustomWindow {}

  public enum Period implements Window {
    DAILY,
    WEEKLY,
    MONTHLY,
    ALL_TIME
  }

  public record CustomWindow(Instant start, Instant end) implements Window {}

  public record ResolvedWindow(Instant start, Instant end) {}

  public record Options(
      String metric,
      Window window,
      String scopeKey,
      TieBreak tieBreak,
      Integer limit,
      Integer offset,
      Instant now) {}

  public record Event(String userId, double value, Instant when, String scopeKey) {}

  @JsonInclude(JsonInclude.Include.NON_NULL)
  public record Entry(
      @JsonProperty("user_id") String userId, int rank, double score, Boolean tied) {}

  private final Database db;
  private final Clock clock;
  private static final String EVENTS = "leaderboard_events", ROLLUPS = "leaderboard_rollups";

  public Leaderboard(BondRegistry registry) {
    this(new Database(registry), Clock.systemUTC());
  }

  public Leaderboard(Database db, Clock clock) {
    this.db = db;
    this.clock = clock;
  }

  public static ResolvedWindow resolveWindow(Window kind, Instant now) {
    if (kind instanceof CustomWindow window) {
      if (window.start() == null)
        throw new IllegalArgumentException("CustomWindow.start must be a valid Date");
      if (window.end() == null)
        throw new IllegalArgumentException("CustomWindow.end must be a valid Date");
      if (!window.end().isAfter(window.start()))
        throw new IllegalArgumentException("CustomWindow.end must be strictly after start");
      return new ResolvedWindow(window.start(), window.end());
    }
    var day = now.atZone(ZoneOffset.UTC).toLocalDate();
    if (kind == Period.ALL_TIME) return new ResolvedWindow(null, null);
    if (kind == Period.WEEKLY) day = day.with(DayOfWeek.MONDAY);
    else if (kind == Period.MONTHLY) day = day.withDayOfMonth(1);
    else if (kind != Period.DAILY) throw new IllegalArgumentException("Unknown window: " + kind);
    var end =
        kind == Period.WEEKLY
            ? day.plusWeeks(1)
            : kind == Period.MONTHLY ? day.plusMonths(1) : day.plusDays(1);
    return new ResolvedWindow(
        day.atStartOfDay().toInstant(ZoneOffset.UTC), end.atStartOfDay().toInstant(ZoneOffset.UTC));
  }

  public static boolean isInWindow(Instant when, ResolvedWindow window) {
    return (window.start() == null || !when.isBefore(window.start()))
        && (window.end() == null || when.isBefore(window.end()));
  }

  private static final class Bucket {
    final String user;
    Instant first, last;
    double score;

    Bucket(String user) {
      this.user = user;
    }

    void add(Event item, Aggregation mode) {
      if (first == null || item.when().isBefore(first)) first = item.when();
      boolean latest = last == null || !item.when().isBefore(last);
      score =
          switch (mode) {
            case COUNT -> score + 1;
            case SUM -> score + item.value();
            case LATEST -> latest ? item.value() : score;
            case MAX -> last == null ? item.value() : Math.max(score, item.value());
          };
      if (latest) last = item.when();
    }
  }

  public List<Entry> computeLeaderboard(
      List<Event> events, Options options, Aggregation aggregation) {
    return compute(
        events,
        options,
        aggregation,
        resolveWindow(
            options.window(), Objects.requireNonNullElseGet(options.now(), clock::instant)));
  }

  private static List<Entry> compute(
      List<Event> events, Options options, Aggregation aggregation, ResolvedWindow window) {
    var buckets = new LinkedHashMap<String, Bucket>();
    for (var e : events)
      if (Objects.equals(e.scopeKey(), options.scopeKey()) && isInWindow(e.when(), window))
        buckets
            .computeIfAbsent(e.userId(), Bucket::new)
            .add(e, Objects.requireNonNullElse(aggregation, Aggregation.SUM));
    var sorted = new ArrayList<>(buckets.values());
    sorted.sort(
        (a, b) -> {
          if (a.score != b.score) return Double.compare(b.score, a.score);
          return switch (Objects.requireNonNullElse(options.tieBreak(), TieBreak.NONE)) {
            case EARLIEST -> a.first.compareTo(b.first);
            case USER_ID -> a.user.compareTo(b.user);
            case NONE -> 0;
          };
        });
    int offset = Math.max(0, Objects.requireNonNullElse(options.offset(), 0));
    int limit = Objects.requireNonNullElse(options.limit(), Integer.MAX_VALUE);
    if (limit < 0)
      throw new IllegalArgumentException("limit must be a non-negative integer, got " + limit);
    var entries = new ArrayList<Entry>();
    int rank = 0;
    for (int i = 0; i < sorted.size() && entries.size() < limit; i++) {
      var bucket = sorted.get(i);
      if (i == 0 || bucket.score != sorted.get(i - 1).score) rank = i + 1;
      boolean tied =
          rank != i + 1 || (i + 1 < sorted.size() && sorted.get(i + 1).score == bucket.score);
      if (i >= offset)
        entries.add(new Entry(bucket.user, rank, bucket.score, tied ? Boolean.TRUE : null));
    }
    return entries;
  }

  private static String stamp(Instant value) {
    return new java.time.format.DateTimeFormatterBuilder()
        .appendInstant(3)
        .toFormatter()
        .format(value);
  }

  public void recordMetric(String user, String metric, double value, Instant when, String scope)
      throws SQLException {
    if (!Double.isFinite(value))
      throw new IllegalArgumentException("recordMetric value must be finite, got " + value);
    var fields = new LinkedHashMap<String, Object>();
    fields.put("user_id", user);
    fields.put("metric", metric);
    fields.put("value", value);
    fields.put("scope_key", scope);
    fields.put("occurred_at", stamp(Objects.requireNonNullElseGet(when, clock::instant)));
    db.create(EVENTS, fields);
  }

  private static Where scope(String key) {
    return new Where("scope_key", key == null ? "is_null" : "=", key);
  }

  private List<Event> fetch(Options o, ResolvedWindow w) throws SQLException {
    var filters = new ArrayList<Where>();
    filters.add(new Where("metric", "=", o.metric()));
    if (w.start() != null) filters.add(new Where("occurred_at", ">=", stamp(w.start())));
    if (w.end() != null) filters.add(new Where("occurred_at", "<", stamp(w.end())));
    filters.add(scope(o.scopeKey()));
    return db.findMany(EVENTS, new Database.Options(filters, null, null, null, null)).stream()
        .map(
            r ->
                new Event(
                    (String) r.get("user_id"),
                    ((Number) r.get("value")).doubleValue(),
                    Instant.parse((String) r.get("occurred_at")),
                    (String) r.get("scope_key")))
        .toList();
  }

  public List<Entry> getLeaderboard(Options options, Aggregation aggregation) throws SQLException {
    var w =
        resolveWindow(
            options.window(), Objects.requireNonNullElseGet(options.now(), clock::instant));
    return compute(fetch(options, w), options, aggregation, w);
  }

  public List<Entry> rollupLeaderboard(Options options, Aggregation aggregation) throws Exception {
    var full =
        new Options(
            options.metric(),
            options.window(),
            options.scopeKey(),
            options.tieBreak(),
            null,
            0,
            Objects.requireNonNullElseGet(options.now(), clock::instant));
    var w = resolveWindow(full.window(), full.now());
    String kind =
        full.window() instanceof Period p
            ? p.name().toLowerCase(Locale.ROOT).replace('_', '-')
            : "custom";
    String start = stamp(Objects.requireNonNullElse(w.start(), Instant.EPOCH));
    String end =
        stamp(Objects.requireNonNullElse(w.end(), Instant.ofEpochMilli(8640000000000000L)));
    return db.withTransaction(
        () -> {
          var ranked = compute(fetch(full, w), full, aggregation, w);
          db.deleteMany(
              ROLLUPS,
              List.of(
                  new Where("metric", "=", full.metric()),
                  new Where("window_kind", "=", kind),
                  new Where("window_start", "=", start),
                  scope(full.scopeKey())));
          for (var row : ranked) {
            var values = new LinkedHashMap<String, Object>();
            values.put("metric", full.metric());
            values.put("window_kind", kind);
            values.put("window_start", start);
            values.put("window_end", end);
            values.put("scope_key", full.scopeKey());
            values.put("user_id", row.userId());
            values.put("score", row.score());
            values.put("rank", row.rank());
            db.create(ROLLUPS, values);
          }
          return ranked;
        });
  }

  public void deleteEvents(String metric, String scopeKey) throws SQLException {
    var where = new ArrayList<Where>();
    where.add(new Where("metric", "=", metric));
    if (scopeKey != null) where.add(scope(scopeKey));
    db.deleteMany(EVENTS, where);
  }
}
