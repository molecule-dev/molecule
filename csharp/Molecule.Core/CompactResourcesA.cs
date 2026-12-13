using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

// =========================================================================
// @molecule/api-resource-payment
// =========================================================================

public sealed record ResourcePaymentPlan(
  string PlanKey,
  string PlatformKey,
  string PlatformProductId,
  string Alias,
  string Period,
  string Price,
  string Title,
  string Description,
  bool Premium,
  string[]? PlatformPriceIds = null,
  bool? AutoRenews = null,
  string? ShortDescription = null,
  string? HighlightedDescription = null);

public sealed class PaymentRecordConflictException(string platformKey, string transactionId, Exception? inner = null)
  : Exception($"Payment record already exists for {platformKey} transaction {transactionId}", inner)
{
  public string PlatformKey { get; } = platformKey;
  public string TransactionId { get; } = transactionId;
}

public sealed record PaymentRecordInput(
  string UserId,
  string PlatformKey,
  string TransactionId,
  string ProductId,
  JsonObject? Data = null,
  string? Receipt = null);

public sealed class PaymentPlanRegistry
{
  readonly ConcurrentDictionary<string, ResourcePaymentPlan> plans = new(StringComparer.Ordinal);

  public PaymentPlanRegistry(bool production = false)
  {
    var stripeId = production ? "price_prod_id" : "price_test_id";
    plans[""] = new("", "", "", "", "", "", "Free", "Certain features are limited. Upgrade your plan to unlock premium features.", false, ShortDescription: "Limited features and usage.");
    plans["stripeMonthly"] = new("stripeMonthly", "stripe", stripeId, "monthly", "month", "$5", "Monthly", "Premium features and unlimited usage.", true, AutoRenews: true);
    plans["stripeYearly"] = new("stripeYearly", "stripe", stripeId, "yearly", "year", "$55", "Yearly", "Premium features and unlimited usage.", true, AutoRenews: true, HighlightedDescription: "Get one month free, every year.");
    plans["appleMonthly"] = new("appleMonthly", "apple", "molecule_monthly_early_adopter", "monthly", "month", "$5.99", "Monthly", "Premium features and unlimited usage.", true, AutoRenews: true);
    plans["appleYearly"] = new("appleYearly", "apple", "molecule_yearly_early_adopter", "yearly", "year", "$64.99", "Yearly", "Premium features and unlimited usage.", true, AutoRenews: true, HighlightedDescription: "Get one month free, every year.");
    plans["googleMonthly"] = new("googleMonthly", "google", "monthly_early_adopter", "monthly", "month", "$5.99", "Monthly", "Premium features and unlimited usage.", true, AutoRenews: true);
    plans["googleYearly"] = new("googleYearly", "google", "yearly_early_adopter", "yearly", "year", "$64.99", "Yearly", "Premium features and unlimited usage.", true, AutoRenews: true, HighlightedDescription: "Get one month free, every year.");
  }

  public ResourcePaymentPlan? FindPlan(string planKey) => plans.TryGetValue(planKey, out var plan) ? plan : null;

  public ResourcePaymentPlan? FindPlanByProductId(string productId)
  {
    if (string.IsNullOrEmpty(productId)) return null;
    foreach (var plan in plans.Values)
    {
      if (!string.IsNullOrEmpty(plan.PlatformProductId) && plan.PlatformProductId == productId)
        return plan;
      if (plan.PlatformPriceIds != null && plan.PlatformPriceIds.Contains(productId, StringComparer.Ordinal))
        return plan;
    }
    return null;
  }

  public ResourcePaymentPlan? GetDefaultPlan() => FindPlan("");
  public ResourcePaymentPlan[] GetAllPlans() => [.. plans.Values];

  public void RegisterPlans(IReadOnlyDictionary<string, ResourcePaymentPlan> customPlans)
  {
    foreach (var (key, plan) in customPlans)
    {
      var alias = plan.Alias is "monthly" or "yearly" ? plan.Alias : "";
      var period = plan.Period is "month" or "year" ? plan.Period : "";
      plans[key] = plan with { Alias = alias, Period = period };
    }
  }

