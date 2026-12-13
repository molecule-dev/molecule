using System.Text.Json.Nodes;
using Molecule.Utilities;

namespace Molecule.Tests;

public class RecurringScheduleTests
{
  [Fact]
  public async Task PublishedRecurringSchedule()
  {
    var expected = JsonNode.Parse(await Published.Run("recurring-schedule.mjs"))!.AsObject();
    RecurrenceRule[] rules =
    [
      new("DAILY", "2026-01-01T09:30:00.000Z", Interval: 2, Count: 5),
      new("WEEKLY", "2026-01-07T08:15:30.500Z", Interval: 2, ByDay: ["MO", "WE", "FR"], Count: 6),
      new("MONTHLY", "2026-01-31T10:00:00.000Z", ByMonthDay: [31, -1], Until: "2026-06-30T23:59:59.000Z"),
      new("MONTHLY", "2026-01-01T12:00:00.000Z", ByDay: ["FR"], ByMonthDay: [13], Count: 3),
      new("YEARLY", "2024-02-29T00:00:00.000Z", ByMonthDay: [29, -1], ByMonth: [2, 12], Count: 5),
      new("DAILY", "2020-01-01T00:00:00.000Z"),
    ];

    RecurrenceRule[] invalid =
    [
      new("HOURLY", "2026-01-01T00:00:00.000Z"),
      new("DAILY", "not-a-date"),
      new("DAILY", "2026-01-01T00:00:00.000Z", Interval: 0),
      new("DAILY", "2026-01-01T00:00:00.000Z", Count: 0),
      new("DAILY", "2026-01-01T00:00:00.000Z", Until: "bad"),
      new("WEEKLY", "2026-01-01T00:00:00.000Z", ByDay: ["XX"]),
      new("WEEKLY", "2026-01-01T00:00:00.000Z", ByDay: ["MO", "MO"]),
      new("MONTHLY", "2026-01-01T00:00:00.000Z", ByMonthDay: [0]),
      new("MONTHLY", "2026-01-01T00:00:00.000Z", ByMonthDay: [1, 1]),
      new("YEARLY", "2026-01-01T00:00:00.000Z", ByMonth: [13]),
      new("YEARLY", "2026-01-01T00:00:00.000Z", ByMonth: [2, 2]),
    ];

    var expErrors = expected["errors"]!.AsArray();
    Assert.Equal(expErrors.Count, invalid.Length);
    for (var i = 0; i < invalid.Length; i++)
    {
      var ex = Assert.Throws<ArgumentException>(() => RecurringSchedule.ValidateRule(invalid[i]));
      Assert.Equal(expErrors[i]!.GetValue<string>(), ex.Message);
    }

    string?[] actualNext =
    [
      RecurringSchedule.NextOccurrence(rules[0]),
      RecurringSchedule.NextOccurrence(rules[0], "2026-01-04T00:00:00.000Z"),
      RecurringSchedule.NextOccurrence(rules[0], "2027-01-01T00:00:00.000Z"),
      RecurringSchedule.NextOccurrence(rules[1], "2026-01-08T00:00:00.000Z"),
      RecurringSchedule.NextOccurrence(rules[5], "2026-06-01T00:00:00.000Z"),
      RecurringSchedule.NextOccurrence(rules[0], null, new(0)),
    ];
    Assert.Equal(expected["next"]!.AsArray().Select(n => n?.GetValue<string>()).ToArray(), actualNext);

    string[][] actualExpand =
    [
      RecurringSchedule.ExpandOccurrences(rules[0], new("2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z")),
      RecurringSchedule.ExpandOccurrences(rules[1], new("2026-01-01T00:00:00.000Z", "2026-02-15T00:00:00.000Z")),
      RecurringSchedule.ExpandOccurrences(rules[2], new("2026-01-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z")),
      RecurringSchedule.ExpandOccurrences(rules[3], new("2026-01-01T00:00:00.000Z", "2028-01-01T00:00:00.000Z")),
      RecurringSchedule.ExpandOccurrences(rules[4], new("2024-01-01T00:00:00.000Z", "2029-01-01T00:00:00.000Z")),
      RecurringSchedule.ExpandOccurrences(rules[5], new("2026-06-01T00:00:00.000Z", "2026-06-05T00:00:00.000Z"), new(3)),
      RecurringSchedule.ExpandOccurrences(rules[0], new("2026-02-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")),
    ];
    var expExpand = expected["expand"]!.AsArray();
    Assert.Equal(expExpand.Count, actualExpand.Length);
    for (var i = 0; i < actualExpand.Length; i++)
      Assert.Equal(expExpand[i]!.AsArray().Select(n => n!.GetValue<string>()).ToArray(), actualExpand[i]);
  }
}
