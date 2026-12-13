using System.Globalization;

namespace Molecule.Utilities;

public sealed record RecurrenceRule(
  string Frequency,
  string StartDate,
  int? Interval = null,
  string[]? ByDay = null,
  int[]? ByMonthDay = null,
  int[]? ByMonth = null,
  int? Count = null,
  string? Until = null);

public sealed record OccurrenceWindow(string Start, string End);

public sealed record OccurrenceOptions(int? MaxOccurrences = null);

public static class RecurringSchedule
{
  private static readonly string[] WeekdayCodes = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  private static readonly string[] IsoOrder = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
  private static readonly HashSet<string> ValidWeekdays = new(WeekdayCodes, StringComparer.Ordinal);
  private const int DefaultMaxOccurrences = 1000;
  private const int HardCeiling = 100_000;

  private static bool TryParseIso(string? value, out DateTimeOffset result)
  {
    if (string.IsNullOrWhiteSpace(value))
    {
      result = default;
      return false;
    }
    return DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out result);
  }

  private static string FormatIso(DateTimeOffset value) =>
    value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  public static void ValidateRule(RecurrenceRule? rule)
  {
    if (rule is null) throw new ArgumentException("RecurrenceRule must be an object");
    if (rule.Frequency is not ("DAILY" or "WEEKLY" or "MONTHLY" or "YEARLY"))
      throw new ArgumentException($"Invalid frequency: {rule.Frequency}");
    if (!TryParseIso(rule.StartDate, out _))
      throw new ArgumentException($"Invalid startDate: {rule.StartDate}");
    if (rule.Interval is { } interval && interval < 1)
      throw new ArgumentException($"interval must be a positive integer, got {interval}");
    if (rule.Count is { } count && count < 1)
      throw new ArgumentException($"count must be a positive integer, got {count}");
    if (rule.Until is not null && !TryParseIso(rule.Until, out _))
      throw new ArgumentException($"Invalid until: {rule.Until}");
    if (rule.ByDay is not null)
    {
      foreach (var d in rule.ByDay)
        if (!ValidWeekdays.Contains(d)) throw new ArgumentException($"Invalid byDay: {d}");
      if (rule.ByDay.Distinct(StringComparer.Ordinal).Count() != rule.ByDay.Length)
        throw new ArgumentException($"Duplicate byDay values: {string.Join(", ", rule.ByDay)}");
    }
    if (rule.ByMonthDay is not null)
    {
      foreach (var d in rule.ByMonthDay)
        if (d == 0 || d < -31 || d > 31) throw new ArgumentException($"Invalid byMonthDay value: {d}");
      if (rule.ByMonthDay.Distinct().Count() != rule.ByMonthDay.Length)
        throw new ArgumentException($"Duplicate byMonthDay values: {string.Join(", ", rule.ByMonthDay)}");
    }
    if (rule.ByMonth is not null)
    {
      foreach (var m in rule.ByMonth)
        if (m < 1 || m > 12) throw new ArgumentException($"Invalid byMonth value: {m}");
      if (rule.ByMonth.Distinct().Count() != rule.ByMonth.Length)
        throw new ArgumentException($"Duplicate byMonth values: {string.Join(", ", rule.ByMonth)}");
    }
  }

  public static string? NextOccurrence(RecurrenceRule rule, string? after = null, OccurrenceOptions? options = null)
  {
    ValidateRule(rule);
    DateTimeOffset lower;
    if (after is null)
    {
      TryParseIso(rule.StartDate, out lower);
    }
    else if (!TryParseIso(after, out lower))
    {
      throw new ArgumentException("after must be a valid ISO date string or Date");
    }
    var max = options?.MaxOccurrences ?? DefaultMaxOccurrences;
    if (max < 1) return null;
    foreach (var occ in IterateOccurrences(rule))
    {
      if (occ >= lower) return FormatIso(occ);
    }
    return null;
  }

  public static string[] ExpandOccurrences(RecurrenceRule rule, OccurrenceWindow window, OccurrenceOptions? options = null)
  {
    ValidateRule(rule);
    if (!TryParseIso(window.Start, out var start) || !TryParseIso(window.End, out var end))
      throw new ArgumentException("OccurrenceWindow.start and end must be valid ISO date strings");
    if (end <= start) return [];
    var max = options?.MaxOccurrences ?? DefaultMaxOccurrences;
    if (max < 1) return [];
    List<string> results = [];
    foreach (var occ in IterateOccurrences(rule))
    {
      if (occ >= end) break;
      if (occ >= start)
      {
        results.Add(FormatIso(occ));
        if (results.Count >= max) break;
      }
    }
    return results.ToArray();
  }

  private static IEnumerable<DateTimeOffset> IterateOccurrences(RecurrenceRule rule)
  {
    TryParseIso(rule.StartDate, out var seed);
    var interval = rule.Interval ?? 1;
    var count = rule.Count;
    DateTimeOffset? until = rule.Until is not null && TryParseIso(rule.Until, out var u) ? u : null;
    var yielded = 0;

    switch (rule.Frequency)
    {
      case "DAILY":
        for (var i = 0; i < HardCeiling; i++)
        {
          var d = seed.AddDays((long)i * interval);
          if (until is { } uDate && d > uDate) yield break;
          yield return d;
          yielded++;
          if (count is { } c && yielded >= c) yield break;
        }
        yield break;

      case "WEEKLY":
        {
          var days = rule.ByDay is { Length: > 0 } ? rule.ByDay : [WeekdayCode(seed)];
          var weekAnchor = StartOfIsoWeekUtc(seed);
          var offsets = days.Select(d => Array.IndexOf(IsoOrder, d)).OrderBy(x => x).ToArray();
          for (var block = 0; block < HardCeiling; block++)
          {
            var blockStart = weekAnchor.AddDays((long)block * interval * 7);
            foreach (var offset in offsets)
            {
              var d = WithClockFrom(blockStart.AddDays(offset), seed);
              if (d < seed) continue;
              if (until is { } uDate && d > uDate) yield break;
              yield return d;
              yielded++;
              if (count is { } c && yielded >= c) yield break;
            }
          }
          yield break;
        }

      case "MONTHLY":
        {
          var days = rule.ByMonthDay is { Length: > 0 } ? rule.ByMonthDay : [seed.Day];
          var seedYear = seed.Year;
          var seedMonth0 = seed.Month - 1;
          for (var block = 0; block < HardCeiling; block++)
          {
            var monthIdx = seedMonth0 + block * interval;
            var year = seedYear + monthIdx / 12;
            var month = monthIdx % 12 + 1;
            List<int> dayValues = [];
            foreach (var d in days)
            {
              var resolved = ResolveMonthDay(year, month, d);
              if (resolved is { } r) dayValues.Add(r);
            }
            dayValues.Sort();
            foreach (var day in dayValues)
            {
              var occ = WithClockFrom(new DateTimeOffset(year, month, day, 0, 0, 0, TimeSpan.Zero), seed);
              if (occ < seed) continue;
              if (until is { } uDate && occ > uDate) yield break;
              if (rule.ByDay is { Length: > 0 } && !rule.ByDay.Contains(WeekdayCode(occ), StringComparer.Ordinal)) continue;
              yield return occ;
              yielded++;
              if (count is { } c && yielded >= c) yield break;
            }
          }
          yield break;
        }

      case "YEARLY":
        {
          var months = rule.ByMonth is { Length: > 0 } ? rule.ByMonth.OrderBy(m => m).ToArray() : [seed.Month];
          var days = rule.ByMonthDay is { Length: > 0 } ? rule.ByMonthDay : [seed.Day];
          for (var block = 0; block < HardCeiling; block++)
          {
            var year = seed.Year + block * interval;
            List<DateTimeOffset> candidates = [];
            foreach (var month in months)
            {
              foreach (var d in days)
              {
                var resolved = ResolveMonthDay(year, month, d);
                if (resolved is not { } r) continue;
                var candidate = WithClockFrom(new DateTimeOffset(year, month, r, 0, 0, 0, TimeSpan.Zero), seed);
                if (candidate < seed) continue;
                if (rule.ByDay is { Length: > 0 } && !rule.ByDay.Contains(WeekdayCode(candidate), StringComparer.Ordinal)) continue;
                candidates.Add(candidate);
              }
            }
            candidates.Sort();
            foreach (var occ in candidates)
            {
              if (until is { } uDate && occ > uDate) yield break;
              yield return occ;
              yielded++;
              if (count is { } c && yielded >= c) yield break;
            }
          }
          yield break;
        }
    }
  }

  private static string WeekdayCode(DateTimeOffset d) => WeekdayCodes[(int)d.DayOfWeek];

  private static DateTimeOffset StartOfIsoWeekUtc(DateTimeOffset d)
  {
    var isoOffsetFromMon = ((int)d.DayOfWeek + 6) % 7;
    var monday = new DateTimeOffset(d.Year, d.Month, d.Day, 0, 0, 0, TimeSpan.Zero).AddDays(-isoOffsetFromMon);
    return monday;
  }

  private static DateTimeOffset WithClockFrom(DateTimeOffset d, DateTimeOffset clock) =>
    new(d.Year, d.Month, d.Day, clock.Hour, clock.Minute, clock.Second, clock.Millisecond, TimeSpan.Zero);

  private static int? ResolveMonthDay(int year, int month, int day)
  {
    var lastDay = DateTime.DaysInMonth(year, month);
    var resolved = day > 0 ? day : lastDay + day + 1;
    return resolved >= 1 && resolved <= lastDay ? resolved : null;
  }
}