  public static long GetPeriodTimeMs(string period, DateTimeOffset? now = null)
  {
    var dt = (now ?? DateTimeOffset.UtcNow).UtcDateTime;
    var oneYearMs = (long)(dt.AddYears(1) - dt).TotalMilliseconds;
    return period switch
    {
      "month" => (long)Math.Round(oneYearMs / 12.0, MidpointRounding.AwayFromZero),
      "year" => oneYearMs,
      _ => 0,
    };
  }
}

public sealed class PaymentRecordResourceService(DatabaseApi database, AnalyticsApi? analytics = null)
{
  public const string TableName = "payments";

  static bool IsUniqueConstraintViolation(Exception error)
  {
    var msg = error.Message;
    if (error.Data["code"]?.ToString() is "23505" or "ER_DUP_ENTRY" or "SQLITE_CONSTRAINT_UNIQUE" or "SQLITE_CONSTRAINT_PRIMARYKEY")
      return true;
    return msg.Contains("duplicate key", StringComparison.OrdinalIgnoreCase) ||
           msg.Contains("unique constraint", StringComparison.OrdinalIgnoreCase);
  }

  public async Task StoreAsync(PaymentRecordInput record)
  {
    try
    {
      await database.Create(TableName, new JsonObject
      {
        ["userId"] = record.UserId,
        ["platformKey"] = record.PlatformKey,
        ["transactionId"] = record.TransactionId,
        ["productId"] = record.ProductId,
        ["data"] = (record.Data ?? new JsonObject()).ToJsonString(),
        ["receipt"] = record.Receipt,
      });
      if (analytics != null)
      {
        try
        {
          await analytics.Track(new AnalyticsEvent(
            "payment.record_stored",
            new Dictionary<string, object> { ["platformKey"] = record.PlatformKey, ["productId"] = record.ProductId },
            UserId: record.UserId));
        }
        catch { }
      }
    }
    catch (Exception ex) when (IsUniqueConstraintViolation(ex))
    {
      if (analytics != null)
      {
        try
        {
          await analytics.Track(new AnalyticsEvent(
            "payment.record_store_conflict",
            new Dictionary<string, object> { ["platformKey"] = record.PlatformKey, ["productId"] = record.ProductId },
            UserId: record.UserId));
        }
        catch { }
      }
      throw new PaymentRecordConflictException(record.PlatformKey, record.TransactionId, ex);
    }
  }

  public async Task<JsonObject?> FindByTransactionAsync(string platformKey, string transactionId)
  {
    try
    {
      return await database.FindOne(TableName, ResourceJsonHelper.ToElement(new[]
      {
        new { field = "transactionId", @operator = "=", value = transactionId },
        new { field = "platformKey", @operator = "=", value = platformKey },
      }));
    }
    catch { return null; }
  }

  public async Task<JsonObject?> FindByCustomerDataAsync(string platformKey, string key, string value)
  {
    try
    {
      var res = await database.Query(
        $"SELECT \"userId\" FROM \"{TableName}\" WHERE \"platformKey\" = $1 AND \"data\"->>CAST($2 AS text) = $3 ORDER BY \"updatedAt\" DESC LIMIT 1",
        platformKey, key, value);
      return res.Rows.Count > 0 ? res.Rows[0] as JsonObject : null;
    }
    catch { return null; }
  }

  public async Task<JsonObject?> FindByUserIdAsync(string userId, string platformKey)
  {
    try
    {
      var rows = await database.FindMany(TableName, ResourceJsonHelper.ToElement(new
      {
        where = new[]
        {
          new { field = "userId", @operator = "=", value = userId },
          new { field = "platformKey", @operator = "=", value = platformKey },
        },
        orderBy = new[] { new { field = "updatedAt", direction = "desc" } },
        limit = 1,
      }));
      return rows.Count > 0 ? rows[0] as JsonObject : null;
    }
    catch { return null; }
  }

  public async Task DeleteByUserIdAsync(string userId)
  {
    try
    {
      await database.DeleteMany(TableName, ResourceJsonHelper.ToElement(new[]
      {
        new { field = "userId", @operator = "=", value = userId },
      }));
    }
    catch { }
  }
}

// =========================================================================
// @molecule/api-resource-feature-flag
// =========================================================================

public sealed class FeatureFlagResourceService(DatabaseApi database)
{
  public const string FlagsTable = "feature_flags";
  public const string RulesTable = "feature_flag_targeting_rules";

