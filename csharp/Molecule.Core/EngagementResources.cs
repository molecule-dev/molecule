using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record ResourceHttpResponse(int Status, JsonNode? Body);

public sealed record ResourceSession(
  string? UserId = null,
  bool IsAdmin = false,
  string? Role = null,
  IReadOnlyList<string>? Roles = null,
  IReadOnlyList<string>? Permissions = null);

public sealed record ResourceHttpContext(
  IReadOnlyDictionary<string, string>? Params = null,
  IReadOnlyDictionary<string, string>? Query = null,
  JsonNode? Body = null,
  ResourceSession? Session = null,
  bool TrashAdmin = false);

public static class ResourceJsonHelper
{
  public static JsonElement ToElement(object? value) =>
    JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);

  public static string IsoUtc(DateTimeOffset value) =>
    value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  public static DateTimeOffset ParseDate(JsonNode? node, DateTimeOffset fallback)
  {
    if (node is JsonValue jv && jv.TryGetValue<string>(out var s) &&
        DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dt))
      return dt.ToUniversalTime();
    return fallback;
  }

  public static DateTimeOffset? ParseNullableDate(JsonNode? node)
  {
    if (node is null) return null;
    if (node is JsonValue jv && jv.TryGetValue<string>(out var s) &&
        DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dt))
      return dt.ToUniversalTime();
    return null;
  }

  public static int ReadInt(JsonNode? node, int fallback = 0)
  {
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<long>(out var l)) return (int)l;
      if (jv.TryGetValue<double>(out var d)) return (int)d;
    }
    return fallback;
  }

  public static long ReadLong(JsonNode? node, long fallback = 0)
  {
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<double>(out var d)) return (long)d;
    }
    return fallback;
  }

  public static ResourceHttpResponse Error(int status, string error, string errorKey) =>
    new(status, new JsonObject { ["error"] = error, ["errorKey"] = errorKey });
}

// =========================================================================
// @molecule/api-reputation
// =========================================================================

public sealed record ReputationScore(string UserId, int Score, int Level, DateTimeOffset UpdatedAt);

public sealed record ReputationEvent(
  string Id,
  string UserId,
  string Kind,
  int Delta,
  string? SourceId,
  JsonObject? Metadata,
  DateTimeOffset CreatedAt);

public sealed record ReputationBadge(string Id, string UserId, string Kind, DateTimeOffset AwardedAt);

public sealed record ReputationEventSource(string? SourceId = null, JsonObject? Metadata = null);

public sealed class ReputationService(DatabaseApi database, Translation? translation = null, TimeProvider? clock = null)
{
  public const string ScoresTable = "reputation_scores";
  public const string EventsTable = "reputation_events";
  public const string BadgesTable = "badges";
  public static readonly int[] DefaultLevelThresholds = [0, 100, 500, 1000, 5000];

  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static int ComputeLevel(int score, IReadOnlyList<int>? thresholds = null)
  {
    var curve = thresholds ?? DefaultLevelThresholds;
    if (curve.Count == 0) return 0;
    var level = 0;
    for (var i = 0; i < curve.Count; i++)
    {
      if (score >= curve[i]) level = i;
      else break;
    }
    return level;
  }

  static ReputationScore RowToScore(JsonObject row) => new(
    row["userId"]?.ToString() ?? "",
    ResourceJsonHelper.ReadInt(row["score"]),
    ResourceJsonHelper.ReadInt(row["level"]),
    ResourceJsonHelper.ParseDate(row["updatedAt"], DateTimeOffset.UnixEpoch));

  static ReputationEvent RowToEvent(JsonObject row) => new(
    row["id"]?.ToString() ?? "",
    row["userId"]?.ToString() ?? "",
    row["kind"]?.ToString() ?? "",
    ResourceJsonHelper.ReadInt(row["delta"]),
    row["sourceId"]?.ToString(),
    row["metadata"] is JsonObject m ? m.DeepClone().AsObject() : null,
    ResourceJsonHelper.ParseDate(row["createdAt"], DateTimeOffset.UnixEpoch));

  static ReputationBadge RowToBadge(JsonObject row) => new(
    row["id"]?.ToString() ?? "",
    row["userId"]?.ToString() ?? "",
    row["kind"]?.ToString() ?? "",
    ResourceJsonHelper.ParseDate(row["awardedAt"], DateTimeOffset.UnixEpoch));

