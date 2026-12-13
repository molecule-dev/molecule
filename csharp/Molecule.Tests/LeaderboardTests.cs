using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;

namespace Molecule.Tests;

public class LeaderboardTests
{
  private static JsonNode ToRef(LeaderboardEntry[] entries)
  {
    var arr = new JsonArray();
    foreach (var e in entries)
    {
      var obj = new JsonObject
      {
        ["user_id"] = e.UserId,
        ["rank"] = e.Rank,
        ["score"] = e.Score,
      };
      if (e.Tied == true) obj["tied"] = true;
      arr.Add(obj);
    }
    return arr;
  }

  [Fact]
  public async Task PublishedLeaderboardEngineAndPersistence()
  {
    var expected = JsonNode.Parse(await Published.Run("leaderboard.mjs"))!.AsObject();
    var now = DateTimeOffset.Parse("2026-04-15T14:30:00.000Z");
    LeaderboardEvent[] events =
    [
      new("alice", 100, DateTimeOffset.Parse("2026-04-15T09:00:00.000Z")),
      new("alice", 50, DateTimeOffset.Parse("2026-04-15T12:00:00.000Z")),
      new("bob", 150, DateTimeOffset.Parse("2026-04-15T08:00:00.000Z")),
      new("carol", 80, DateTimeOffset.Parse("2026-04-14T10:00:00.000Z")),
      new("dave", 200, DateTimeOffset.Parse("2026-04-15T10:00:00.000Z"), "cohort-1"),
      new("erin", 150, DateTimeOffset.Parse("2026-04-15T11:00:00.000Z")),
    ];

    foreach (var w in expected["windows"]!.AsArray())
    {
      var name = w!["window"]!.GetValue<string>();
      var r = Leaderboard.ResolveWindow(name, now);
      Assert.Equal(w["start"]?.GetValue<string>(), r.Start is { } s ? s.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ") : null);
      Assert.Equal(w["end"]?.GetValue<string>(), r.End is { } e ? e.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ") : null);
      Assert.Equal(w["inWindow"]!.GetValue<bool>(), Leaderboard.IsInWindow(events[0].When, r));
    }

    Assert.True(JsonNode.DeepEquals(expected["sumDailyEarliest"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "daily", TieBreak: "earliest", Now: now), "sum"))));
    Assert.True(JsonNode.DeepEquals(expected["sumDailyUserId"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "daily", TieBreak: "user_id", Now: now), "sum"))));
    Assert.True(JsonNode.DeepEquals(expected["maxAllTime"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "all-time", TieBreak: "user_id", Now: now), "max"))));
    Assert.True(JsonNode.DeepEquals(expected["countAllTime"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "all-time", TieBreak: "user_id", Now: now), "count"))));
    Assert.True(JsonNode.DeepEquals(expected["latestDaily"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "daily", TieBreak: "user_id", Now: now), "latest"))));
    Assert.True(JsonNode.DeepEquals(expected["scoped"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "daily", ScopeKey: "cohort-1", Now: now), "sum"))));
    Assert.True(JsonNode.DeepEquals(expected["paged"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", "all-time", Limit: 2, Offset: 1, TieBreak: "user_id", Now: now), "sum"))));
    var custom = new CustomWindow(DateTimeOffset.Parse("2026-04-14T00:00:00.000Z"), DateTimeOffset.Parse("2026-04-15T11:30:00.000Z"));
    Assert.True(JsonNode.DeepEquals(expected["custom"], ToRef(Leaderboard.ComputeLeaderboard(events, new("xp", custom, TieBreak: "user_id"), "sum"))));

    // Persistence round-trip against live SQLite DataStore
    var path = Path.Combine(Path.GetTempPath(), $"lb-{Guid.NewGuid():N}.sqlite");
    try
    {
      await using var services = new ServiceCollection().AddMolecule().AddSqlStore(SqlDialect.Sqlite, $"Data Source={path};Pooling=False").BuildServiceProvider();
      var db = services.GetRequiredService<DatabaseApi>();
      await db.Query("CREATE TABLE leaderboard_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, scope_key TEXT, occurred_at TEXT NOT NULL)");
      await db.Query("CREATE TABLE leaderboard_rollups (id TEXT PRIMARY KEY, metric TEXT NOT NULL, window_kind TEXT NOT NULL, window_start TEXT NOT NULL, window_end TEXT NOT NULL, scope_key TEXT, user_id TEXT NOT NULL, score REAL NOT NULL, rank INTEGER NOT NULL)");
      var store = services.GetRequiredService<Bonds>().Require<IDataStore>("datastore");
      foreach (var ev in events) await Leaderboard.RecordMetric(store, ev.UserId, "xp", ev.Value, ev.When, ev.ScopeKey);
      var live = await Leaderboard.GetLeaderboard(store, new("xp", "daily", TieBreak: "user_id", Now: now), "sum");
      Assert.True(JsonNode.DeepEquals(expected["sumDailyUserId"], ToRef(live)));
      var rolled = await Leaderboard.RollupLeaderboard(store, new("xp", "daily", TieBreak: "user_id", Now: now), "sum");
      Assert.True(JsonNode.DeepEquals(expected["sumDailyUserId"], ToRef(rolled)));
      Assert.Equal(3, await db.Count("leaderboard_rollups"));
      await Leaderboard.DeleteEvents(store, "xp", "cohort-1");
      Assert.Empty(await Leaderboard.GetLeaderboard(store, new("xp", "daily", ScopeKey: "cohort-1", Now: now)));
      await db.End();
    }
    finally
    {
      if (File.Exists(path)) File.Delete(path);
    }
  }
}
