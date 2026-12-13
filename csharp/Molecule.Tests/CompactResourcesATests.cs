using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class CompactResourcesATests
{
  sealed class InMemoryResourceDb : IDataStore, ISqlPool
  {
    readonly Dictionary<string, List<JsonObject>> tables = new(StringComparer.Ordinal);
    readonly HashSet<string> uniquePayments = new(StringComparer.Ordinal);
    public readonly List<(string Sql, object?[] Params)> Queries = [];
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
          ">=" => valStr is not null && expectedStr is not null && string.CompareOrdinal(valStr, expectedStr) >= 0,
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
      return Task.FromResult(Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key)?.DeepClone().AsObject());
    }

    public Task<JsonObject?> FindOne(string table, JsonElement where) =>
      Task.FromResult(Rows(table).FirstOrDefault(r => Matches(r, where))?.DeepClone().AsObject());

    public Task<JsonArray> FindMany(string table, JsonElement options = default)
    {
      IEnumerable<JsonObject> list = options.ValueKind == JsonValueKind.Object && options.TryGetProperty("where", out var w)
        ? Rows(table).Where(r => Matches(r, w))
        : Rows(table);
      if (options.ValueKind == JsonValueKind.Object && options.TryGetProperty("orderBy", out var ob) && ob.ValueKind == JsonValueKind.Array && ob.GetArrayLength() > 0)
      {
        var specs = ob.EnumerateArray().Select(o => (Field: o.GetProperty("field").GetString() ?? "", Desc: o.GetProperty("direction").GetString() == "desc")).ToArray();
        var sorted = list.ToList();
        sorted.Sort((a, b) =>
        {
          foreach (var (field, desc) in specs)
          {
            var av = a[field];
            var bv = b[field];
            int cmp;
            if (av is JsonValue ajv && bv is JsonValue bjv && ajv.TryGetValue<double>(out var ad) && bjv.TryGetValue<double>(out var bd))
              cmp = ad.CompareTo(bd);
            else
              cmp = string.CompareOrdinal(av?.ToString() ?? "", bv?.ToString() ?? "");
            if (cmp != 0) return desc ? -cmp : cmp;
          }
          return 0;
        });
        list = sorted;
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
      if (table == "payments")
      {
        var key = $"{data["platformKey"]}:{data["transactionId"]}";
        if (!uniquePayments.Add(key))
        {
          var ex = new InvalidOperationException("duplicate key value violates unique constraint");
          ex.Data["code"] = "23505";
          throw ex;
        }
      }
      var now = DateTimeOffset.FromUnixTimeMilliseconds(1700000000000L + ++seq * 1000L).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
      var row = new JsonObject
      {
        ["id"] = data["id"]?.ToString() ?? $"{table}-{seq}",
        ["createdAt"] = now,
        ["updatedAt"] = now,
        ["created_at"] = now,
        ["updated_at"] = now,
      };
      foreach (var (k, v) in data) row[k] = v?.DeepClone();
      Rows(table).Add(row);
      return Task.FromResult(new MutationResult(row.DeepClone().AsObject(), 1));
    }

    public Task<MutationResult> UpdateById(string table, object id, JsonObject data)
    {
      var key = id.ToString();
      var row = Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key);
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
      var idx = list.FindIndex(r => r["id"]?.ToString() == key);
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

    public Task<SqlResult> Query(string text, params object?[] values)
    {
      Queries.Add((string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)), values));
      if (text.Contains("FROM \"payments\"", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult([new JsonObject { ["userId"] = "u1" }], 1));
      if (text.Contains("FROM readings", StringComparison.Ordinal))
      {
        return Task.FromResult(new SqlResult([new JsonObject
        {
          ["bucket_at"] = "2026-01-01T10:00:00.000Z",
          ["metric"] = "temp",
          ["sensor_id"] = "s1",
          ["min"] = "20.5",
          ["max"] = "25.5",
          ["avg"] = "23",
          ["sum"] = "46",
          ["count"] = "2",
        }], 1));
      }
      return Task.FromResult(new SqlResult([], 0));
    }

    public Task<ISqlConnection> Connect() => throw new NotSupportedException();
    public Task End() => Task.CompletedTask;
  }

  static (DatabaseApi Db, InMemoryResourceDb Mem) NewDb()
  {
    var mem = new InMemoryResourceDb();
    var db = new DatabaseApi(new Bonds([]));
    db.SetStore(mem);
    db.SetPool(mem);
    return (db, mem);
  }

  [Fact]
  public async Task PaymentResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-a.mjs", "payment")).RootElement;
    var (db, _) = NewDb();
    var registry = new PaymentPlanRegistry();
    registry.RegisterPlans(new Dictionary<string, ResourcePaymentPlan>
    {
      ["proMonthly"] = new("proMonthly", "stripe", "prod_pro", "monthly", "month", "$19", "Pro", "Pro tier", true, PlatformPriceIds: ["price_pro_m"]),
    });

    var records = new PaymentRecordResourceService(db);
    await records.StoreAsync(new PaymentRecordInput("u1", "stripe", "tx-1", "prod_pro", new JsonObject { ["customerId"] = "cus_1" }, "rcpt-1"));
    var conflict = await Assert.ThrowsAsync<PaymentRecordConflictException>(() =>
      records.StoreAsync(new PaymentRecordInput("u2", "stripe", "tx-1", "prod_pro")));

    var byTx = await records.FindByTransactionAsync("stripe", "tx-1");
    var byCustomer = await records.FindByCustomerDataAsync("stripe", "customerId", "cus_1");
    var byUser = await records.FindByUserIdAsync("u1", "stripe");
    await records.DeleteByUserIdAsync("u1");
    var byUserAfter = await records.FindByUserIdAsync("u1", "stripe");

    Assert.Equal(expected.GetProperty("foundByKeyPlan").GetString(), registry.FindPlan("proMonthly")?.PlanKey);
    Assert.Equal(expected.GetProperty("foundByProductPlan").GetString(), registry.FindPlanByProductId("prod_pro")?.PlanKey);
    Assert.Equal(expected.GetProperty("foundByPricePlan").GetString(), registry.FindPlanByProductId("price_pro_m")?.PlanKey);
    Assert.Equal(expected.GetProperty("defaultPlanKey").GetString(), registry.GetDefaultPlan()?.PlanKey);
    Assert.Equal(expected.GetProperty("defaultPremium").GetBoolean(), registry.GetDefaultPlan()?.Premium);
    Assert.Equal(expected.GetProperty("conflictMsg").GetString(), conflict.Message);
    Assert.Equal(expected.GetProperty("byTxUserId").GetString(), byTx?["userId"]?.ToString());
    Assert.Equal(expected.GetProperty("byCustomerUserId").GetString(), byCustomer?["userId"]?.ToString());
    Assert.Equal(expected.GetProperty("byUserTxId").GetString(), byUser?["transactionId"]?.ToString());
    Assert.Null(byUserAfter);
    Assert.Equal(expected.GetProperty("zeroPeriod").GetInt64(), PaymentPlanRegistry.GetPeriodTimeMs(""));
    Assert.Equal(expected.GetProperty("monthPositive").GetBoolean(), PaymentPlanRegistry.GetPeriodTimeMs("month") > 0);
    Assert.Equal(expected.GetProperty("yearGreaterThanMonth").GetBoolean(), PaymentPlanRegistry.GetPeriodTimeMs("year") > PaymentPlanRegistry.GetPeriodTimeMs("month"));
  }

  [Fact]
  public async Task FeatureFlagResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-a.mjs", "feature-flag")).RootElement;
    var (db, _) = NewDb();
    var svc = new FeatureFlagResourceService(db);

    var f1 = await svc.CreateFlagForUserAsync("u1", new JsonObject { ["key"] = "dark_mode", ["name"] = "Dark Mode", ["environment"] = "staging" });
    var f2 = await svc.CreateFlagForUserAsync("u1", new JsonObject { ["key"] = "beta", ["name"] = "Beta", ["project_id"] = "p1" });
    var f1Id = f1["id"]!.ToString();
    var f2Id = f2["id"]!.ToString();

    var listed = await svc.ListFlagsForUserAsync("u1", environment: "staging");
    var otherRead = await svc.GetFlagForUserAsync(f1Id, "u2");
    var updated = await svc.UpdateFlagForUserAsync(f1Id, "u1", new JsonObject { ["is_enabled"] = true, ["state"] = "on", ["rollout_percentage"] = 50 });
    var rule = await svc.AddRuleToFlagAsync(f1Id, "u1", new JsonObject { ["attribute"] = "plan", ["operator"] = "eq", ["value"] = "pro", ["serve_value"] = true, ["priority"] = 10 });
    var rules = await svc.ListRulesForFlagAsync(f1Id, "u1");
    var delRuleOther = await svc.DeleteRuleAsync(rule!["id"]!.ToString(), f1Id, "u2");
    var delRuleOk = await svc.DeleteRuleAsync(rule["id"]!.ToString(), f1Id, "u1");
    var delFlagOk = await svc.DeleteFlagForUserAsync(f2Id, "u1");

    Assert.Equal(expected.GetProperty("f1State").GetString(), f1["state"]?.ToString());
    Assert.Equal(expected.GetProperty("f1Type").GetString(), f1["flag_type"]?.ToString());
    Assert.Equal(expected.GetProperty("listedTotal").GetInt64(), listed["total"]?.GetValue<long>());
    Assert.Null(otherRead);
    Assert.Equal(expected.GetProperty("updatedState").GetString(), updated?["state"]?.ToString());
    Assert.Equal(expected.GetProperty("updatedRollout").GetInt32(), updated?["rollout_percentage"]?.GetValue<int>());
    Assert.Equal(expected.GetProperty("rulesCount").GetInt32(), rules?.Count);
    Assert.Equal(expected.GetProperty("rulePriority").GetInt32(), rules?[0]?["priority"]?.GetValue<int>());
    Assert.Equal(expected.GetProperty("delRuleOther").GetBoolean(), delRuleOther);
    Assert.Equal(expected.GetProperty("delRuleOk").GetBoolean(), delRuleOk);
    Assert.Equal(expected.GetProperty("delFlagOk").GetBoolean(), delFlagOk);
  }

  [Fact]
  public async Task ReadingsResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-a.mjs", "readings")).RootElement;
    var (db, mem) = NewDb();
    var svc = new ReadingsResourceService(db);

    var r1 = await svc.IngestReadingAsync("u1", new JsonObject { ["sensor_id"] = "s1", ["metric"] = "temp", ["value"] = 20.5, ["unit"] = "C", ["recorded_at"] = "2026-01-01T10:00:00.000Z" });
    var bulkCount = await svc.IngestBulkAsync("u1", [
      new JsonObject { ["sensor_id"] = "s1", ["metric"] = "temp", ["value"] = 25.5, ["unit"] = "C", ["recorded_at"] = "2026-01-01T10:05:00.000Z" },
      new JsonObject { ["sensor_id"] = "s2", ["metric"] = "humidity", ["value"] = 60, ["unit"] = "%", ["recorded_at"] = "2026-01-01T10:10:00.000Z" },
    ]);
    var rawFiltered = await svc.ListRawReadingsAsync("u1", sensorId: "s1", metric: "temp");
    var agg = await svc.ListAggregatedReadingsAsync("u1", "hour", sensorId: "s1", metric: "temp");
    var total = await svc.CountReadingsAsync("u1");

    Assert.Equal(expected.GetProperty("r1Value").GetDouble(), r1["value"]!.GetValue<double>());
    Assert.Equal(expected.GetProperty("bulkCount").GetInt32(), bulkCount);
    Assert.True(JsonNode.DeepEquals(JsonNode.Parse(expected.GetProperty("rawFiltered").GetRawText()), rawFiltered));
    Assert.True(JsonNode.DeepEquals(JsonNode.Parse(expected.GetProperty("agg").GetRawText()), agg));
    Assert.Equal(expected.GetProperty("total").GetInt64(), total);
    Assert.Equal(expected.GetProperty("aggSqlHasTrunc").GetBoolean(), mem.Queries[0].Sql.Contains("date_trunc('hour', recorded_at)", StringComparison.Ordinal));
  }

  [Fact]
  public async Task EventTypeResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-a.mjs", "event-type")).RootElement;
    var (db, _) = NewDb();
    var svc = new EventTypeResourceService(db);

    var et1 = await svc.CreateEventTypeForOwnerAsync("host1", new JsonObject { ["name"] = "30 Min Chat", ["slug"] = "chat-30", ["duration_minutes"] = 30, ["buffer_after_minutes"] = 15 });
    var et2 = await svc.CreateEventTypeForOwnerAsync("host1", new JsonObject { ["name"] = "Archived", ["slug"] = "old", ["is_active"] = false });
    var activeList = await svc.ListEventTypesForOwnerAsync("host1");
    var allList = await svc.ListEventTypesForOwnerAsync("host1", includeInactive: true);
    var bySlug = await svc.GetEventTypeBySlugAsync("chat-30");
    var inactiveBySlug = await svc.GetEventTypeBySlugAsync("old");
    var rulesArr = await svc.SetAvailabilityRulesForUserAsync("host1", [new AvailabilityRuleInput(1, 540, 675, "UTC")]);
    var slots = EventTypeResourceService.GenerateSlots("2026-01-05", 30, [new AvailabilityRuleInput(1, 540, 675, "UTC")], bufferAfterMinutes: 15);
    var deleted = await svc.DeleteEventTypeForOwnerAsync(et2["id"]!.ToString(), "host1");

    Assert.Equal(expected.GetProperty("et1Duration").GetInt32(), et1["duration_minutes"]!.GetValue<int>());
    Assert.Equal(expected.GetProperty("activeCount").GetInt32(), activeList.Count);
    Assert.Equal(expected.GetProperty("allCount").GetInt32(), allList.Count);
    Assert.Equal(expected.GetProperty("bySlugName").GetString(), bySlug?["name"]?.ToString());
    Assert.Null(inactiveBySlug);
    Assert.Equal(expected.GetProperty("rulesCount").GetInt32(), rulesArr.Count);
    Assert.True(JsonNode.DeepEquals(
      JsonNode.Parse(expected.GetProperty("slots").GetRawText()),
      JsonSerializer.SerializeToNode(slots, JsonSerializerOptions.Web)));
    Assert.Equal(expected.GetProperty("deleted").GetBoolean(), deleted);
  }

  [Fact]
  public async Task MeetingResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-a.mjs", "meeting")).RootElement;
    var (db, _) = NewDb();
    var svc = new MeetingResourceService(db);

    var m1 = await svc.CreateMeetingForOwnerAsync("u1", new JsonObject { ["title"] = "Kickoff", ["scheduled_at"] = "2026-02-01T14:00:00.000Z" });
    var m2 = await svc.CreateMeetingForOwnerAsync("u1", new JsonObject { ["title"] = "Ad-hoc" });
    var m1Id = m1["id"]!.ToString();
    var updated = await svc.UpdateMeetingForOwnerAsync(m1Id, "u1", new JsonObject
    {
      ["started_at"] = "2026-02-01T14:00:00.000Z",
      ["ended_at"] = "2026-02-01T14:45:00.000Z",
      ["status"] = "completed",
    });
    var listed = await svc.ListMeetingsForOwnerAsync("u1", status: "completed");
    var item = await svc.CreateActionItemAsync(m1Id, "u1", new JsonObject { ["description"] = "Send recap", ["assignee"] = "Alice", ["due_date"] = "2026-02-03" });
    var itemUpdated = await svc.UpdateActionItemAsync(item!["id"]!.ToString(), m1Id, "u1", new JsonObject { ["is_completed"] = true });
    var itemsOther = await svc.ListActionItemsAsync(m1Id, "u2");
    var itemsOwner = await svc.ListActionItemsAsync(m1Id, "u1");
    var delItem = await svc.DeleteActionItemAsync(item["id"]!.ToString(), m1Id, "u1");
    var delMeeting = await svc.DeleteMeetingForOwnerAsync(m2["id"]!.ToString(), "u1");

    Assert.Equal(expected.GetProperty("m1InitialStatus").GetString(), m1["status"]?.ToString());
    Assert.Equal(expected.GetProperty("m2InitialStatus").GetString(), m2["status"]?.ToString());
    Assert.Equal(expected.GetProperty("computedDurationSeconds").GetInt64(), updated?["duration_seconds"]?.GetValue<long>());
    Assert.Equal(expected.GetProperty("completedTotal").GetInt64(), listed["total"]?.GetValue<long>());
    Assert.Equal(expected.GetProperty("itemCompleted").GetBoolean(), itemUpdated?["is_completed"]?.GetValue<bool>());
    Assert.Null(itemsOther);
    Assert.Equal(expected.GetProperty("itemsOwnerCount").GetInt32(), itemsOwner?.Count);
    Assert.Equal(expected.GetProperty("delItem").GetBoolean(), delItem);
    Assert.Equal(expected.GetProperty("delMeeting").GetBoolean(), delMeeting);
  }
}