  Task<JsonObject?> FindScoreRowAsync(string userId) =>
    database.FindOne(ScoresTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "userId", @operator = "=", value = userId },
    }));

  public async Task<ReputationScore> RecordEventAsync(
    string userId,
    string kind,
    int delta,
    ReputationEventSource? source = null)
  {
    var now = time.GetUtcNow();
    var nowIso = ResourceJsonHelper.IsoUtc(now);

    await database.Create(EventsTable, new JsonObject
    {
      ["userId"] = userId,
      ["kind"] = kind,
      ["delta"] = delta,
      ["sourceId"] = source?.SourceId,
      ["metadata"] = source?.Metadata?.DeepClone(),
      ["createdAt"] = nowIso,
    });

    var existing = await FindScoreRowAsync(userId);
    if (existing is null)
    {
      var nextScore = delta;
      var nextLevel = ComputeLevel(nextScore);
      var created = await database.Create(ScoresTable, new JsonObject
      {
        ["userId"] = userId,
        ["score"] = nextScore,
        ["level"] = nextLevel,
        ["updatedAt"] = nowIso,
      });
      return created.Data is not null ? RowToScore(created.Data) : new ReputationScore(userId, nextScore, nextLevel, now);
    }

    var updatedScore = ResourceJsonHelper.ReadInt(existing["score"]) + delta;
    var updatedLevel = ComputeLevel(updatedScore);
    var updated = await database.UpdateById(ScoresTable, userId, new JsonObject
    {
      ["score"] = updatedScore,
      ["level"] = updatedLevel,
      ["updatedAt"] = nowIso,
    });
    return updated.Data is not null ? RowToScore(updated.Data) : new ReputationScore(userId, updatedScore, updatedLevel, now);
  }

  public async Task<ReputationScore> GetScoreAsync(string userId)
  {
    var row = await FindScoreRowAsync(userId);
    return row is not null ? RowToScore(row) : new ReputationScore(userId, 0, 0, DateTimeOffset.UnixEpoch);
  }

  public async Task<ReputationEvent[]> GetEventsAsync(string userId, int limit = 50)
  {
    var rows = await database.FindMany(EventsTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit,
    }));
    return rows.OfType<JsonObject>().Select(RowToEvent).ToArray();
  }

  public async Task<ReputationBadge> AwardBadgeAsync(string userId, string badgeKind)
  {
    var existing = await database.FindOne(BadgesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field = "kind", @operator = "=", value = badgeKind },
    }));
    if (existing is not null) return RowToBadge(existing);

    var now = time.GetUtcNow();
    var created = await database.Create(BadgesTable, new JsonObject
    {
      ["userId"] = userId,
      ["kind"] = badgeKind,
      ["awardedAt"] = ResourceJsonHelper.IsoUtc(now),
    });
    return created.Data is not null ? RowToBadge(created.Data) : new ReputationBadge("", userId, badgeKind, now);
  }

  public async Task<ReputationBadge[]> ListBadgesAsync(string userId)
  {
    var rows = await database.FindMany(BadgesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      orderBy = new[] { new { field = "awardedAt", direction = "desc" } },
    }));
    return rows.OfType<JsonObject>().Select(RowToBadge).ToArray();
  }

  public async Task<bool> RevokeBadgeAsync(string userId, string badgeKind)
  {
    var result = await database.DeleteMany(BadgesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field = "kind", @operator = "=", value = badgeKind },
    }));
    return result.Affected > 0;
  }

  string T(string key, string fallback) => translation?.T(key, defaultValue: fallback) ?? fallback;

  public async Task<ResourceHttpResponse> HandleGetReputationAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Params != null && ctx.Params.TryGetValue("id", out var id) ? id : null;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(400, T("reputation.error.missingUserId", "userId is required"), "reputation.error.missingUserId");
    try
    {
      var score = await GetScoreAsync(userId);
      return new(200, new JsonObject
      {
        ["userId"] = score.UserId,
        ["score"] = score.Score,
        ["level"] = score.Level,
        ["updatedAt"] = ResourceJsonHelper.IsoUtc(score.UpdatedAt),
      });
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("reputation.error.readFailed", "Failed to read reputation"), "reputation.error.readFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleGetBadgesAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Params != null && ctx.Params.TryGetValue("id", out var id) ? id : null;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(400, T("reputation.error.missingUserId", "userId is required"), "reputation.error.missingUserId");
    try
    {
      var badges = await ListBadgesAsync(userId);
      var arr = new JsonArray();
      foreach (var b in badges)
      {
        arr.Add(new JsonObject
        {
          ["id"] = b.Id,
          ["userId"] = b.UserId,
          ["kind"] = b.Kind,
          ["awardedAt"] = ResourceJsonHelper.IsoUtc(b.AwardedAt),
        });
      }
      return new(200, arr);
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("reputation.error.badgesFailed", "Failed to list badges"), "reputation.error.badgesFailed");
    }
  }
}

