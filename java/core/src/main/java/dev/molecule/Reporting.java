package dev.molecule;

import java.util.*;

/** Application-scoped facade for @molecule/api-reporting. */
public final class Reporting extends RequiredBond<Reporting.Provider> {
  public sealed interface Query permits AggregateQuery, TimeSeriesQuery {}

  public record Measure(String field, String function, String alias) {}

  public record Filter(String field, String operator, Object value) {}

  public record OrderBy(String field, String direction) {}

  public record AggregateQuery(
      String table,
      List<Measure> measures,
      List<String> dimensions,
      List<Filter> filters,
      List<Filter> having,
      List<OrderBy> orderBy,
      Double limit)
      implements Query {}

  public record AggregateResult(List<Map<String, Object>> rows, Double total) {}

  public record TimeSeriesQuery(
      String table,
      String dateField,
      String interval,
      List<Measure> measures,
      List<Filter> filters,
      java.time.Instant startDate,
      java.time.Instant endDate)
      implements Query {}

  public record TimeSeriesPoint(String date, Map<String, Double> values) {}

  public record TimeSeriesResult(List<TimeSeriesPoint> points, String interval) {}

  public record ScheduledReport(
      String name, Query query, String format, String schedule, List<String> recipients) {}

  public interface Provider {
    AggregateResult aggregate(AggregateQuery query);

    TimeSeriesResult timeSeries(TimeSeriesQuery query);

    byte[] export(Query query, String format);

    String schedule(ScheduledReport report);

    void cancelSchedule(String scheduleId);
  }

  public Reporting(BondRegistry registry) {
    super(
        registry,
        "reporting",
        Provider.class,
        "Reporting provider not configured. Call setProvider() first.",
        true);
  }

  public AggregateResult aggregate(AggregateQuery query) {
    return getProvider().aggregate(query);
  }

  public TimeSeriesResult timeSeries(TimeSeriesQuery query) {
    return getProvider().timeSeries(query);
  }

  public byte[] exportReport(Query query, String format) {
    return getProvider().export(query, format);
  }

  public String scheduleReport(ScheduledReport report) {
    return getProvider().schedule(report);
  }

  public void cancelSchedule(String scheduleId) {
    getProvider().cancelSchedule(scheduleId);
  }
}
