package dev.molecule;

import java.time.*;
import java.time.format.*;
import java.util.*;
import java.util.function.Predicate;
import java.util.stream.Collectors;

/** UTC recurrence expansion with inclusive lower bound and exclusive window end. */
public final class RecurringSchedule {
  private RecurringSchedule() {}

  private static final List<String> WEEK = List.of("MO", "TU", "WE", "TH", "FR", "SA", "SU");
  private static final DateTimeFormatter ISO =
      new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

  public record Rule(
      String frequency,
      String startDate,
      Integer interval,
      Integer count,
      String until,
      List<String> byDay,
      List<Integer> byMonthDay,
      List<Integer> byMonth) {
    public Rule {
      byDay = byDay == null ? List.of() : List.copyOf(byDay);
      byMonthDay = byMonthDay == null ? List.of() : List.copyOf(byMonthDay);
      byMonth = byMonth == null ? List.of() : List.copyOf(byMonth);
    }
  }

  private static Instant parse(String text, String message) {
    try {
      return Instant.ofEpochMilli((long) RankScore.toEpochMs(text));
    } catch (IllegalArgumentException ex) {
      throw new IllegalArgumentException(message, ex);
    }
  }

  private static <T> void check(List<T> values, String name, Predicate<T> valid) {
    for (var v : values)
      if (!valid.test(v))
        throw new IllegalArgumentException(
            "Invalid " + name + (name.equals("byDay") ? "" : " value") + ": " + v);
    if (new HashSet<>(values).size() != values.size())
      throw new IllegalArgumentException(
          "Duplicate "
              + name
              + " values: "
              + values.stream().map(Object::toString).collect(Collectors.joining(", ")));
  }

  public static void validateRule(Rule r) {
    if (r == null) throw new IllegalArgumentException("RecurrenceRule must be an object");
    if (r.frequency == null
        || !Set.of("DAILY", "WEEKLY", "MONTHLY", "YEARLY").contains(r.frequency))
      throw new IllegalArgumentException("Invalid frequency: " + r.frequency);
    parse(r.startDate, "Invalid startDate: " + r.startDate);
    if (r.interval != null && r.interval < 1)
      throw new IllegalArgumentException("interval must be a positive integer, got " + r.interval);
    if (r.count != null && r.count < 1)
      throw new IllegalArgumentException("count must be a positive integer, got " + r.count);
    if (r.until != null) parse(r.until, "Invalid until: " + r.until);
    check(r.byDay, "byDay", WEEK::contains);
    check(r.byMonthDay, "byMonthDay", i -> i != 0 && i >= -31 && i <= 31);
    check(r.byMonth, "byMonth", i -> i >= 1 && i <= 12);
  }

  public static Optional<String> nextOccurrence(Rule r, String after, int max) {
    validateRule(r);
    var start =
        parse(after == null ? r.startDate : after, "after must be a valid ISO date string or Date");
    return max < 1 ? Optional.empty() : expand(r, start, Instant.MAX, 1).stream().findFirst();
  }

  public static Optional<String> nextOccurrence(Rule r) {
    return nextOccurrence(r, null, 1000);
  }

  public static List<String> expandOccurrences(Rule r, String start, String end) {
    return expandOccurrences(r, start, end, 1000);
  }

  public static List<String> expandOccurrences(Rule r, String start, String end, int max) {
    validateRule(r);
    String message = "OccurrenceWindow.start and end must be valid ISO date strings";
    return expand(r, parse(start, message), parse(end, message), max);
  }

  private static List<String> expand(Rule r, Instant lower, Instant end, int max) {
    if (!end.isAfter(lower)) return List.of();
    var seed = parse(r.startDate, "Invalid startDate").atOffset(ZoneOffset.UTC);
    var until = r.until == null ? Instant.MAX : parse(r.until, "Invalid until");
    long interval = r.interval == null ? 1 : r.interval;
    var days = r.byMonthDay.isEmpty() ? List.of(seed.getDayOfMonth()) : r.byMonthDay;
    var months = r.byMonth.isEmpty() ? List.of(seed.getMonthValue()) : r.byMonth;
    var week = seed.minusDays(seed.getDayOfWeek().getValue() - 1L);
    var offsets =
        r.byDay.isEmpty()
            ? List.of(seed.getDayOfWeek().getValue() - 1)
            : r.byDay.stream().map(WEEK::indexOf).sorted().toList();
    var result = new ArrayList<String>();
    int yielded = 0;
    for (int block = 0; block < 100000; block++) {
      long step = block * interval;
      var candidates = new ArrayList<OffsetDateTime>();
      switch (r.frequency) {
        case "DAILY" -> candidates.add(seed.plusDays(step));
        case "WEEKLY" -> {
          var monday = week.plusWeeks(step);
          for (int offset : offsets) candidates.add(monday.plusDays(offset));
        }
        default -> {
          var base = YearMonth.from(seed);
          var targets =
              r.frequency.equals("MONTHLY")
                  ? List.of(base.plusMonths(step))
                  : months.stream().map(m -> base.plusYears(step).withMonth(m)).toList();
          for (var month : targets)
            for (int day : days) {
              int resolved = day > 0 ? day : month.lengthOfMonth() + day + 1;
              if (!month.isValidDay(resolved)) continue;
              var date = month.atDay(resolved);
              if (!r.byDay.isEmpty()
                  && !r.byDay.contains(WEEK.get(date.getDayOfWeek().getValue() - 1))) continue;
              candidates.add(date.atTime(seed.toOffsetTime()));
            }
          Collections.sort(candidates);
        }
      }
      for (var candidate : candidates) {
        if (candidate.isBefore(seed)) continue;
        var date = candidate.toInstant();
        if (!date.isBefore(end) || date.isAfter(until)) return result;
        if (!date.isBefore(lower)) {
          result.add(ISO.format(date));
          if (result.size() >= max) return result;
        }
        if (r.count != null && ++yielded >= r.count) return result;
      }
    }
    return result;
  }
}