// =========================================================================
// @molecule/api-streak
// =========================================================================

public sealed record StreakConfig(string ActivityKind, double? ResetAfterHours = null, int? FreezesPerPeriod = null);

public sealed record StreakConfigOverrides(double? ResetAfterHours = null, int? FreezesPerPeriod = null);

public sealed record StreakConfigContext(string ActivityKind, string UserId);

public delegate Task<StreakConfigOverrides> StreakConfigResolver(StreakConfigContext context);

public sealed record StreakState(
  string UserId,
  string ActivityKind,
  int CurrentStreak,
  int LongestStreak,
  DateTimeOffset? LastActivityDate,
  int FreezesUsed);

public sealed record StreakUpdateResult(StreakState State, bool FreezeConsumed, bool Reset);

public sealed class StreakService(DatabaseApi database, Translation? translation = null, TimeProvider? clock = null)
{
  public const string Table = "streaks";
  const double HourMs = 3_600_000.0;
  const double DefaultResetHours = 24.0;

  readonly TimeProvider time = clock ?? TimeProvider.System;
  StreakConfigResolver? resolver;

  public void SetConfigResolver(StreakConfigResolver next) => resolver = next;
  public StreakConfigResolver? GetConfigResolver() => resolver;
  public bool ClearConfigResolver()
  {
    var existed = resolver is not null;
    resolver = null;
    return existed;
  }

  public async Task<StreakConfig> ResolveConfigAsync(StreakConfigContext context)
  {
    var defaults = new StreakConfig(context.ActivityKind);
    if (resolver is null) return defaults;
    try
    {
      var overrides = await resolver(context);
      return new StreakConfig(context.ActivityKind, overrides.ResetAfterHours, overrides.FreezesPerPeriod);
    }
    catch
    {
      return defaults;
    }
  }

  static double ResetWindowMs(StreakConfig config) => (config.ResetAfterHours ?? DefaultResetHours) * HourMs;

  public static StreakState InitialState(string userId, string activityKind, DateTimeOffset when) =>
    new(userId, activityKind, 1, 1, when.ToUniversalTime(), 0);

  public static StreakUpdateResult ComputeStreakUpdate(StreakState? previous, StreakConfig config, DateTimeOffset when)
  {
    var utcWhen = when.ToUniversalTime();
    if (previous is null || previous.LastActivityDate is null)
      return new(InitialState(previous?.UserId ?? "", config.ActivityKind, utcWhen), false, false);

    var prev = previous.LastActivityDate.Value.ToUniversalTime();
    var deltaMs = (utcWhen - prev).TotalMilliseconds;
    if (deltaMs < 0)
      return new(previous, false, false);

    var window = ResetWindowMs(config);
    if (deltaMs < window)
      return new(previous with { LastActivityDate = utcWhen }, false, false);

    if (deltaMs < window * 2)
    {
      var nextCurrent = previous.CurrentStreak + 1;
      return new(
        previous with
        {
          CurrentStreak = nextCurrent,
          LongestStreak = Math.Max(previous.LongestStreak, nextCurrent),
          LastActivityDate = utcWhen,
        },
        false,
        false);
    }

    var cap = config.FreezesPerPeriod ?? 0;
    if (cap > 0 && previous.FreezesUsed < cap)
    {
      var nextCurrent = previous.CurrentStreak + 1;
      return new(
        previous with
        {
          CurrentStreak = nextCurrent,
          LongestStreak = Math.Max(previous.LongestStreak, nextCurrent),
          LastActivityDate = utcWhen,
          FreezesUsed = previous.FreezesUsed + 1,
        },
        true,
        false);
    }

    return new(
      previous with
      {
        CurrentStreak = 1,
        LastActivityDate = utcWhen,
        FreezesUsed = 0,
      },
      false,
      true);
  }

