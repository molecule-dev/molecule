using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record LeaderboardEntry(string UserId, int Rank, double Score, bool? Tied = null);
public sealed record CustomWindow(DateTimeOffset Start, DateTimeOffset End);
public sealed record ResolvedWindow(DateTimeOffset? Start, DateTimeOffset? End);

public sealed record LeaderboardOptions(
  string Metric,
  object Window,
  int? Limit = null,
  int? Offset = null,
  string? ScopeKey = null,
  string? TieBreak = null,
  DateTimeOffset? Now = null);

public sealed record LeaderboardEvent(
  string UserId,
  double Value,
  DateTimeOffset When,
  string? ScopeKey = null);

public static class Leaderboard
{
  private const string EventsTable = "leaderboard_events";
  private const string RollupsTable = "leaderboard_rollups";

  public static ResolvedWindow ResolveWindow(object window, DateTimeOffset? now = null)
  {
    if (window is CustomWindow cw)
    {
      if (cw.End <= cw.Start) throw new ArgumentException("CustomWindow.end must be strictly after start");
      return new(cw.Start, cw.End);
    }
    var utc = (now ?? DateTimeOffset.UtcNow).ToUniversalTime();
    return window switch
    {
      "daily" => DailyWindow(utc),
      "weekly" => WeeklyWindow(utc),
      "monthly" => MonthlyWindow(utc),
      "all-time" => new(null, null),
      _ => throw new ArgumentException($"Unknown window: {window}"),
    };
  }

  private static ResolvedWindow DailyWindow(DateTimeOffset utc)
  {
    var start = new DateTimeOffset(utc.Year, utc.Month, utc.Day, 0, 0, 0, TimeSpan.Zero);
    return new(start, start.AddDays(1));
  }

  private static ResolvedWindow WeeklyWindow(DateTimeOffset utc)
  {
    var isoOffset = ((int)utc.DayOfWeek + 6) % 7;
    var start = new DateTimeOffset(utc.Year, utc.Month, utc.Day, 0, 0, 0, TimeSpan.Zero).AddDays(-isoOffset);
    return new(start, start.AddDays(7));
  }

  private static ResolvedWindow MonthlyWindow(DateTimeOffset utc)
  {
    var start = new DateTimeOffset(utc.Year, utc.Month, 1, 0, 0, 0, TimeSpan.Zero);
    return new(start, start.AddMonths(1));
  }

  public static bool IsInWindow(DateTimeOffset when, ResolvedWindow resolved)
  {
    if (resolved.Start is { } start && when < start) return false;
    if (resolved.End is { } end && when >= end) return false;
    return true;
  }

  private sealed class Bucket
  {
    public required string UserId;
    public double Score;
    public int Count;
    public long EarliestMs;
    public long LatestMs;
    public double LatestValue;
  }

  public static LeaderboardEntry[] ComputeLeaderboard(IEnumerable<LeaderboardEvent> events, LeaderboardOptions options, string aggregation = "sum")
  {
    var tieBreak = options.TieBreak ?? "none";
    var resolved = ResolveWindow(options.Window, options.Now);
    Dictionary<string, Bucket> buckets = new(StringComparer.Ordinal);
    foreach (var ev in events)
    {
      if (options.ScopeKey is null)
      {
        if (ev.ScopeKey is not null) continue;
      }
      else if (!string.Equals(ev.ScopeKey, options.ScopeKey, StringComparison.Ordinal))
      {
        continue;
      }
      if (!IsInWindow(ev.When, resolved)) continue;
      var ts = ev.When.ToUnixTimeMilliseconds();
      if (!buckets.TryGetValue(ev.UserId, out var b))
      {
        buckets[ev.UserId] = new Bucket
        {
          UserId = ev.UserId,
          Score = aggregation == "count" ? 1 : ev.Value,
          Count = 1,
          EarliestMs = ts,
          LatestMs = ts,
          LatestValue = ev.Value,
        };
        continue;
      }
      b.Count++;
      if (ts < b.EarliestMs) b.EarliestMs = ts;
      if (ts >= b.LatestMs)
      {
        b.LatestMs = ts;
        b.LatestValue = ev.Value;
      }
      switch (aggregation)
      {
        case "sum": b.Score += ev.Value; break;
        case "max": if (ev.Value > b.Score) b.Score = ev.Value; break;
        case "count": b.Score = b.Count; break;
        case "latest": b.Score = b.LatestValue; break;
      }
    }

    var sorted = buckets.Values.ToList();
    sorted.Sort((a, b) =>
    {
      var cmp = b.Score.CompareTo(a.Score);
      if (cmp != 0) return cmp;
      return tieBreak switch
      {
        "earliest" => a.EarliestMs.CompareTo(b.EarliestMs),
        "user_id" => string.CompareOrdinal(a.UserId, b.UserId),
        _ => 0,
      };
    });

    List<LeaderboardEntry> ranked = [];
    double? lastScore = null;
    var lastRank = 0;
    for (var i = 0; i < sorted.Count; i++)
    {
      var b = sorted[i];
      int rank;
      if (lastScore is { } ls && b.Score == ls)
      {
        rank = lastRank;
      }
      else
      {
        rank = i + 1;
        lastScore = b.Score;
        lastRank = rank;
      }
      ranked.Add(new(b.UserId, rank, b.Score));
    }

    Dictionary<int, int> rankCounts = [];
    foreach (var e in ranked) rankCounts[e.Rank] = rankCounts.GetValueOrDefault(e.Rank) + 1;
    for (var i = 0; i < ranked.Count; i++)
    {
      if (rankCounts[ranked[i].Rank] > 1) ranked[i] = ranked[i] with { Tied = true };
    }

    var offset = Math.Max(0, options.Offset ?? 0);
    if (options.Limit is not { } limit) return ranked.Skip(offset).ToArray();
    if (limit < 0) throw new ArgumentException($"limit must be a non-negative integer, got {limit}");
    return ranked.Skip(offset).Take(limit).ToArray();
  }