  public async Task<JsonObject> ListFlagsForUserAsync(
    string userId,
    int page = 1,
    int limit = 50,
    string? projectId = null,
    string? environment = null,
    string? state = null)
  {
    List<object> where = [new { field = "user_id", @operator = "=", value = userId }];
    if (!string.IsNullOrEmpty(projectId)) where.Add(new { field = "project_id", @operator = "=", value = projectId });
    if (!string.IsNullOrEmpty(environment)) where.Add(new { field = "environment", @operator = "=", value = environment });
    if (!string.IsNullOrEmpty(state)) where.Add(new { field = "state", @operator = "=", value = state });
    var offset = (page - 1) * limit;
    var whereEl = ResourceJsonHelper.ToElement(where);
    var dataTask = database.FindMany(FlagsTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "updated_at", direction = "desc" },
        new { field = "created_at", direction = "desc" },
      },
      limit,
      offset,
    }));
    var totalTask = database.Count(FlagsTable, whereEl);
    await Task.WhenAll(dataTask, totalTask);
    return new JsonObject
    {
      ["data"] = dataTask.Result,
      ["total"] = totalTask.Result,
      ["page"] = page,
      ["limit"] = limit,
    };
  }

  public async Task<JsonObject?> GetFlagForUserAsync(string flagId, string userId)
  {
    var row = await database.FindById(FlagsTable, flagId);
    return row is not null && row["user_id"]?.ToString() == userId ? row : null;
  }

  public async Task<JsonObject> CreateFlagForUserAsync(string userId, JsonObject data)
  {
    var created = await database.Create(FlagsTable, new JsonObject
    {
      ["user_id"] = userId,
      ["project_id"] = data["project_id"]?.DeepClone(),
      ["key"] = data["key"]?.ToString() ?? "",
      ["name"] = data["name"]?.ToString() ?? "",
      ["description"] = data["description"]?.DeepClone(),
      ["flag_type"] = data["flag_type"]?.ToString() ?? "boolean",
      ["default_value"] = data["default_value"]?.DeepClone() ?? JsonValue.Create(false),
      ["rollout_percentage"] = data["rollout_percentage"]?.DeepClone() ?? JsonValue.Create(0),
      ["is_enabled"] = data["is_enabled"]?.DeepClone() ?? JsonValue.Create(false),
      ["state"] = "off",
      ["environment"] = data["environment"]?.ToString() ?? "production",
      ["stale_days"] = data["stale_days"]?.DeepClone() ?? JsonValue.Create(30),
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdateFlagForUserAsync(string flagId, string userId, JsonObject patch)
  {
    var existing = await GetFlagForUserAsync(flagId, userId);
    if (existing is null) return null;
    await database.UpdateById(FlagsTable, flagId, patch);
    return await database.FindById(FlagsTable, flagId);
  }

  public async Task<bool> DeleteFlagForUserAsync(string flagId, string userId)
  {
    var existing = await GetFlagForUserAsync(flagId, userId);
    if (existing is null) return false;
    await database.DeleteById(FlagsTable, flagId);
    return true;
  }

  public async Task<JsonArray?> ListRulesForFlagAsync(string flagId, string userId)
  {
    if (await GetFlagForUserAsync(flagId, userId) is null) return null;
    return await database.FindMany(RulesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "flag_id", @operator = "=", value = flagId } },
      orderBy = new[] { new { field = "priority", direction = "asc" } },
    }));
  }

  public async Task<JsonObject?> AddRuleToFlagAsync(string flagId, string userId, JsonObject data)
  {
    if (await GetFlagForUserAsync(flagId, userId) is null) return null;
    var created = await database.Create(RulesTable, new JsonObject
    {
      ["flag_id"] = flagId,
      ["attribute"] = data["attribute"]?.ToString() ?? "",
      ["operator"] = data["operator"]?.ToString() ?? "",
      ["value"] = data["value"]?.DeepClone(),
      ["serve_value"] = data["serve_value"]?.DeepClone(),
      ["priority"] = data["priority"]?.DeepClone() ?? JsonValue.Create(100),
      ["description"] = data["description"]?.DeepClone(),
    });
    return created.Data!;
  }

  public async Task<bool> DeleteRuleAsync(string ruleId, string flagId, string userId)
  {
    if (await GetFlagForUserAsync(flagId, userId) is null) return false;
    var rule = await database.FindById(RulesTable, ruleId);
    if (rule is null || rule["flag_id"]?.ToString() != flagId) return false;
    await database.DeleteById(RulesTable, ruleId);
    return true;
  }
}