  public static StreakUpdateResult ConsumeFreezeUpdate(StreakState previous, StreakConfig config)
  {
    var cap = config.FreezesPerPeriod ?? 0;
    if (cap <= 0 || previous.FreezesUsed >= cap)
      return new(previous, false, false);
    return new(previous with { FreezesUsed = previous.FreezesUsed + 1 }, true, false);
  }

  public static bool IsStale(StreakState state, StreakConfig config, DateTimeOffset? now = null)
  {
    if (state.LastActivityDate is null) return false;
    var current = (now ?? DateTimeOffset.UtcNow).ToUniversalTime();
    return (current - state.LastActivityDate.Value.ToUniversalTime()).TotalMilliseconds >= ResetWindowMs(config) * 2;
  }

  static StreakState RowToState(JsonObject row) => new(
    row["user_id"]?.ToString() ?? "",
    row["activity_kind"]?.ToString() ?? "",
    ResourceJsonHelper.ReadInt(row["current_streak"]),
    ResourceJsonHelper.ReadInt(row["longest_streak"]),
    ResourceJsonHelper.ParseNullableDate(row["last_activity_date"]),
    ResourceJsonHelper.ReadInt(row["freezes_used"]));

  static JsonObject StateToJson(StreakState s) => new()
  {
    ["user_id"] = s.UserId,
    ["activity_kind"] = s.ActivityKind,
    ["current_streak"] = s.CurrentStreak,
    ["longest_streak"] = s.LongestStreak,
    ["last_activity_date"] = s.LastActivityDate is { } dt ? ResourceJsonHelper.IsoUtc(dt) : null,
    ["freezes_used"] = s.FreezesUsed,
  };

