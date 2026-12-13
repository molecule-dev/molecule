using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class EngagementResourceTests
{
  sealed class InMemoryDataStore : IDataStore
  {
    readonly Dictionary<string, List<JsonObject>> tables = new(StringComparer.Ordinal);
    int seq;

    List<JsonObject> Rows(string table)
    {
      if (!tables.TryGetValue(table, out var list))
      {
        list = [];
        tables[table] = list;
      }
      return list;
    }

    static bool Matches(JsonObject row, JsonElement where)
    {
      if (where.ValueKind != JsonValueKind.Array) return true;
      foreach (var cond in where.EnumerateArray())
      {
        var field = cond.GetProperty("field").GetString() ?? "";
        var op = cond.GetProperty("operator").GetString() ?? "=";
        row.TryGetPropertyValue(field, out var val);
        var valStr = val is null ? null : (val is JsonValue jv && jv.TryGetValue<string>(out var s) ? s : val.ToJsonString());
        var expectedStr = cond.TryGetProperty("value", out var ve) && ve.ValueKind != JsonValueKind.Null && ve.ValueKind != JsonValueKind.Undefined
          ? (ve.ValueKind == JsonValueKind.String ? ve.GetString() : ve.GetRawText())
          : null;
        var ok = op switch
        {
          "=" => valStr == expectedStr,
          "!=" => valStr != expectedStr,
          "<=" => valStr is not null && expectedStr is not null && string.CompareOrdinal(valStr, expectedStr) <= 0,
          "is_null" => val is null,
          "is_not_null" => val is not null,
          _ => false,
        };
        if (!ok) return false;
      }
      return true;
    }

    public Task<JsonObject?> FindById(string table, object id)
    {
      var key = id.ToString();
      var found = Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key || r["userId"]?.ToString() == key);
      return Task.FromResult(found?.DeepClone().AsObject());
    }

    public Task<JsonObject?> FindOne(string table, JsonElement where)
    {
      var found = Rows(table).FirstOrDefault(r => Matches(r, where));
      return Task.FromResult(found?.DeepClone().AsObject());
    }

    public Task<JsonArray> FindMany(string table, JsonElement options = default)
    {
      IEnumerable<JsonObject> list = options.ValueKind == JsonValueKind.Object && options.TryGetProperty("where", out var w)
        ? Rows(table).Where(r => Matches(r, w))
        : Rows(table);
      if (options.ValueKind == JsonValueKind.Object && options.TryGetProperty("orderBy", out var ob) && ob.ValueKind == JsonValueKind.Array && ob.GetArrayLength() > 0)
      {
        var first = ob[0];
        var field = first.GetProperty("field").GetString() ?? "";
        var desc = first.GetProperty("direction").GetString() == "desc";
        list = desc
          ? list.OrderByDescending(r => r[field]?.ToString() ?? "", StringComparer.Ordinal)
          : list.OrderBy(r => r[field]?.ToString() ?? "", StringComparer.Ordinal);
      }
      var offset = options.ValueKind == JsonValueKind.Object && options.TryGetProperty("offset", out var off) && off.ValueKind == JsonValueKind.Number ? off.GetInt32() : 0;
      var limit = options.ValueKind == JsonValueKind.Object && options.TryGetProperty("limit", out var lim) && lim.ValueKind == JsonValueKind.Number ? lim.GetInt32() : int.MaxValue;
      var arr = new JsonArray();
      foreach (var item in list.Skip(offset).Take(limit)) arr.Add(item.DeepClone());
      return Task.FromResult(arr);
    }

    public Task<long> Count(string table, JsonElement where = default) =>
      Task.FromResult((long)Rows(table).Count(r => Matches(r, where)));

    public Task<MutationResult> Create(string table, JsonObject data)
    {
      var now = DateTimeOffset.FromUnixTimeMilliseconds(1700000000000L + ++seq * 1000L).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
      var row = new JsonObject
      {
        ["id"] = data["id"]?.ToString() ?? $"{table}-{seq}",
        ["trashedAt"] = now,
        ["createdAt"] = now,
        ["updatedAt"] = now,
      };
      foreach (var (k, v) in data) row[k] = v?.DeepClone();
      Rows(table).Add(row);
      return Task.FromResult(new MutationResult(row.DeepClone().AsObject(), 1));
    }

    public Task<MutationResult> UpdateById(string table, object id, JsonObject data)
    {
      var key = id.ToString();
      var row = Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key || r["userId"]?.ToString() == key);
      if (row is null) return Task.FromResult(new MutationResult(null, 0));
      foreach (var (k, v) in data) row[k] = v?.DeepClone();
      return Task.FromResult(new MutationResult(row.DeepClone().AsObject(), 1));
    }

    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data)
    {
      long affected = 0;
      foreach (var row in Rows(table))
      {
        if (Matches(row, where))
        {
          foreach (var (k, v) in data) row[k] = v?.DeepClone();
          affected++;
        }
      }
      return Task.FromResult(new MutationResult(null, affected));
    }

    public Task<MutationResult> DeleteById(string table, object id)
    {
      var key = id.ToString();
      var list = Rows(table);
      var idx = list.FindIndex(r => r["id"]?.ToString() == key || r["userId"]?.ToString() == key);
      if (idx < 0) return Task.FromResult(new MutationResult(null, 0));
      list.RemoveAt(idx);
      return Task.FromResult(new MutationResult(null, 1));
    }

    public Task<MutationResult> DeleteMany(string table, JsonElement where)
    {
      var list = Rows(table);
      long affected = 0;
      for (var i = list.Count - 1; i >= 0; i--)
      {
        if (Matches(list[i], where))
        {
          list.RemoveAt(i);
          affected++;
        }
      }
      return Task.FromResult(new MutationResult(null, affected));
    }
  }

  static DatabaseApi NewDatabase()
  {
    var db = new DatabaseApi(new Bonds([]));
    db.SetStore(new InMemoryDataStore());
    return db;
  }

  [Fact]
  public async Task ReputationMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("engagement-resources.mjs", "reputation")).RootElement;
    var service = new ReputationService(NewDatabase());

    var levels = new[] { -50, 0, 99, 100, 500, 1000, 5000, 9999 }.Select(s => ReputationService.ComputeLevel(s)).ToArray();
    var empty = await service.GetScoreAsync("u1");
    var s1 = await service.RecordEventAsync("u1", "post", 120, new ReputationEventSource("p1", new JsonObject { ["topic"] = "ai" }));
    var s2 = await service.RecordEventAsync("u1", "vote", 400, new ReputationEventSource("v1"));
    var events = await service.GetEventsAsync("u1", 10);
    var b1 = await service.AwardBadgeAsync("u1", "first-post");
    var b1Dup = await service.AwardBadgeAsync("u1", "first-post");
    _ = await service.AwardBadgeAsync("u1", "helper");
    var badgesBefore = await service.ListBadgesAsync("u1");
    var revoked = await service.RevokeBadgeAsync("u1", "helper");
    var revokedAgain = await service.RevokeBadgeAsync("u1", "helper");

    var missingReq = await service.HandleGetReputationAsync(new ResourceHttpContext());
    var okScore = await service.HandleGetReputationAsync(new ResourceHttpContext(Params: new Dictionary<string, string> { ["id"] = "u1" }));
    var okBadges = await service.HandleGetBadgesAsync(new ResourceHttpContext(Params: new Dictionary<string, string> { ["id"] = "u1" }));

    Assert.Equal(expected.GetProperty("levels").EnumerateArray().Select(e => e.GetInt32()).ToArray(), levels);
    Assert.Equal(expected.GetProperty("emptyScore").GetInt32(), empty.Score);
    Assert.Equal(expected.GetProperty("emptyLevel").GetInt32(), empty.Level);
    Assert.Equal(expected.GetProperty("s1").GetProperty("score").GetInt32(), s1.Score);
    Assert.Equal(expected.GetProperty("s1").GetProperty("level").GetInt32(), s1.Level);
    Assert.Equal(expected.GetProperty("s2").GetProperty("score").GetInt32(), s2.Score);
    Assert.Equal(expected.GetProperty("s2").GetProperty("level").GetInt32(), s2.Level);
    Assert.Equal(expected.GetProperty("eventCount").GetInt32(), events.Length);
    Assert.Equal(expected.GetProperty("badgeIdempotent").GetBoolean(), b1.Id == b1Dup.Id);
    Assert.Equal(expected.GetProperty("badgesBeforeCount").GetInt32(), badgesBefore.Length);
    Assert.Equal(expected.GetProperty("revoked").GetBoolean(), revoked);
    Assert.Equal(expected.GetProperty("revokedAgain").GetBoolean(), revokedAgain);
    Assert.Equal(expected.GetProperty("missingStatus").GetInt32(), missingReq.Status);
    Assert.Equal(expected.GetProperty("missingErrorKey").GetString(), missingReq.Body?["errorKey"]?.ToString());
    Assert.Equal(expected.GetProperty("okScoreStatus").GetInt32(), okScore.Status);
    Assert.Equal(expected.GetProperty("okScoreValue").GetInt32(), okScore.Body?["score"]?.GetValue<int>());
    Assert.Equal(expected.GetProperty("okBadgesStatus").GetInt32(), okBadges.Status);
    Assert.Equal(expected.GetProperty("okBadgesCount").GetInt32(), okBadges.Body?.AsArray().Count);
  }

  [Fact]
  public async Task StreakMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("engagement-resources.mjs", "streak")).RootElement;
    var service = new StreakService(NewDatabase());
    var cfg = new StreakConfig("daily", ResetAfterHours: 24, FreezesPerPeriod: 1);
    var t0 = DateTimeOffset.Parse("2026-01-01T10:00:00.000Z");
    var tSame = DateTimeOffset.Parse("2026-01-01T18:00:00.000Z");
    var tNext = DateTimeOffset.Parse("2026-01-02T12:00:00.000Z");
    var tGap1 = DateTimeOffset.Parse("2026-01-04T15:00:00.000Z");
    var tGap2 = DateTimeOffset.Parse("2026-01-07T15:00:00.000Z");

    var r1 = await service.RecordActivityAsync("u1", cfg, t0);
    var rSame = await service.RecordActivityAsync("u1", cfg, tSame);
    var rNext = await service.RecordActivityAsync("u1", cfg, tNext);
    var rFreezeGap = await service.RecordActivityAsync("u1", cfg, tGap1);
    var rReset = await service.RecordActivityAsync("u1", cfg, tGap2);
    var manualFreeze1 = await service.ConsumeFreezeAsync("u1", cfg);
    var manualFreeze2 = await service.ConsumeFreezeAsync("u1", cfg);
    var staleBefore = await service.AuditStreakAsync("u1", cfg, DateTimeOffset.Parse("2026-01-08T10:00:00.000Z"));
    var staleAfter = await service.AuditStreakAsync("u1", cfg, DateTimeOffset.Parse("2026-01-10T10:00:00.000Z"));
    var afterAudit = await service.GetStreakAsync("u1", "daily");

    service.SetConfigResolver(ctx => Task.FromResult(new StreakConfigOverrides(
      ResetAfterHours: ctx.ActivityKind == "weekly" ? 168 : 24,
      FreezesPerPeriod: 2)));
    var resolved = await service.ResolveConfigAsync(new StreakConfigContext("weekly", "u1"));
    service.ClearConfigResolver();

    var unauth = await service.HandleRecordAsync(new ResourceHttpContext(Params: new Dictionary<string, string> { ["activityKind"] = "daily" }));
    var authedRead = await service.HandleReadAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["activityKind"] = "daily" },
      Session: new ResourceSession(UserId: "u1")));

    Assert.Equal(expected.GetProperty("r1").GetProperty("cur").GetInt32(), r1.State.CurrentStreak);
    Assert.Equal(expected.GetProperty("rSame").GetProperty("cur").GetInt32(), rSame.State.CurrentStreak);
    Assert.Equal(expected.GetProperty("rNext").GetProperty("cur").GetInt32(), rNext.State.CurrentStreak);
    Assert.Equal(expected.GetProperty("rFreezeGap").GetProperty("cur").GetInt32(), rFreezeGap.State.CurrentStreak);
    Assert.Equal(expected.GetProperty("rFreezeGap").GetProperty("freeze").GetBoolean(), rFreezeGap.FreezeConsumed);
    Assert.Equal(expected.GetProperty("rFreezeGap").GetProperty("used").GetInt32(), rFreezeGap.State.FreezesUsed);
    Assert.Equal(expected.GetProperty("rReset").GetProperty("cur").GetInt32(), rReset.State.CurrentStreak);
    Assert.Equal(expected.GetProperty("rReset").GetProperty("longest").GetInt32(), rReset.State.LongestStreak);
    Assert.Equal(expected.GetProperty("rReset").GetProperty("reset").GetBoolean(), rReset.Reset);
    Assert.Equal(expected.GetProperty("manualFreeze1").GetProperty("ok").GetBoolean(), manualFreeze1.FreezeConsumed);
    Assert.Equal(expected.GetProperty("manualFreeze2").GetProperty("ok").GetBoolean(), manualFreeze2.FreezeConsumed);
    Assert.Equal(expected.GetProperty("staleBefore").GetBoolean(), staleBefore);
    Assert.Equal(expected.GetProperty("staleAfter").GetBoolean(), staleAfter);
    Assert.Equal(expected.GetProperty("afterAuditCurrent").GetInt32(), afterAudit.CurrentStreak);
    Assert.Equal(expected.GetProperty("resolved").GetProperty("reset_after_hours").GetDouble(), resolved.ResetAfterHours);
    Assert.Equal(expected.GetProperty("resolved").GetProperty("freezes_per_period").GetInt32(), resolved.FreezesPerPeriod);
    Assert.Equal(expected.GetProperty("unauthStatus").GetInt32(), unauth.Status);
    Assert.Equal(expected.GetProperty("unauthErrorKey").GetString(), unauth.Body?["errorKey"]?.ToString());
    Assert.Equal(expected.GetProperty("authedReadStatus").GetInt32(), authedRead.Status);
  }

  [Fact]
  public async Task TrashMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("engagement-resources.mjs", "trash")).RootElement;
    var service = new TrashService(NewDatabase());

    var t1 = await service.TrashItemAsync(new TrashItemInput("note", "n1", new JsonObject { ["title"] = "Hello" }, "u1", "cleanup", 10_000));
    var t2 = await service.TrashItemAsync(new TrashItemInput("note", "n2", new JsonObject { ["title"] = "Secret" }, "u2"));
    var t1Id = t1["id"]!.ToString();
    var t2Id = t2["id"]!.ToString();

    var nonOwnerRead = await service.HandleReadAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["trashId"] = t2Id },
      Session: new ResourceSession(UserId: "u1")));

    var adminSession = new ResourceSession(UserId: "admin-1", Permissions: ["trash:manage"]);
    var adminFlag = TrashService.IsTrashAdmin(adminSession);
    var adminRead = await service.HandleReadAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["trashId"] = t2Id },
      Session: adminSession,
      TrashAdmin: adminFlag));

    var noCallbackRestore = await service.HandleRestoreAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["trashId"] = t1Id },
      Session: new ResourceSession(UserId: "u1")));

    JsonNode? restoredSnapshot = null;
    service.RegisterRestoreCallback("note", (snap, _) =>
    {
      restoredSnapshot = snap?.DeepClone();
      return Task.CompletedTask;
    });
    var okRestore = await service.HandleRestoreAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["trashId"] = t1Id },
      Session: new ResourceSession(UserId: "u1")));
    var conflictRestore = await service.HandleRestoreAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["trashId"] = t1Id },
      Session: new ResourceSession(UserId: "u1")));
    service.ClearRestoreCallbacks();

    var listU1 = await service.HandleListAsync(new ResourceHttpContext(
      Query: new Dictionary<string, string> { ["userId"] = "u2" },
      Session: new ResourceSession(UserId: "u1")));
    var countU2 = await service.HandleCountAsync(new ResourceHttpContext(
      Session: new ResourceSession(UserId: "u2")));
    var purgeU2 = await service.HandlePurgeAsync(new ResourceHttpContext(
      Params: new Dictionary<string, string> { ["trashId"] = t2Id },
      Session: new ResourceSession(UserId: "u2")));

    var expiredRow = await service.TrashItemAsync(new TrashItemInput("doc", "d1", new JsonObject { ["ok"] = true }, "u1", null, 1));
    var purgedExpired = await service.PurgeExpiredAsync(DateTimeOffset.UtcNow.AddMinutes(1));
    var hardDeleted = await service.PurgeItemHardAsync(expiredRow["id"]!.ToString());

    Assert.Equal(expected.GetProperty("nonOwnerStatus").GetInt32(), nonOwnerRead.Status);
    Assert.Equal(expected.GetProperty("nonOwnerErrorKey").GetString(), nonOwnerRead.Body?["errorKey"]?.ToString());
    Assert.Equal(expected.GetProperty("adminFlag").GetBoolean(), adminFlag);
    Assert.Equal(expected.GetProperty("adminReadStatus").GetInt32(), adminRead.Status);
    Assert.Equal(expected.GetProperty("noCallbackStatus").GetInt32(), noCallbackRestore.Status);
    Assert.Equal(expected.GetProperty("noCallbackErrorKey").GetString(), noCallbackRestore.Body?["errorKey"]?.ToString());
    Assert.Equal(expected.GetProperty("okRestoreStatus").GetInt32(), okRestore.Status);
    Assert.Equal(expected.GetProperty("restoredSnapshot").GetRawText(), restoredSnapshot?.ToJsonString());
    Assert.Equal(expected.GetProperty("conflictStatus").GetInt32(), conflictRestore.Status);
    Assert.Equal(expected.GetProperty("conflictErrorKey").GetString(), conflictRestore.Body?["errorKey"]?.ToString());
    Assert.Equal(expected.GetProperty("listU1ActiveTotal").GetInt64(), listU1.Body?["total"]?.GetValue<long>());
    Assert.Equal(expected.GetProperty("countU2Total").GetInt64(), countU2.Body?["total"]?.GetValue<long>());
    Assert.Equal(expected.GetProperty("purgeU2Status").GetInt32(), purgeU2.Status);
    Assert.Equal(expected.GetProperty("purgedExpired").GetInt64(), purgedExpired);
    Assert.Equal(expected.GetProperty("hardDeleted").GetBoolean(), hardDeleted);
  }
}