// =========================================================================
// @molecule/api-resource-readings
// =========================================================================

public sealed class ReadingsResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "readings";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  static readonly IReadOnlyDictionary<string, string> GranularityTrunc = new Dictionary<string, string>(StringComparer.Ordinal)
  {
    ["5min"] = "date_trunc('minute', recorded_at) - (extract(minute FROM recorded_at)::int % 5) * interval '1 minute'",
    ["hour"] = "date_trunc('hour', recorded_at)",
    ["day"] = "date_trunc('day', recorded_at)",
  };

  public async Task<JsonObject> IngestReadingAsync(string ownerId, JsonObject data)
  {
    var created = await database.Create(Table, new JsonObject
    {
      ["owner_id"] = ownerId,
      ["sensor_id"] = data["sensor_id"]?.ToString() ?? "",
      ["metric"] = data["metric"]?.ToString() ?? "",
      ["value"] = data["value"]?.DeepClone() ?? JsonValue.Create(0),
      ["unit"] = data["unit"]?.DeepClone(),
      ["recorded_at"] = data["recorded_at"]?.ToString() ?? ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
      ["metadata"] = data["metadata"]?.DeepClone(),
    });
    return created.Data!;
  }

  public async Task<int> IngestBulkAsync(string ownerId, IReadOnlyList<JsonObject> readings)
  {
    var count = 0;
    foreach (var r in readings)
    {
      await IngestReadingAsync(ownerId, r);
      count++;
    }
    return count;
  }

  public async Task<JsonArray> ListRawReadingsAsync(
    string ownerId,
    string? sensorId = null,
    string? metric = null,
    string? from = null,
    string? to = null,
    int limit = 1000)
  {
    List<object> where = [new { field = "owner_id", @operator = "=", value = ownerId }];
    if (!string.IsNullOrEmpty(sensorId)) where.Add(new { field = "sensor_id", @operator = "=", value = sensorId });
    if (!string.IsNullOrEmpty(metric)) where.Add(new { field = "metric", @operator = "=", value = metric });
    if (!string.IsNullOrEmpty(from)) where.Add(new { field = "recorded_at", @operator = ">=", value = from });
    if (!string.IsNullOrEmpty(to)) where.Add(new { field = "recorded_at", @operator = "<=", value = to });

    var rows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "recorded_at", direction = "asc" } },
      limit,
    }));
    var points = new JsonArray();
    foreach (var item in rows.OfType<JsonObject>())
    {
      points.Add(new JsonObject
      {
        ["recorded_at"] = item["recorded_at"]?.ToString() ?? "",
        ["value"] = ReadDouble(item["value"]),
        ["metric"] = item["metric"]?.ToString() ?? "",
        ["sensor_id"] = item["sensor_id"]?.ToString() ?? "",
        ["unit"] = item["unit"]?.DeepClone(),
      });
    }
    return points;
  }

  public async Task<JsonArray> ListAggregatedReadingsAsync(
    string ownerId,
    string granularity,
    string? sensorId = null,
    string? metric = null,
    string? from = null,
    string? to = null,
    int limit = 5000)
  {
    if (!GranularityTrunc.TryGetValue(granularity, out var trunc))
      throw new ArgumentException($"Unsupported granularity: {granularity}", nameof(granularity));

    List<object?> parameters = [ownerId];
    var where = "WHERE owner_id = $1";
    if (!string.IsNullOrEmpty(sensorId)) { parameters.Add(sensorId); where += $"\n      AND sensor_id = ${parameters.Count}"; }
    if (!string.IsNullOrEmpty(metric)) { parameters.Add(metric); where += $"\n      AND metric = ${parameters.Count}"; }
    if (!string.IsNullOrEmpty(from)) { parameters.Add(from); where += $"\n      AND recorded_at >= ${parameters.Count}"; }
    if (!string.IsNullOrEmpty(to)) { parameters.Add(to); where += $"\n      AND recorded_at <= ${parameters.Count}"; }

    var sql = $"""
      SELECT
        {trunc} AS bucket_at,
        metric,
        sensor_id,
        MIN(value) AS min,
        MAX(value) AS max,
        AVG(value) AS avg,
        SUM(value) AS sum,
        COUNT(*) AS count
      FROM {Table}
      {where}
      GROUP BY bucket_at, metric, sensor_id
      ORDER BY bucket_at ASC
      LIMIT {limit}
      """;

    var res = await database.Query(sql, [.. parameters]);
    var points = new JsonArray();
    foreach (var row in res.Rows.OfType<JsonObject>())
    {
      points.Add(new JsonObject
      {
        ["bucket_at"] = row["bucket_at"]?.ToString() ?? "",
        ["metric"] = row["metric"]?.ToString() ?? "",
        ["sensor_id"] = row["sensor_id"]?.ToString() ?? "",
        ["min"] = ReadDouble(row["min"]),
        ["max"] = ReadDouble(row["max"]),
        ["avg"] = ReadDouble(row["avg"]),
        ["sum"] = ReadDouble(row["sum"]),
        ["count"] = ReadDouble(row["count"]),
      });
    }
    return points;
  }

  public Task<long> CountReadingsAsync(string ownerId) =>
    database.Count(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "owner_id", @operator = "=", value = ownerId },
    }));

  static double ReadDouble(JsonNode? node)
  {
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d)) return d;
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<int>(out var i)) return i;
      if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) return p;
    }
    return 0.0;
  }
}