  Task<JsonObject?> FindRowAsync(string userId, string activityKind) =>
    database.FindOne(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "user_id", @operator = "=", value = userId },
      new { field = "activity_kind", @operator = "=", value = activityKind },
    }));

  public async Task<StreakUpdateResult> RecordActivityAsync(string userId, StreakConfig config, DateTimeOffset? when = null)
  {
    var ts = (when ?? time.GetUtcNow()).ToUniversalTime();
    var row = await FindRowAsync(userId, config.ActivityKind);
    var previous = row is not null ? RowToState(row) : null;

    var computed = ComputeStreakUpdate(
      previous ?? InitialState(userId, config.ActivityKind, ts) with { CurrentStreak = 0 },
      config,
      ts);
    var next = previous is not null ? computed.State : InitialState(userId, config.ActivityKind, ts);

    if (row is null)
    {
      await database.Create(Table, new JsonObject
      {
        ["user_id"] = next.UserId,
        ["activity_kind"] = next.ActivityKind,
        ["current_streak"] = next.CurrentStreak,
        ["longest_streak"] = next.LongestStreak,
        ["last_activity_date"] = next.LastActivityDate is { } d ? ResourceJsonHelper.IsoUtc(d) : null,
        ["freezes_used"] = next.FreezesUsed,
      });
    }
    else
    {
      await database.UpdateById(Table, row["id"]!.ToString(), new JsonObject
      {
        ["current_streak"] = next.CurrentStreak,
        ["longest_streak"] = next.LongestStreak,
        ["last_activity_date"] = next.LastActivityDate is { } d ? ResourceJsonHelper.IsoUtc(d) : null,
        ["freezes_used"] = next.FreezesUsed,
      });
    }

    return computed with { State = next };
  }

  public async Task<StreakUpdateResult> ConsumeFreezeAsync(string userId, StreakConfig config)
  {
    var row = await FindRowAsync(userId, config.ActivityKind);
    if (row is null)
    {
      return new(new StreakState(userId, config.ActivityKind, 0, 0, null, 0), false, false);
    }

    var result = ConsumeFreezeUpdate(RowToState(row), config);
    if (result.FreezeConsumed)
    {
      await database.UpdateById(Table, row["id"]!.ToString(), new JsonObject
      {
        ["freezes_used"] = result.State.FreezesUsed,
      });
    }
    return result;
  }

  public async Task<StreakState> GetStreakAsync(string userId, string activityKind)
  {
    var row = await FindRowAsync(userId, activityKind);
    return row is not null ? RowToState(row) : new StreakState(userId, activityKind, 0, 0, null, 0);
  }

  public async Task<bool> AuditStreakAsync(string userId, StreakConfig config, DateTimeOffset? now = null)
  {
    var row = await FindRowAsync(userId, config.ActivityKind);
    if (row is null) return false;
    var state = RowToState(row);
    if (!IsStale(state, config, now ?? time.GetUtcNow())) return false;
    await database.UpdateById(Table, row["id"]!.ToString(), new JsonObject
    {
      ["current_streak"] = 0,
      ["freezes_used"] = 0,
    });
    return true;
  }

  string T(string key, string fallback) => translation?.T(key, defaultValue: fallback) ?? fallback;

  public async Task<ResourceHttpResponse> HandleRecordAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var activityKind = ctx.Params != null && ctx.Params.TryGetValue("activityKind", out var kind) ? kind : null;
    if (string.IsNullOrEmpty(activityKind))
      return ResourceJsonHelper.Error(400, T("streak.error.missingActivityKind", "activity_kind is required"), "streak.error.missingActivityKind");
    try
    {
      var config = await ResolveConfigAsync(new StreakConfigContext(activityKind, userId));
      var result = await RecordActivityAsync(userId, config, time.GetUtcNow());
      return new(200, new JsonObject
      {
        ["state"] = StateToJson(result.State),
        ["freezeConsumed"] = result.FreezeConsumed,
        ["reset"] = result.Reset,
      });
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("streak.error.recordFailed", "Failed to record streak activity"), "streak.error.recordFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleReadAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var activityKind = ctx.Params != null && ctx.Params.TryGetValue("activityKind", out var kind) ? kind : null;
    if (string.IsNullOrEmpty(activityKind))
      return ResourceJsonHelper.Error(400, T("streak.error.missingActivityKind", "activity_kind is required"), "streak.error.missingActivityKind");
    try
    {
      return new(200, StateToJson(await GetStreakAsync(userId, activityKind)));
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("streak.error.readFailed", "Failed to read streak"), "streak.error.readFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleFreezeAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var activityKind = ctx.Params != null && ctx.Params.TryGetValue("activityKind", out var kind) ? kind : null;
    if (string.IsNullOrEmpty(activityKind))
      return ResourceJsonHelper.Error(400, T("streak.error.missingActivityKind", "activity_kind is required"), "streak.error.missingActivityKind");
    try
    {
      var config = await ResolveConfigAsync(new StreakConfigContext(activityKind, userId));
      var result = await ConsumeFreezeAsync(userId, config);
      return new(200, new JsonObject
      {
        ["state"] = StateToJson(result.State),
        ["freezeConsumed"] = result.FreezeConsumed,
        ["reset"] = result.Reset,
      });
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("streak.error.freezeFailed", "Failed to consume streak freeze"), "streak.error.freezeFailed");
    }
  }
}

// =========================================================================
// @molecule/api-trash
// =========================================================================

public sealed record TrashItemInput(
  string ResourceType,
  string ResourceId,
  JsonNode? Snapshot,
  string? UserId = null,
  string? Reason = null,
  long? TtlMs = null);

public sealed record ListTrashOptions(
  string? ResourceType = null,
  string? UserId = null,
  bool IncludeInactive = false,
  int Limit = 20,
  int Offset = 0);

public delegate Task TrashRestoreCallback(JsonNode? snapshot, JsonObject trashedItem);

public sealed record TrashRestoreResult(JsonObject TrashedItem, bool CallbackSucceeded);

public sealed class TrashService(DatabaseApi database, Translation? translation = null, TimeProvider? clock = null)
{
  public const string Table = "trashedItems";
  public const string PermissionAction = "manage";
  public const string PermissionResource = "trash";
  public const string AdminPermission = "trash:manage";
  const long MaxTtlMs = 3_153_600_000_000L;
  const int MaxListLimit = 500;

  readonly TimeProvider time = clock ?? TimeProvider.System;
  readonly ConcurrentDictionary<string, TrashRestoreCallback> restoreCallbacks = new(StringComparer.Ordinal);

  public void RegisterRestoreCallback(string resourceType, TrashRestoreCallback callback) => restoreCallbacks[resourceType] = callback;
  public TrashRestoreCallback? GetRestoreCallback(string resourceType) => restoreCallbacks.TryGetValue(resourceType, out var cb) ? cb : null;
  public bool UnregisterRestoreCallback(string resourceType) => restoreCallbacks.TryRemove(resourceType, out _);
  public void ClearRestoreCallbacks() => restoreCallbacks.Clear();