  public static async Task RecordMetric(IDataStore db, string userId, string metric, double value, DateTimeOffset? when = null, string? scopeKey = null)
  {
    if (!double.IsFinite(value)) throw new ArgumentException($"recordMetric value must be finite, got {value}");
    await db.Create(EventsTable, new JsonObject
    {
      ["user_id"] = userId,
      ["metric"] = metric,
      ["value"] = value,
      ["scope_key"] = scopeKey,
      ["occurred_at"] = WireFormat.Iso(when ?? DateTimeOffset.UtcNow),
    });
  }

  private static async Task<LeaderboardEvent[]> FetchEvents(IDataStore db, LeaderboardOptions options)
  {
    var resolved = ResolveWindow(options.Window, options.Now);
    var where = new JsonArray { new JsonObject { ["field"] = "metric", ["operator"] = "=", ["value"] = options.Metric } };
    if (resolved.Start is { } start)
      where.Add(new JsonObject { ["field"] = "occurred_at", ["operator"] = ">=", ["value"] = WireFormat.Iso(start) });
    if (resolved.End is { } end)
      where.Add(new JsonObject { ["field"] = "occurred_at", ["operator"] = "<", ["value"] = WireFormat.Iso(end) });
    where.Add(options.ScopeKey is not null
      ? new JsonObject { ["field"] = "scope_key", ["operator"] = "=", ["value"] = options.ScopeKey }
      : new JsonObject { ["field"] = "scope_key", ["operator"] = "is_null" });

    var rows = await db.FindMany(EventsTable, JsonSerializer.SerializeToElement(new { where }));
    List<LeaderboardEvent> list = [];
    foreach (var node in rows)
    {
      if (node is not JsonObject row) continue;
      list.Add(new(
        row["user_id"]!.GetValue<string>(),
        row["value"]!.GetValue<double>(),
        DateTimeOffset.Parse(row["occurred_at"]!.GetValue<string>(), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal),
        row["scope_key"]?.GetValueKind() == JsonValueKind.String ? row["scope_key"]!.GetValue<string>() : null));
    }
    return list.ToArray();
  }

  public static async Task<LeaderboardEntry[]> GetLeaderboard(IDataStore db, LeaderboardOptions options, string aggregation = "sum")
  {
    var events = await FetchEvents(db, options);
    return ComputeLeaderboard(events, options, aggregation);
  }

  public static async Task<LeaderboardEntry[]> RollupLeaderboard(IDataStore db, LeaderboardOptions options, string aggregation = "sum")
  {
    var full = options with { Limit = null, Offset = 0 };
    var events = await FetchEvents(db, full);
    var ranked = ComputeLeaderboard(events, full, aggregation);
    var resolved = ResolveWindow(options.Window, options.Now);
    var windowKind = options.Window is string s ? s : "custom";
    var windowStart = WireFormat.Iso(resolved.Start ?? DateTimeOffset.UnixEpoch);
    var windowEnd = resolved.End is { } end ? WireFormat.Iso(end) : "+275760-09-13T00:00:00.000Z";

    var where = new JsonArray
    {
      new JsonObject { ["field"] = "metric", ["operator"] = "=", ["value"] = options.Metric },
      new JsonObject { ["field"] = "window_kind", ["operator"] = "=", ["value"] = windowKind },
      new JsonObject { ["field"] = "window_start", ["operator"] = "=", ["value"] = windowStart },
      options.ScopeKey is not null
        ? new JsonObject { ["field"] = "scope_key", ["operator"] = "=", ["value"] = options.ScopeKey }
        : new JsonObject { ["field"] = "scope_key", ["operator"] = "is_null" },
    };
    await db.DeleteMany(RollupsTable, JsonSerializer.SerializeToElement(where));

    foreach (var entry in ranked)
    {
      await db.Create(RollupsTable, new JsonObject
      {
        ["metric"] = options.Metric,
        ["window_kind"] = windowKind,
        ["window_start"] = windowStart,
        ["window_end"] = windowEnd,
        ["scope_key"] = options.ScopeKey,
        ["user_id"] = entry.UserId,
        ["score"] = entry.Score,
        ["rank"] = entry.Rank,
      });
    }
    return ranked;
  }

  public static async Task DeleteEvents(IDataStore db, string metric, string? scopeKey = null)
  {
    var where = new JsonArray { new JsonObject { ["field"] = "metric", ["operator"] = "=", ["value"] = metric } };
    if (scopeKey is not null)
      where.Add(new JsonObject { ["field"] = "scope_key", ["operator"] = "=", ["value"] = scopeKey });
    await db.DeleteMany(EventsTable, JsonSerializer.SerializeToElement(where));
  }
}