// =========================================================================
// @molecule/api-resource-event-type
// =========================================================================

public sealed record AvailabilityRuleInput(int DayOfWeek, int StartMinute, int EndMinute, string Timezone = "UTC");
public sealed record AvailabilitySlot(string Start, string End, bool Available);

public sealed class EventTypeResourceService(DatabaseApi database)
{
  public const string EventTypesTable = "event_types";
  public const string RulesTable = "availability_rules";

  public Task<JsonArray> ListEventTypesForOwnerAsync(string ownerId, bool includeInactive = false)
  {
    List<object> where = [new { field = "owner_id", @operator = "=", value = ownerId }];
    if (!includeInactive) where.Add(new { field = "is_active", @operator = "=", value = true });
    return database.FindMany(EventTypesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "position", direction = "asc" },
        new { field = "created_at", direction = "asc" },
      },
    }));
  }

  public Task<JsonObject?> GetEventTypeBySlugAsync(string slug) =>
    database.FindOne(EventTypesTable, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "slug", @operator = "=", value = slug },
      new { field = "is_active", @operator = "=", value = true },
    }));

  public async Task<JsonObject?> GetEventTypeForOwnerAsync(string eventTypeId, string ownerId)
  {
    var row = await database.FindById(EventTypesTable, eventTypeId);
    return row is not null && row["owner_id"]?.ToString() == ownerId ? row : null;
  }

  public async Task<JsonObject> CreateEventTypeForOwnerAsync(string ownerId, JsonObject data)
  {
    var created = await database.Create(EventTypesTable, new JsonObject
    {
      ["owner_id"] = ownerId,
      ["name"] = data["name"]?.ToString() ?? "",
      ["slug"] = data["slug"]?.ToString() ?? "",
      ["description"] = data["description"]?.DeepClone(),
      ["duration_minutes"] = data["duration_minutes"]?.DeepClone() ?? JsonValue.Create(30),
      ["location_kind"] = data["location_kind"]?.ToString() ?? "video",
      ["location_value"] = data["location_value"]?.DeepClone(),
      ["buffer_before_minutes"] = data["buffer_before_minutes"]?.DeepClone() ?? JsonValue.Create(0),
      ["buffer_after_minutes"] = data["buffer_after_minutes"]?.DeepClone() ?? JsonValue.Create(0),
      ["min_notice_minutes"] = data["min_notice_minutes"]?.DeepClone() ?? JsonValue.Create(240),
      ["max_per_day"] = data["max_per_day"]?.DeepClone(),
      ["requires_confirmation"] = data["requires_confirmation"]?.DeepClone() ?? JsonValue.Create(false),
      ["color"] = data["color"]?.DeepClone(),
      ["is_active"] = data["is_active"]?.DeepClone() ?? JsonValue.Create(true),
      ["position"] = data["position"]?.DeepClone() ?? JsonValue.Create(0),
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdateEventTypeForOwnerAsync(string eventTypeId, string ownerId, JsonObject patch)
  {
    if (await GetEventTypeForOwnerAsync(eventTypeId, ownerId) is null) return null;
    await database.UpdateById(EventTypesTable, eventTypeId, patch);
    return await database.FindById(EventTypesTable, eventTypeId);
  }

  public async Task<bool> DeleteEventTypeForOwnerAsync(string eventTypeId, string ownerId)
  {
    if (await GetEventTypeForOwnerAsync(eventTypeId, ownerId) is null) return false;
    await database.DeleteById(EventTypesTable, eventTypeId);
    return true;
  }

  public Task<JsonArray> ListAvailabilityRulesForUserAsync(string userId) =>
    database.FindMany(RulesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "user_id", @operator = "=", value = userId } },
      orderBy = new[]
      {
        new { field = "day_of_week", direction = "asc" },
        new { field = "start_minute", direction = "asc" },
      },
    }));

  public async Task<JsonArray> SetAvailabilityRulesForUserAsync(string userId, IReadOnlyList<AvailabilityRuleInput> rules)
  {
    var existing = await ListAvailabilityRulesForUserAsync(userId);
    foreach (var row in existing.OfType<JsonObject>())
      await database.DeleteById(RulesTable, row["id"]!.ToString());
    foreach (var rule in rules)
    {
      await database.Create(RulesTable, new JsonObject
      {
        ["user_id"] = userId,
        ["day_of_week"] = rule.DayOfWeek,
        ["start_minute"] = rule.StartMinute,
        ["end_minute"] = rule.EndMinute,
        ["timezone"] = rule.Timezone,
      });
    }
    return await ListAvailabilityRulesForUserAsync(userId);
  }

  public static AvailabilitySlot[] GenerateSlots(
    string date,
    int durationMinutes,
    IReadOnlyList<AvailabilityRuleInput> rules,
    int bufferBeforeMinutes = 0,
    int bufferAfterMinutes = 0)
  {
    if (!DateTimeOffset.TryParseExact(date + "T00:00:00Z", "yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var day))
      return [];
    var dow = (int)day.UtcDateTime.DayOfWeek;
    var totalSlotMinutes = durationMinutes + bufferBeforeMinutes + bufferAfterMinutes;
    if (totalSlotMinutes <= 0) return [];

    List<AvailabilitySlot> slots = [];
    foreach (var rule in rules)
    {
      if (rule.DayOfWeek != dow) continue;
      var cursor = rule.StartMinute;
      while (cursor + totalSlotMinutes <= rule.EndMinute)
      {
        var start = day.AddMinutes(cursor);
        var end = start.AddMinutes(durationMinutes);
        slots.Add(new AvailabilitySlot(ResourceJsonHelper.IsoUtc(start), ResourceJsonHelper.IsoUtc(end), true));
        cursor += totalSlotMinutes;
      }
    }
    return [.. slots];
  }
}

// =========================================================================
// @molecule/api-resource-meeting
// =========================================================================

public sealed class MeetingResourceService(DatabaseApi database)
{
  public const string MeetingsTable = "meetings";
  public const string ActionItemsTable = "meeting_action_items";

  public async Task<JsonObject> ListMeetingsForOwnerAsync(string ownerId, string? status = null, int page = 1, int limit = 50)
  {
    var safePage = page >= 1 ? page : 1;
    var safeLimit = limit >= 1 ? Math.Min(200, limit) : 50;
    List<object> where = [new { field = "owner_id", @operator = "=", value = ownerId }];
    if (!string.IsNullOrEmpty(status)) where.Add(new { field = "status", @operator = "=", value = status });
    var offset = (safePage - 1) * safeLimit;
    var whereEl = ResourceJsonHelper.ToElement(where);
    var dataTask = database.FindMany(MeetingsTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "scheduled_at", direction = "desc" } },
      limit = safeLimit,
      offset,
    }));
    var totalTask = database.Count(MeetingsTable, whereEl);
    await Task.WhenAll(dataTask, totalTask);
    return new JsonObject
    {
      ["data"] = dataTask.Result,
      ["total"] = totalTask.Result,
    };
  }

  public async Task<JsonObject?> GetMeetingForOwnerAsync(string meetingId, string ownerId)
  {
    var row = await database.FindById(MeetingsTable, meetingId);
    return row is not null && row["owner_id"]?.ToString() == ownerId ? row : null;
  }

  public async Task<JsonObject> CreateMeetingForOwnerAsync(string ownerId, JsonObject data)
  {
    var scheduledAt = data["scheduled_at"]?.ToString();
    var created = await database.Create(MeetingsTable, new JsonObject
    {
      ["owner_id"] = ownerId,
      ["title"] = data["title"]?.ToString() ?? "",
      ["description"] = data["description"]?.DeepClone(),
      ["status"] = !string.IsNullOrEmpty(scheduledAt) ? "scheduled" : "completed",
      ["scheduled_at"] = scheduledAt,
      ["started_at"] = null,
      ["ended_at"] = null,
      ["duration_seconds"] = 0,
      ["recording_url"] = null,
      ["transcript"] = null,
      ["summary"] = null,
      ["attendees"] = data["attendees"]?.DeepClone() ?? new JsonArray(),
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdateMeetingForOwnerAsync(string meetingId, string ownerId, JsonObject patch)
  {
    var existing = await GetMeetingForOwnerAsync(meetingId, ownerId);
    if (existing is null) return null;
    var updates = patch.DeepClone().AsObject();
    var startRaw = updates["started_at"]?.ToString() ?? existing["started_at"]?.ToString();
    var endRaw = updates["ended_at"]?.ToString() ?? existing["ended_at"]?.ToString();
    if (!string.IsNullOrEmpty(startRaw) && !string.IsNullOrEmpty(endRaw) &&
        DateTimeOffset.TryParse(startRaw, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var s) &&
        DateTimeOffset.TryParse(endRaw, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var e) &&
        e > s)
    {
      updates["duration_seconds"] = (long)Math.Round((e - s).TotalSeconds, MidpointRounding.AwayFromZero);
    }
    await database.UpdateById(MeetingsTable, meetingId, updates);
    return await database.FindById(MeetingsTable, meetingId);
  }

  public async Task<bool> DeleteMeetingForOwnerAsync(string meetingId, string ownerId)
  {
    if (await GetMeetingForOwnerAsync(meetingId, ownerId) is null) return false;
    await database.DeleteById(MeetingsTable, meetingId);
    return true;
  }

  public async Task<JsonArray?> ListActionItemsAsync(string meetingId, string ownerId)
  {
    if (await GetMeetingForOwnerAsync(meetingId, ownerId) is null) return null;
    return await database.FindMany(ActionItemsTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "meeting_id", @operator = "=", value = meetingId } },
      orderBy = new[] { new { field = "created_at", direction = "asc" } },
    }));
  }

  public async Task<JsonObject?> CreateActionItemAsync(string meetingId, string ownerId, JsonObject data)
  {
    if (await GetMeetingForOwnerAsync(meetingId, ownerId) is null) return null;
    var created = await database.Create(ActionItemsTable, new JsonObject
    {
      ["meeting_id"] = meetingId,
      ["description"] = data["description"]?.ToString() ?? "",
      ["assignee"] = data["assignee"]?.DeepClone(),
      ["due_date"] = data["due_date"]?.DeepClone(),
      ["is_completed"] = false,
      ["source_excerpt"] = data["source_excerpt"]?.DeepClone(),
    });
    return created.Data;
  }

  public async Task<JsonObject?> UpdateActionItemAsync(string itemId, string meetingId, string ownerId, JsonObject patch)
  {
    if (await GetMeetingForOwnerAsync(meetingId, ownerId) is null) return null;
    var existing = await database.FindById(ActionItemsTable, itemId);
    if (existing is null || existing["meeting_id"]?.ToString() != meetingId) return null;
    await database.UpdateById(ActionItemsTable, itemId, patch);
    return await database.FindById(ActionItemsTable, itemId);
  }

  public async Task<bool> DeleteActionItemAsync(string itemId, string meetingId, string ownerId)
  {
    if (await GetMeetingForOwnerAsync(meetingId, ownerId) is null) return false;
    var existing = await database.FindById(ActionItemsTable, itemId);
    if (existing is null || existing["meeting_id"]?.ToString() != meetingId) return false;
    await database.DeleteById(ActionItemsTable, itemId);
    return true;
  }
}