  public static bool IsTrashAdmin(ResourceSession? session)
  {
    if (string.IsNullOrEmpty(session?.UserId)) return false;
    if (session.IsAdmin) return true;
    if (session.Role == "admin") return true;
    if (session.Roles?.Contains("admin", StringComparer.Ordinal) == true) return true;
    if (session.Permissions != null &&
        (session.Permissions.Contains("admin", StringComparer.Ordinal) ||
         session.Permissions.Contains(AdminPermission, StringComparer.Ordinal)))
      return true;
    return false;
  }

  static object[] ActiveOnlyWhere() =>
  [
    new { field = "restoredAt", @operator = "is_null" },
    new { field = "purgedAt", @operator = "is_null" },
  ];

  public async Task<JsonObject> TrashItemAsync(TrashItemInput input)
  {
    string? expiresAt = null;
    if (input.TtlMs is { } ttl and > 0)
    {
      var clamped = Math.Min(ttl, MaxTtlMs);
      var targetMs = Math.Min(time.GetUtcNow().ToUnixTimeMilliseconds() + clamped, 8_640_000_000_000_000L);
      expiresAt = ResourceJsonHelper.IsoUtc(DateTimeOffset.FromUnixTimeMilliseconds(targetMs));
    }

    var created = await database.Create(Table, new JsonObject
    {
      ["resourceType"] = input.ResourceType,
      ["resourceId"] = input.ResourceId,
      ["userId"] = input.UserId,
      ["snapshot"] = input.Snapshot?.DeepClone(),
      ["reason"] = input.Reason,
      ["expiresAt"] = expiresAt,
      ["restoredAt"] = null,
      ["restoredBy"] = null,
      ["purgedAt"] = null,
    });
    return created.Data ?? throw new InvalidOperationException("Failed to trash item");
  }

  public Task<JsonObject?> GetActiveTrashedItemAsync(string resourceType, string resourceId)
  {
    List<object> where =
    [
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    ];
    where.AddRange(ActiveOnlyWhere());
    return database.FindOne(Table, ResourceJsonHelper.ToElement(where));
  }

  public Task<JsonObject?> GetTrashedItemByIdAsync(string trashId) => database.FindById(Table, trashId);

  List<object> BuildWhere(string? resourceType, string? userId, bool includeInactive)
  {
    List<object> where = [];
    if (!string.IsNullOrEmpty(resourceType))
      where.Add(new { field = "resourceType", @operator = "=", value = resourceType });
    if (!string.IsNullOrEmpty(userId))
      where.Add(new { field = "userId", @operator = "=", value = userId });
    if (!includeInactive)
      where.AddRange(ActiveOnlyWhere());
    return where;
  }

  public async Task<JsonObject> ListTrashedItemsAsync(ListTrashOptions? options = null)
  {
    var opts = options ?? new ListTrashOptions();
    var where = BuildWhere(opts.ResourceType, opts.UserId, opts.IncludeInactive);
    var whereEl = ResourceJsonHelper.ToElement(where);
    var dataTask = database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "trashedAt", direction = "desc" } },
      limit = opts.Limit,
      offset = opts.Offset,
    }));
    var totalTask = database.Count(Table, whereEl);
    await Task.WhenAll(dataTask, totalTask);
    return new JsonObject
    {
      ["data"] = dataTask.Result,
      ["total"] = totalTask.Result,
      ["limit"] = opts.Limit,
      ["offset"] = opts.Offset,
    };
  }

  public Task<long> CountTrashedItemsAsync(string? resourceType = null, string? userId = null, bool includeInactive = false) =>
    database.Count(Table, ResourceJsonHelper.ToElement(BuildWhere(resourceType, userId, includeInactive)));

  public async Task<TrashRestoreResult?> RestoreFromTrashAsync(string trashId, string? userId, TrashRestoreCallback callback)
  {
    var target = await GetTrashedItemByIdAsync(trashId);
    if (target is null) return null;
    if (target["restoredAt"] is not null || target["purgedAt"] is not null) return null;

    await callback(target["snapshot"], target);

    var updated = await database.UpdateById(Table, trashId, new JsonObject
    {
      ["restoredAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
      ["restoredBy"] = userId,
    });
    if (updated.Data is null)
      throw new InvalidOperationException("Failed to update trash row after restore");
    return new(updated.Data, true);
  }

  public async Task<JsonObject?> PurgeItemAsync(string trashId)
  {
    var target = await GetTrashedItemByIdAsync(trashId);
    if (target is null || target["purgedAt"] is not null) return null;
    var updated = await database.UpdateById(Table, trashId, new JsonObject
    {
      ["purgedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
    });
    return updated.Data;
  }

  public async Task<bool> PurgeItemHardAsync(string trashId) =>
    (await database.DeleteById(Table, trashId)).Affected > 0;

  public async Task<long> PurgeExpiredAsync(DateTimeOffset? now = null)
  {
    var ts = ResourceJsonHelper.IsoUtc(now ?? time.GetUtcNow());
    List<object> where = [new { field = "expiresAt", @operator = "<=", value = ts }];
    where.AddRange(ActiveOnlyWhere());
    var updated = await database.UpdateMany(Table, ResourceJsonHelper.ToElement(where), new JsonObject
    {
      ["purgedAt"] = ts,
    });
    return updated.Affected;
  }

  public async Task<long> DeleteTrashForResourceAsync(string resourceType, string resourceId) =>
    (await database.DeleteMany(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    }))).Affected;

  string T(string key, string fallback) => translation?.T(key, defaultValue: fallback) ?? fallback;

  public async Task<ResourceHttpResponse> HandleTrashAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var resourceType = ctx.Params != null && ctx.Params.TryGetValue("resourceType", out var rt) ? rt : null;
    var resourceId = ctx.Params != null && ctx.Params.TryGetValue("resourceId", out var rid) ? rid : null;
    if (string.IsNullOrEmpty(resourceType) || string.IsNullOrEmpty(resourceId))
      return ResourceJsonHelper.Error(400, T("trash.error.missingResource", "Resource type and ID are required"), "trash.error.missingResource");
    if (ctx.Body is not JsonObject body || !body.ContainsKey("snapshot"))
      return ResourceJsonHelper.Error(400, "snapshot: Required", "trash.error.validationFailed");

    string? reason = null;
    if (body["reason"] is { } reasonNode)
    {
      if (reasonNode is not JsonValue rv || !rv.TryGetValue<string>(out var r) || r.Length > 2000)
        return ResourceJsonHelper.Error(400, "reason: Invalid reason", "trash.error.validationFailed");
      reason = r;
    }

    long? ttlMs = null;
    if (body["ttlMs"] is { } ttlNode)
    {
      if (ttlNode is not JsonValue tv || !tv.TryGetValue<long>(out var t) || t <= 0 || t > MaxTtlMs)
        return ResourceJsonHelper.Error(400, "ttlMs: Invalid ttlMs", "trash.error.validationFailed");
      ttlMs = t;
    }

    try
    {
      var item = await TrashItemAsync(new TrashItemInput(resourceType, resourceId, body["snapshot"], userId, reason, ttlMs));
      return new(201, item);
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("trash.error.trashFailed", "Failed to trash item"), "trash.error.trashFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleListAsync(ResourceHttpContext ctx)
  {
    var sessionUserId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(sessionUserId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var requestedUser = ctx.Query != null && ctx.Query.TryGetValue("userId", out var u) ? u : null;
    var userId = ctx.TrashAdmin ? requestedUser : sessionUserId;
    var limit = ctx.Query != null && ctx.Query.TryGetValue("limit", out var lStr) && int.TryParse(lStr, out var lVal) && lVal != 0
      ? Math.Min(MaxListLimit, Math.Max(1, lVal))
      : 20;
    var offset = ctx.Query != null && ctx.Query.TryGetValue("offset", out var oStr) && int.TryParse(oStr, out var oVal) ? oVal : 0;
    var resourceType = ctx.Query != null && ctx.Query.TryGetValue("resourceType", out var rt) ? rt : null;
    var includeInactive = ctx.Query != null && ctx.Query.TryGetValue("includeInactive", out var inc) && (inc == "true" || inc == "1");
    try
    {
      return new(200, await ListTrashedItemsAsync(new ListTrashOptions(resourceType, userId, includeInactive, limit, offset)));
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("trash.error.listFailed", "Failed to list trashed items"), "trash.error.listFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleCountAsync(ResourceHttpContext ctx)
  {
    var sessionUserId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(sessionUserId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var requestedUser = ctx.Query != null && ctx.Query.TryGetValue("userId", out var u) ? u : null;
    var userId = ctx.TrashAdmin ? requestedUser : sessionUserId;
    var resourceType = ctx.Query != null && ctx.Query.TryGetValue("resourceType", out var rt) ? rt : null;
    var includeInactive = ctx.Query != null && ctx.Query.TryGetValue("includeInactive", out var inc) && (inc == "true" || inc == "1");
    try
    {
      var total = await CountTrashedItemsAsync(resourceType, userId, includeInactive);
      return new(200, new JsonObject { ["total"] = total });
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("trash.error.countFailed", "Failed to count trashed items"), "trash.error.countFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleReadAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var trashId = ctx.Params != null && ctx.Params.TryGetValue("trashId", out var tid) ? tid : null;
    if (string.IsNullOrEmpty(trashId))
      return ResourceJsonHelper.Error(400, T("trash.error.missingId", "Trash ID is required"), "trash.error.missingId");
    try
    {
      var item = await GetTrashedItemByIdAsync(trashId);
      if (item is null || (!ctx.TrashAdmin && item["userId"]?.ToString() != userId))
        return ResourceJsonHelper.Error(404, T("trash.error.notFound", "Trashed item not found"), "trash.error.notFound");
      return new(200, item);
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("trash.error.readFailed", "Failed to read trashed item"), "trash.error.readFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandleRestoreAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var trashId = ctx.Params != null && ctx.Params.TryGetValue("trashId", out var tid) ? tid : null;
    if (string.IsNullOrEmpty(trashId))
      return ResourceJsonHelper.Error(400, T("trash.error.missingId", "Trash ID is required"), "trash.error.missingId");

    var target = await GetTrashedItemByIdAsync(trashId);
    if (target is null || (!ctx.TrashAdmin && target["userId"]?.ToString() != userId))
      return ResourceJsonHelper.Error(404, T("trash.error.notFound", "Trashed item not found"), "trash.error.notFound");
    if (target["restoredAt"] is not null || target["purgedAt"] is not null)
      return ResourceJsonHelper.Error(409, T("trash.error.alreadyResolved", "Trashed item has already been restored or purged"), "trash.error.alreadyResolved");

    var callback = GetRestoreCallback(target["resourceType"]?.ToString() ?? "");
    if (callback is null)
      return ResourceJsonHelper.Error(501, T("trash.error.noRestoreHandler", "No restore handler is registered for this resource type"), "trash.error.noRestoreHandler");

    try
    {
      var result = await RestoreFromTrashAsync(trashId, userId, callback);
      if (result is null)
        return ResourceJsonHelper.Error(404, T("trash.error.notFound", "Trashed item not found"), "trash.error.notFound");
      return new(200, result.TrashedItem);
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("trash.error.restoreFailed", "Failed to restore trashed item"), "trash.error.restoreFailed");
    }
  }

  public async Task<ResourceHttpResponse> HandlePurgeAsync(ResourceHttpContext ctx)
  {
    var userId = ctx.Session?.UserId;
    if (string.IsNullOrEmpty(userId))
      return ResourceJsonHelper.Error(401, T("resource.error.unauthorized", "Unauthorized."), "resource.error.unauthorized");
    var trashId = ctx.Params != null && ctx.Params.TryGetValue("trashId", out var tid) ? tid : null;
    if (string.IsNullOrEmpty(trashId))
      return ResourceJsonHelper.Error(400, T("trash.error.missingId", "Trash ID is required"), "trash.error.missingId");

    try
    {
      var target = await GetTrashedItemByIdAsync(trashId);
      if (target is null || (!ctx.TrashAdmin && target["userId"]?.ToString() != userId))
        return ResourceJsonHelper.Error(404, T("trash.error.notFound", "Trashed item not found"), "trash.error.notFound");
      var purged = await PurgeItemAsync(trashId);
      if (purged is null)
        return ResourceJsonHelper.Error(404, T("trash.error.notFound", "Trashed item not found"), "trash.error.notFound");
      return new(200, purged);
    }
    catch
    {
      return ResourceJsonHelper.Error(500, T("trash.error.purgeFailed", "Failed to purge trashed item"), "trash.error.purgeFailed");
    }
  }
}
