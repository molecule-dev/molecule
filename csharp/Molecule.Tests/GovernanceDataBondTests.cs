using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core;

namespace Molecule.Tests;

public class GovernanceDataBondTests
{
  private sealed class FixedClock(DateTimeOffset initial) : TimeProvider
  {
    private DateTimeOffset now = initial;
    public override DateTimeOffset GetUtcNow() => now;
    public void Advance(TimeSpan delta) => now += delta;
  }

  private sealed class MockSqlPool(Func<string, object?[], Task<SqlResult>> handler) : ISqlPool
  {
    public Task<SqlResult> Query(string text, params object?[] values) => handler(text, values);
    public Task<ISqlConnection> Connect() => throw new NotSupportedException();
    public Task End() => Task.CompletedTask;
  }

  private sealed class InMemoryDataStore : IDataStore
  {
    private readonly Dictionary<string, List<JsonObject>> tables = new(StringComparer.Ordinal);
    private readonly Func<string, JsonObject, Task>? beforeCreate;
    private int seq;
    private int tsCounter;

    public InMemoryDataStore(Func<string, JsonObject, Task>? beforeCreate = null)
    {
      this.beforeCreate = beforeCreate;
    }

    public List<JsonObject> Table(string name)
    {
      if (!tables.TryGetValue(name, out var list))
      {
        list = [];
        tables[name] = list;
      }
      return list;
    }

    private string NextTs() => $"2026-03-04T10:00:0{++tsCounter}.000Z";

    public Task<JsonObject?> FindById(string table, object id)
    {
      var key = id.ToString();
      var found = Table(table).FirstOrDefault(r => r["id"]?.ToString() == key);
      return Task.FromResult(found?.DeepClone().AsObject());
    }

    public async Task<JsonObject?> FindOne(string table, JsonElement where)
    {
      var rows = await FindMany(table, JsonSerializer.SerializeToElement(new { where }));
      return rows.FirstOrDefault()?.AsObject();
    }

    public Task<JsonArray> FindMany(string table, JsonElement options = default)
    {
      IEnumerable<JsonObject> query = Table(table);
      if (options.ValueKind == JsonValueKind.Object)
      {
        if (options.TryGetProperty("where", out var whereEl) && whereEl.ValueKind == JsonValueKind.Array)
        {
          foreach (var cond in whereEl.EnumerateArray())
          {
            var field = cond.GetProperty("field").GetString()!;
            var op = cond.GetProperty("operator").GetString()!;
            var hasVal = cond.TryGetProperty("value", out var valEl);
            query = query.Where(row =>
            {
              row.TryGetPropertyValue(field, out var cell);
              var cellStr = cell?.GetValueKind() == JsonValueKind.String ? cell.GetValue<string>() : cell?.ToString();
              if (op == "=") return hasVal && cellStr == (valEl.ValueKind == JsonValueKind.String ? valEl.GetString() : valEl.ToString());
              if (op == "!=") return !hasVal || cellStr != (valEl.ValueKind == JsonValueKind.String ? valEl.GetString() : valEl.ToString());
              if (op == "in" && hasVal && valEl.ValueKind == JsonValueKind.Array)
                return valEl.EnumerateArray().Any(v => cellStr == (v.ValueKind == JsonValueKind.String ? v.GetString() : v.ToString()));
              return true;
            });
          }
        }

        if (options.TryGetProperty("orderBy", out var ordEl) && ordEl.ValueKind == JsonValueKind.Array && ordEl.GetArrayLength() > 0)
        {
          var first = ordEl[0];
          var field = first.GetProperty("field").GetString()!;
          var desc = first.TryGetProperty("direction", out var d) && d.GetString() == "desc";
          query = desc
            ? query.OrderByDescending(r => r[field]?.ToString() ?? "", StringComparer.Ordinal)
            : query.OrderBy(r => r[field]?.ToString() ?? "", StringComparer.Ordinal);
        }

        if (options.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number)
          query = query.Take(limEl.GetInt32());
      }

      var arr = new JsonArray(query.Select(r => (JsonNode)r.DeepClone().AsObject()).ToArray());
      return Task.FromResult(arr);
    }

    public Task<long> Count(string table, JsonElement where = default) =>
      Task.FromResult((long)Table(table).Count);

    public async Task<MutationResult> Create(string table, JsonObject data)
    {
      if (beforeCreate != null) await beforeCreate(table, data);
      var ts = NextTs();
      var row = new JsonObject
      {
        ["id"] = $"{table}-{++seq}",
        ["createdAt"] = ts,
        ["updatedAt"] = ts,
      };
      foreach (var (k, v) in data) row[k] = v?.DeepClone();
      Table(table).Add(row);
      return new MutationResult(row.DeepClone().AsObject(), 1);
    }

    public Task<MutationResult> UpdateById(string table, object id, JsonObject data)
    {
      var key = id.ToString();
      var row = Table(table).FirstOrDefault(r => r["id"]?.ToString() == key);
      if (row is null) return Task.FromResult(new MutationResult(null, 0));
      foreach (var (k, v) in data) row[k] = v?.DeepClone();
      return Task.FromResult(new MutationResult(row.DeepClone().AsObject(), 1));
    }

    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data) =>
      Task.FromResult(new MutationResult(null, 0));

    public Task<MutationResult> DeleteById(string table, object id) =>
      Task.FromResult(new MutationResult(null, 0));

    public Task<MutationResult> DeleteMany(string table, JsonElement where) =>
      Task.FromResult(new MutationResult(null, 0));
  }

  private static JsonElement ToElement(object value) => JsonSerializer.SerializeToElement(value);
  private static JsonNode ToNode(object? value) => JsonSerializer.SerializeToNode(value)!;

  [Fact]
  public async Task GdprComplianceMatchesPublished()
  {
    var expected = await Published.RunJson("governance-data-bonds.mjs", JsonSerializer.Serialize(new { mode = "compliance-gdpr" }));
    var clock = new FixedClock(DateTimeOffset.Parse("2026-03-04T10:00:00.000Z"));

    var erased = new List<string>();
    var providerA = new GdprComplianceProvider(
      new GdprConfig(
        Categories: ["profile", "activity", "billing"],
        LegalObligationCategories: ["billing"],
        DefaultLegalBasis: "legitimate_interest",
        DataCollectors:
        [
          new GdprDataCollector("profile", uid => Task.FromResult<JsonNode?>(new JsonObject { ["id"] = uid, ["name"] = "Alice" })),
          new GdprDataCollector("billing", uid => Task.FromResult<JsonNode?>(new JsonObject { ["invoices"] = new JsonArray(uid + "-inv1") })),
        ]),
      clock);

    var initialConsent = await providerA.GetConsent("u1");
    clock.Advance(TimeSpan.FromSeconds(1));
    await providerA.SetConsent("u1", ToElement(new { purpose = "marketing", granted = true, legalBasis = "consent" }));
    clock.Advance(TimeSpan.FromSeconds(1));
    await providerA.SetConsent("u1", ToElement(new { purpose = "invoicing", granted = true, legalBasis = "legal_obligation" }));
    clock.Advance(TimeSpan.FromSeconds(1));
    await providerA.SetConsent("u1", ToElement(new { purpose = "marketing", granted = false, legalBasis = "consent" }));
    var consentAfterSet = await providerA.GetConsent("u1");

    clock.Advance(TimeSpan.FromSeconds(1));
    var exported = await providerA.ExportUserData("u1", ToElement("json"));

    clock.Advance(TimeSpan.FromSeconds(1));
    var delFailed = await providerA.DeleteUserData("u1");
    var consentAfterFailedDel = await providerA.GetConsent("u1");

    var providerB = new GdprComplianceProvider(
      new GdprConfig(
        Categories: ["profile", "activity", "billing"],
        LegalObligationCategories: ["billing"],
        DataCollectors:
        [
          new GdprDataCollector(
            "profile",
            uid => Task.FromResult<JsonNode?>(new JsonObject { ["id"] = uid }),
            uid => { erased.Add("profile:" + uid); return Task.CompletedTask; }),
          new GdprDataCollector(
            "billing",
            uid => Task.FromResult<JsonNode?>(new JsonObject { ["id"] = uid }),
            uid => { erased.Add("billing:" + uid); return Task.CompletedTask; }),
        ]),
      clock);

    clock.Advance(TimeSpan.FromSeconds(1));
    var delPartial = await providerB.DeleteUserData("u2");
    var delCompleted = await providerB.DeleteUserData("u2", ToElement(new { categories = new[] { "profile", "billing" } }));
    var delNoLegalRetain = await providerB.DeleteUserData("u2", ToElement(new { categories = new[] { "profile", "billing" }, retainLegalObligations = false }));
    var delOnlyLegal = await providerB.DeleteUserData("u2", ToElement(new { categories = new[] { "billing" } }));
    var delEmpty = await providerB.DeleteUserData("u2", ToElement(new { categories = Array.Empty<string>() }));

    var providerC = new GdprComplianceProvider(
      new GdprConfig(
        Categories: ["profile"],
        DataCollectors:
        [
          new GdprDataCollector("profile", _ => Task.FromResult<JsonNode?>(new JsonObject()), _ => throw new InvalidOperationException("erase-boom")),
        ]),
      clock);
    var deleteErr = await Assert.ThrowsAsync<InvalidOperationException>(() => providerC.DeleteUserData("u3"));

    static JsonArray StripLogIds(JsonElement[] entries)
    {
      var arr = new JsonArray();
      foreach (var e in entries)
      {
        var obj = JsonNode.Parse(e.GetRawText())!.AsObject();
        obj.Remove("id");
        arr.Add(obj);
      }
      return arr;
    }

    var actual = ToNode(new
    {
      initialConsent,
      consentAfterSet,
      exported,
      delFailed,
      delFailedHasCompletedAt = delFailed.TryGetProperty("completedAt", out _),
      consentAfterFailedDel,
      delPartial,
      delCompleted,
      delNoLegalRetain,
      delOnlyLegal,
      delEmpty,
      erased,
      deleteThrowError = deleteErr.Message,
      logA = StripLogIds(await providerA.GetDataProcessingLog("u1")),
      logB = StripLogIds(await providerB.GetDataProcessingLog("u2")),
    });

    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }

  [Fact]
  public async Task DatabaseReportingMatchesPublished()
  {
    var expected = await Published.RunJson("governance-data-bonds.mjs", JsonSerializer.Serialize(new { mode = "reporting-database" }));

    var aggQuery = ToElement(new
    {
      table = "orders",
      dimensions = new[] { "region", "tier" },
      measures = new object[]
      {
        new { field = "*", function = "count", alias = "order_count" },
        new { field = "amount", function = "sum", alias = "revenue" },
        new { field = "amount", function = "avg" },
        new { field = "user_id", function = "countDistinct", alias = "unique_users" },
        new { field = "amount", function = "min", alias = "min_amt" },
        new { field = "amount", function = "max", alias = "max_amt" },
      },
      filters = new object[]
      {
        new { field = "status", @operator = "eq", value = "paid" },
        new { field = "kind", @operator = "neq", value = "refund" },
        new { field = "amount", @operator = "gt", value = 10 },
        new { field = "amount", @operator = "gte", value = 15 },
        new { field = "amount", @operator = "lt", value = 1000 },
        new { field = "amount", @operator = "lte", value = 900 },
        new { field = "country", @operator = "in", value = new[] { "US", "CA" } },
        new { field = "country", @operator = "notIn", value = new[] { "XX" } },
        new { field = "created_at", @operator = "between", value = new[] { "2026-01-01", "2026-12-31" } },
        new { field = "email", @operator = "like", value = "%@example.com" },
      },
      having = new object[] { new { field = "revenue", @operator = "gt", value = 500 } },
      orderBy = new object[]
      {
        new { field = "revenue", direction = "desc" },
        new { field = "region", direction = "asc" },
      },
      limit = 25,
    });

    var tsQuery = ToElement(new
    {
      table = "events",
      dateField = "occurred_at",
      interval = "day",
      measures = new[]
      {
        new { field = "*", function = "count", alias = "events" },
        new { field = "value", function = "sum", alias = "total_val" },
      },
      filters = new[] { new { field = "type", @operator = "eq", value = "click" } },
      startDate = "2026-03-01T00:00:00.000Z",
      endDate = "2026-03-10T00:00:00.000Z",
    });

    var cronFieldCases = new (string Field, int Lo, int Hi)[]
    {
      ("*", 0, 5),
      ("1-3", 0, 5),
      ("0,4", 0, 5),
      ("*/2", 0, 6),
      ("2/3", 0, 10),
    }.Select(c => DatabaseReportingProvider.ParseCronField(c.Field, c.Lo, c.Hi).Order().ToArray()).ToArray();

    var d1 = DateTimeOffset.Parse("2026-03-08T09:30:00.000Z");
    var cronErrors = new[]
    {
      Assert.Throws<ArgumentException>(() => DatabaseReportingProvider.ParseCronField("*/0", 0, 59)).Message,
      Assert.Throws<ArgumentException>(() => DatabaseReportingProvider.ParseCronField("abc", 0, 59)).Message,
      Assert.Throws<ArgumentException>(() => DatabaseReportingProvider.CronMatches("* * * *", d1)).Message,
    };

    var cronMatchResults = new[]
    {
      DatabaseReportingProvider.CronMatches("30 9 * * 0", d1),
      DatabaseReportingProvider.CronMatches("30 9 * * 7", d1),
      DatabaseReportingProvider.CronMatches("30 9 15 * 0", d1),
      DatabaseReportingProvider.CronMatches("30 9 8 * 1", d1),
      DatabaseReportingProvider.CronMatches("30 9 15 * 1", d1),
      DatabaseReportingProvider.CronMatches("0 9 * * *", d1),
    };

    var dueChecks = new[]
    {
      DatabaseReportingProvider.IsScheduleDue(new StoredReportSchedule("1", "a", aggQuery, "csv", "30 9 * * *", [], null, null), d1),
      DatabaseReportingProvider.IsScheduleDue(new StoredReportSchedule("1", "a", aggQuery, "csv", "30 9 * * *", [], null, "2026-03-08T09:30:45.000Z"), d1),
      DatabaseReportingProvider.IsScheduleDue(new StoredReportSchedule("1", "a", aggQuery, "csv", "30 9 * * *", [], null, "2026-03-08T09:29:59.000Z"), d1),
    };

    var capturedSql = new List<(string Sql, object?[] Params)>();
    var storedSchedules = new List<JsonObject>();
    var pool = new MockSqlPool((sql, args) =>
    {
      capturedSql.Add((sql, args));
      if (sql.StartsWith("CREATE TABLE", StringComparison.Ordinal) || sql.StartsWith("ALTER TABLE", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult([], 0));
      if (sql.StartsWith("INSERT INTO", StringComparison.Ordinal))
      {
        storedSchedules.Add(new JsonObject
        {
          ["id"] = args[0]?.ToString(),
          ["name"] = args[1]?.ToString(),
          ["query"] = args[2]?.ToString(),
          ["format"] = args[3]?.ToString(),
          ["schedule"] = args[4]?.ToString(),
          ["recipients"] = args[5]?.ToString(),
          ["created_at"] = "2026-03-01T00:00:00.000Z",
          ["last_run_at"] = null,
        });
        return Task.FromResult(new SqlResult([], 1));
      }
      if (sql.StartsWith("DELETE FROM", StringComparison.Ordinal))
      {
        var idx = storedSchedules.FindIndex(s => s["id"]?.ToString() == args[0]?.ToString());
        if (idx >= 0) storedSchedules.RemoveAt(idx);
        return Task.FromResult(new SqlResult([], idx >= 0 ? 1 : 0));
      }
      if (sql.StartsWith("UPDATE", StringComparison.Ordinal))
      {
        var row = storedSchedules.FirstOrDefault(s => s["id"]?.ToString() == args[1]?.ToString());
        if (row != null) row["last_run_at"] = args[0]?.ToString();
        return Task.FromResult(new SqlResult([], row != null ? 1 : 0));
      }
      if (sql.Contains("FROM \"_reporting_schedules\"", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult(new JsonArray(storedSchedules.Select(s => (JsonNode)s.DeepClone()).ToArray()), storedSchedules.Count));
      if (sql.Contains("AS \"total\"", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult(new JsonArray(new JsonObject { ["total"] = "2" }), 1));
      if (sql.Contains("date_trunc", StringComparison.Ordinal))
      {
        return Task.FromResult(new SqlResult(new JsonArray(
          new JsonObject { ["date"] = "2026-03-01T00:00:00.000Z", ["events"] = "5", ["total_val"] = 120.5 },
          new JsonObject { ["date"] = "2026-03-02T00:00:00.000Z", ["events"] = 3, ["total_val"] = "40" }), 2));
      }
      if (sql.Contains("\"empty_tbl\"", StringComparison.Ordinal))
        return Task.FromResult(new SqlResult([], 0));

      return Task.FromResult(new SqlResult(new JsonArray(
        new JsonObject { ["region"] = "=HYPERLINK(\"x\")", ["delta"] = -42, ["note"] = "a, \"b\"\nc" },
        new JsonObject { ["region"] = "US", ["delta"] = "-3.14", ["note"] = "+cmd" }), 2));
    });

    var provider = new DatabaseReportingProvider(pool);
    var salesQ = ToElement(new { table = "sales", measures = new[] { new { field = "*", function = "count" } } });
    var emptyQ = ToElement(new { table = "empty_tbl", measures = new[] { new { field = "*", function = "count" } } });

    await provider.Aggregate(aggQuery);
    var builtAgg = capturedSql[0];
    var builtCount = capturedSql[1];
    capturedSql.Clear();
    await provider.Aggregate(ToElement(new { table = "user-name; DROP TABLE x", measures = new[] { new { field = "*", function = "count" } } }));
    var sanitizedSql = capturedSql[0].Sql;
    capturedSql.Clear();
    var badFilterError = (await Assert.ThrowsAsync<ArgumentException>(() =>
      provider.Aggregate(ToElement(new
      {
        table = "orders",
        measures = new[] { new { field = "*", function = "count" } },
        filters = new[] { new { field = "a", @operator = "bogus", value = 1 } },
      })))).Message;
    var badIntervalError = (await Assert.ThrowsAsync<ArgumentException>(() =>
      provider.TimeSeries(ToElement(new
      {
        table = "events",
        dateField = "occurred_at",
        interval = "day'; DROP TABLE users;--",
        measures = new[] { new { field = "*", function = "count", alias = "events" } },
      })))).Message;
    capturedSql.Clear();

    var aggRes = await provider.Aggregate(salesQ);
    var builtSimpleCount = capturedSql[1];
    capturedSql.Clear();
    var tsRes = await provider.TimeSeries(tsQuery);
    var builtTs = capturedSql[0];
    var expCsv = Encoding.UTF8.GetString(await provider.Export(salesQ, ToElement("csv")));
    var expJson = Encoding.UTF8.GetString(await provider.Export(salesQ, ToElement("json")));
    var expXlsx = Encoding.UTF8.GetString(await provider.Export(salesQ, ToElement("xlsx")));
    var expEmptyXlsx = Encoding.UTF8.GetString(await provider.Export(emptyQ, ToElement("xlsx")));
    var expTsCsv = Encoding.UTF8.GetString(await provider.Export(tsQuery, ToElement("csv")));

    var id1 = await provider.Schedule(ToElement(new { name = "Due Report", query = salesQ, format = "csv", schedule = "30 9 * * *", recipients = new[] { "ops@example.com" } }));
    var id2 = await provider.Schedule(ToElement(new { name = "Later Report", query = salesQ, format = "json", schedule = "0 22 * * *" }));
    var id3 = await provider.Schedule(ToElement(new { name = "Failing Report", query = salesQ, format = "csv", schedule = "30 9 * * *", recipients = new[] { "fail@example.com" } }));

    var deliveries = new List<object>();
    var run1 = await provider.RunDueReports(delivery =>
    {
      if (delivery.Schedule.Name == "Failing Report") throw new InvalidOperationException("smtp-down");
      deliveries.Add(new { name = delivery.Schedule.Name, format = delivery.Format, recipients = delivery.Recipients, body = Encoding.UTF8.GetString(delivery.Data) });
      return Task.CompletedTask;
    }, new RunDueReportsOptions(Now: d1));

    var run2 = await provider.RunDueReports(delivery =>
    {
      deliveries.Add(new { name = delivery.Schedule.Name, format = delivery.Format, recipients = delivery.Recipients, body = Encoding.UTF8.GetString(delivery.Data) });
      return Task.CompletedTask;
    }, new RunDueReportsOptions(Now: d1));

    await provider.CancelSchedule(id2);
    var remainingNames = (await provider.ListSchedules()).Select(s => new { name = s.Name, hasLastRun = s.LastRunAt != null }).ToArray();

    string NormId(string id) => id == id1 ? "id1" : id == id2 ? "id2" : id == id3 ? "id3" : id;
    object NormRun(RunDueReportsResult r) => new
    {
      delivered = r.Delivered.Select(NormId).ToArray(),
      skipped = r.Skipped.Select(NormId).ToArray(),
      failed = r.Failed.Select(f => new { id = NormId(f.Id), error = f.Error }).ToArray(),
    };

    var actual = ToNode(new
    {
      sanitizedSql,
      badIntervalError,
      builtAgg = new { sql = builtAgg.Sql, @params = builtAgg.Params },
      builtCount = new { sql = builtCount.Sql, @params = builtCount.Params },
      builtSimpleCount = new { sql = builtSimpleCount.Sql, @params = builtSimpleCount.Params },
      badFilterError,
      builtTs = new { sql = builtTs.Sql, @params = builtTs.Params },
      cronFieldCases,
      cronErrors,
      cronMatchResults,
      dueChecks,
      aggRes,
      tsRes,
      expCsv,
      expJson,
      expXlsx,
      expEmptyXlsx,
      expTsCsv,
      run1 = NormRun(run1),
      run2 = NormRun(run2),
      deliveries,
      remainingNames,
    });

    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }

  [Fact]
  public async Task DatabaseWorkflowMatchesPublished()
  {
    var expected = await Published.RunJson("governance-data-bonds.mjs", JsonSerializer.Serialize(new { mode = "workflow-database" }));
    var store = new InMemoryDataStore();
    var provider = new DatabaseWorkflowProvider(store);

    var wf = await provider.CreateWorkflow(ToElement(new
    {
      name = "Order Flow",
      initialState = "draft",
      states = new
      {
        draft = new
        {
          onExit = "exitDraft",
          transitions = new
          {
            submit = new { target = "review", guard = "hasAmount", action = "stampSubmit" },
            brokenAction = new { target = "review", action = "missingAct" },
            brokenGuard = new { target = "review", guard = "missingGuard" },
            brokenHook = new { target = "badTarget" },
          },
        },
        review = new
        {
          onEnter = "enterReview",
          transitions = new
          {
            approve = new { target = "approved" },
          },
        },
        badTarget = new
        {
          onEnter = "missingEnter",
          transitions = new { },
        },
        approved = new
        {
          transitions = new { },
        },
      },
    }));

    var wfId = wf.GetProperty("id").GetString()!;
    var fetchedWf = await provider.GetWorkflow(wfId);
    var missingWf = await provider.GetWorkflow("nope");
    var listedCount = (await provider.ListWorkflows()).Length;

    var inst = await provider.StartInstance(wfId, ToElement(new { owner = "alice" }));
    var instId = inst.GetProperty("id").GetString()!;
    var stateBefore = await provider.GetState(instId);
    var actionsBefore = await provider.GetAvailableActions(instId);

    var errors = new JsonObject();
    async Task Capture(string key, Func<Task> fn)
    {
      try
      {
        await fn();
        errors[key] = null;
      }
      catch (Exception ex)
      {
        var isGuard = ex is WorkflowGuardRejectedException;
        errors[key] = new JsonObject
        {
          ["name"] = isGuard ? "WorkflowGuardRejectedError" : "Error",
          ["message"] = ex.Message,
          ["isGuardErr"] = isGuard,
        };
      }
    }

    await Capture("missingWorkflowStart", () => provider.StartInstance("wf-404"));
    await Capture("missingInstanceTransition", () => provider.Transition("inst-404", "submit"));
    await Capture("invalidAction", () => provider.Transition(instId, "fly"));
    await Capture("unregisteredGuard", () => provider.Transition(instId, "brokenGuard"));

    var trace = new List<string>();
    provider.RegisterGuard("hasAmount", ctx =>
    {
      trace.Add($"guard:{ctx.FromState}->{ctx.ToState}");
      var amt = ctx.Data["amount"]?.GetValue<double>() ?? 0;
      return Task.FromResult(amt > 0);
    });
    provider.RegisterHook("exitDraft", ctx => { trace.Add("onExit"); ctx.Data["exited"] = true; return Task.CompletedTask; });
    provider.RegisterAction("stampSubmit", ctx => { trace.Add("action"); ctx.Data["stamped"] = true; return Task.CompletedTask; });
    provider.RegisterHook("enterReview", ctx => { trace.Add("onEnter"); ctx.Data["entered"] = true; return Task.CompletedTask; });

    var registryFlags = new[]
    {
      provider.HasGuard("hasAmount"),
      provider.HasAction("stampSubmit"),
      provider.HasHook("enterReview"),
      provider.HasGuard("other"),
    };

    await Capture("unregisteredAction", () => provider.Transition(instId, "brokenAction"));
    await Capture("unregisteredHook", () => provider.Transition(instId, "brokenHook"));
    var traceAfterMissing = trace.ToArray();

    await Capture("guardRejected", () => provider.Transition(instId, "submit", ToElement(new { amount = 0 })));
    var stateAfterReject = await provider.GetState(instId);

    var afterSubmit = await provider.Transition(instId, "submit", ToElement(new { amount = 150 }));
    var actionsAfterSubmit = await provider.GetAvailableActions(instId);
    var afterApprove = await provider.Transition(instId, "approve");
    var history = (await provider.GetHistory(instId)).Select(e =>
    {
      JsonNode? dataNode = e.TryGetProperty("data", out var d) ? JsonNode.Parse(d.GetRawText()) : null;
      return new JsonObject
      {
        ["action"] = e.GetProperty("action").GetString(),
        ["fromState"] = e.GetProperty("fromState").GetString(),
        ["toState"] = e.GetProperty("toState").GetString(),
        ["data"] = dataNode,
      };
    }).ToArray();

    // Postgres JSONB (pre-parsed object column) round-trip
    var rawWf = store.Table("workflows")[0];
    rawWf["states"] = JsonNode.Parse(rawWf["states"]!.GetValue<string>());
    var fetchedJsonb = await provider.GetWorkflow(wfId);
    var jsonbKeys = fetchedJsonb!.Value.GetProperty("states").EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal).ToArray();

    provider.ClearWorkflowHandlers();

    var actual = ToNode(new
    {
      providerName = provider.Name,
      wfName = fetchedWf!.Value.GetProperty("name").GetString(),
      wfInitial = fetchedWf.Value.GetProperty("initialState").GetString(),
      missingWf = (object?)missingWf,
      listedCount,
      stateBefore,
      actionsBefore,
      registryFlags,
      errors,
      traceAfterMissing,
      stateAfterReject,
      trace,
      afterSubmitState = afterSubmit.GetProperty("state").GetString(),
      afterSubmitData = afterSubmit.GetProperty("data"),
      actionsAfterSubmit,
      afterApproveState = afterApprove.GetProperty("state").GetString(),
      history,
      jsonbRoundTrip = jsonbKeys,
    });

    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }

  [Fact]
  public async Task CasbinPermissionsMatchesPublished()
  {
    var expected = await Published.RunJson("governance-data-bonds.mjs", JsonSerializer.Serialize(new { mode = "permissions-casbin" }));
    var p = new CasbinPermissionsProvider();

    var editor = await p.CreateRole(ToElement(new
    {
      name = "editor",
      description = "Edits articles",
      permissions = new object[]
      {
        new { id = "p-read", action = "read", resource = "articles" },
        new { action = "write", resource = "articles" },
        new { action = "write", resource = "articles" },
      },
    }));
    var viewer = await p.CreateRole(ToElement(new
    {
      name = "viewer",
      permissions = new[] { new { id = "p-view", action = "read", resource = "reports", conditions = new { } } },
    }));

    await p.Assign("alice", "editor");
    await p.Assign("editor", "viewer");
    await p.Assign("bob", "orphan-role");

    var canChecks1 = new
    {
      aliceReadArticles = await p.Can("alice", "read", "articles"),
      aliceWriteArticles = await p.Can("alice", "write", "articles"),
      aliceReadReportsInherited = await p.Can("alice", "read", "reports"),
      aliceDeleteArticles = await p.Can("alice", "delete", "articles"),
      bobReadArticles = await p.Can("bob", "read", "articles"),
    };

    var aliceRoles = (await p.GetRoles("alice")).Select(r => new
    {
      id = r.GetProperty("id").GetString(),
      name = r.GetProperty("name").GetString(),
      description = r.GetProperty("description").GetString(),
      permCount = r.GetProperty("permissions").GetArrayLength(),
    }).ToArray();
    var bobRoles = await p.GetRoles("bob");

    await p.AddPermission("editor", ToElement(new { id = "p-pub", action = "publish", resource = "articles" }));
    await p.AddPermission("orphan-role", ToElement(new { action = "inspect", resource = "logs" }));
    var canPublishBefore = await p.Can("alice", "publish", "articles");
    var orphanPerms = await p.GetPermissions("orphan-role");

    await p.RemovePermission("editor", "p-pub");
    var canPublishAfter = await p.Can("alice", "publish", "articles");

    await p.Revoke("alice", "editor");
    var aliceAfterRevoke = await p.Can("alice", "read", "articles");

    await p.Assign("carol", "viewer");
    await p.DeleteRole(viewer.GetProperty("id").GetString()!);
    var carolAfterDelete = await p.Can("carol", "read", "reports");

    var errors = new JsonObject();
    async Task Capture(string key, Func<Task> fn)
    {
      try { await fn(); errors[key] = null; }
      catch (Exception ex) { errors[key] = ex.Message; }
    }

    await Capture("assignScope", () => p.Assign("alice", "editor", "org-1"));
    await Capture("revokeScope", () => p.Revoke("alice", "editor", "org-1"));
    await Capture("createRoleAbac", () => p.CreateRole(ToElement(new
    {
      name = "bad-role",
      permissions = new object[]
      {
        new { action = "read", resource = "docs" },
        new { action = "delete", resource = "docs", conditions = new { ownerOnly = true } },
      },
    })));
    var badRolePermsAfterReject = await p.GetPermissions("bad-role");
    await Capture("addPermAbac", () => p.AddPermission("editor", ToElement(new { action = "delete", resource = "articles", conditions = new { own = true } })));

    var dir = Directory.CreateTempSubdirectory("mol-casbin-cs-").FullName;
    try
    {
      var policyPath = Path.Combine(dir, "policy.csv");
      await File.WriteAllTextAsync(policyPath, "p, admin, *, /api/*\ng, dave, admin\n", Encoding.UTF8);
      var customModel = """
        [request_definition]
        r = sub, act, obj
        [policy_definition]
        p = sub, act, obj
        [role_definition]
        g = _, _
        [policy_effect]
        e = some(where (p.eft == allow))
        [matchers]
        m = r.sub == "root" || (g(r.sub, p.sub) && keyMatch(r.obj, p.obj) && (p.act == "*" || r.act == p.act))
        """;
      var pFile = new CasbinPermissionsProvider(new CasbinPermissionsOptions(ModelText: customModel, PolicyPath: policyPath));
      var customChecks = new
      {
        daveApi = await pFile.Can("dave", "DELETE", "/api/users/1"),
        daveOther = await pFile.Can("dave", "GET", "/public/info"),
        rootAnything = await pFile.Can("root", "ANY", "/anything"),
      };

      var actual = ToNode(new
      {
        editorId = editor.GetProperty("id").GetString(),
        editorPermCount = editor.GetProperty("permissions").GetArrayLength(),
        hasAutoPermId = Regex.IsMatch(editor.GetProperty("permissions")[1].GetProperty("id").GetString()!, @"\Aperm-\d+-[a-z0-9]{6}\z"),
        canChecks1,
        aliceRoles,
        bobRoles,
        canPublishBefore,
        orphanPerms,
        canPublishAfter,
        aliceAfterRevoke,
        carolAfterDelete,
        errors,
        badRolePermsAfterReject,
        customChecks,
      });

      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
    finally
    {
      Directory.Delete(dir, recursive: true);
    }
  }

  [Fact]
  public async Task CsvImportExportMatchesPublished()
  {
    var expected = await Published.RunJson("governance-data-bonds.mjs", JsonSerializer.Serialize(new { mode = "import-export-csv" }));

    var parsedComplex = CsvImportExportProvider.ParseCsv("\uFEFFname,note,age\r\n\"Alice \"\"A\"\"\",hello,30\n\nBob,\"line1\nline2, ok\",25\n");
    var parsedSemi = CsvImportExportProvider.ParseCsv("a;b\n1;2\n3;4", ";");
    var maxRowsError = Assert.Throws<InvalidOperationException>(() =>
      CsvImportExportProvider.ParseCsv("h\n1\n2\n3", ",", 2)).Message;

    var csvFormatted = CsvImportExportProvider.FormatCsv(
    [
      new JsonObject { ["name"] = "=HYPERLINK(\"evil\")", ["negNum"] = -10, ["negStr"] = "-25.5", ["plus"] = "+cmd", ["tab"] = "\tfoo", ["quote"] = "a,\"b\"" },
      new JsonObject { ["name"] = "Normal", ["negNum"] = 42, ["negStr"] = "100", ["plus"] = "@SUM(A1)", ["tab"] = "ok", ["quote"] = "plain" },
    ]);
    var csvEmpty = CsvImportExportProvider.FormatCsv([]);
    var excelFormatted = CsvImportExportProvider.FormatExcel([new JsonObject { ["a"] = "x & <y>", ["b"] = 7 }]);
    var excelEmpty = CsvImportExportProvider.FormatExcel([]);

    var inserted = new List<JsonObject>();
    var exportStore = new ExactRowDataStore(inserted);
    var provider = new CsvImportExportProvider(exportStore, new CsvProviderOptions(MaxImportBytes: 256, MaxImportRows: 10, MaxExportRows: 50));

    var progressEvents = new List<object>();
    var csvText = "full_name,email,active\nAlice,alice@example.com,yes\nDup,dup@example.com,yes\nSkip,skip@example.com,no\nBad,bad@example.com,yes\n";
    using var csvStream = new MemoryStream(Encoding.UTF8.GetBytes(csvText));
    var impRes = await provider.ImportCsvAsync("users", csvStream, new CsvImportRuntimeOptions(
      BatchSize: 2,
      SkipDuplicates: true,
      Mapping: new Dictionary<string, string> { ["full_name"] = "name" },
      ValidateRow: row => row["active"]?.ToString() == "yes",
      OnProgress: (processed, total, percentage) => progressEvents.Add(new { processed, total, percentage })));

    var jobAfterComplete = await provider.GetJobStatus(impRes.GetProperty("jobId").GetString()!);
    var unknownJob = await provider.GetJobStatus("unknown-job");

    using var hugeStream = new MemoryStream(Encoding.UTF8.GetBytes("a\n" + new string('x', 300)));
    var tooLargeError = (await Assert.ThrowsAsync<InvalidOperationException>(() => provider.ImportCSV("users", hugeStream))).Message;

    var jsonImp = await provider.ImportJSON("users",
    [
      ToElement(new { name = "Carol", email = "carol@example.com" }),
      ToElement("primitive"),
    ]);

    var exportedCsv = Encoding.UTF8.GetString(await provider.ExportCSV("users", ToElement(new
    {
      columns = new[] { "name", "email" },
      filters = new[] { new { field = "name", @operator = "in", value = new[] { "Alice", "Carol" } } },
    })));
    var exportedJson = await provider.ExportJSON("users", ToElement(new { limit = 2 }));
    var exportedExcel = Encoding.UTF8.GetString(await provider.ExportExcel("users", ToElement(new
    {
      columns = new[] { "name", "email" },
      limit = 1,
    })));

    var actual = ToNode(new
    {
      parsedComplex,
      parsedSemi,
      maxRowsError,
      csvFormatted,
      csvEmpty,
      excelFormatted,
      excelEmpty,
      impSummary = new
      {
        totalRows = impRes.GetProperty("totalRows").GetInt32(),
        importedRows = impRes.GetProperty("importedRows").GetInt32(),
        skippedRows = impRes.GetProperty("skippedRows").GetInt32(),
        errors = impRes.GetProperty("errors"),
      },
      progressEvents,
      jobStatus = jobAfterComplete.GetProperty("status").GetString(),
      unknownJob,
      tooLargeError,
      jsonImpSummary = new
      {
        totalRows = jsonImp.GetProperty("totalRows").GetInt32(),
        importedRows = jsonImp.GetProperty("importedRows").GetInt32(),
        skippedRows = jsonImp.GetProperty("skippedRows").GetInt32(),
        errors = jsonImp.GetProperty("errors"),
      },
      inserted,
      exportedCsv,
      exportedJson,
      exportedExcel,
    });

    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }

  private sealed class ExactRowDataStore(List<JsonObject> rows) : IDataStore
  {
    public Task<JsonObject?> FindById(string table, object id) => Task.FromResult<JsonObject?>(null);
    public Task<JsonObject?> FindOne(string table, JsonElement where) => Task.FromResult<JsonObject?>(null);
    public Task<long> Count(string table, JsonElement where = default) => Task.FromResult((long)rows.Count);
    public Task<MutationResult> UpdateById(string table, object id, JsonObject data) => Task.FromResult(new MutationResult(null, 0));
    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data) => Task.FromResult(new MutationResult(null, 0));
    public Task<MutationResult> DeleteById(string table, object id) => Task.FromResult(new MutationResult(null, 0));
    public Task<MutationResult> DeleteMany(string table, JsonElement where) => Task.FromResult(new MutationResult(null, 0));

    public Task<MutationResult> Create(string table, JsonObject data)
    {
      var email = data["email"]?.ToString();
      if (email == "dup@example.com") throw new InvalidOperationException("duplicate key value violates unique constraint");
      if (email == "bad@example.com") throw new InvalidOperationException("invalid email");
      var copy = data.DeepClone().AsObject();
      rows.Add(copy);
      return Task.FromResult(new MutationResult(copy.DeepClone().AsObject(), 1));
    }

    public Task<JsonArray> FindMany(string table, JsonElement options = default)
    {
      IEnumerable<JsonObject> query = rows;
      if (options.ValueKind == JsonValueKind.Object)
      {
        if (options.TryGetProperty("where", out var whereEl) && whereEl.ValueKind == JsonValueKind.Array)
        {
          foreach (var c in whereEl.EnumerateArray())
          {
            var field = c.GetProperty("field").GetString()!;
            var op = c.GetProperty("operator").GetString()!;
            var val = c.GetProperty("value");
            query = query.Where(r =>
            {
              r.TryGetPropertyValue(field, out var cell);
              var s = cell?.GetValueKind() == JsonValueKind.String ? cell.GetValue<string>() : cell?.ToString();
              if (op == "=") return s == val.GetString();
              if (op == "!=") return s != val.GetString();
              if (op == "in") return val.EnumerateArray().Any(v => s == v.GetString());
              return true;
            });
          }
        }
        if (options.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number)
          query = query.Take(limEl.GetInt32());
      }
      return Task.FromResult(new JsonArray(query.Select(r => (JsonNode)r.DeepClone().AsObject()).ToArray()));
    }
  }

  [Fact]
  public async Task FileParacrineStoreMatchesPublished()
  {
    var expected = await Published.RunJson("governance-data-bonds.mjs", JsonSerializer.Serialize(new { mode = "paracrine-file" }));

    var dir = Directory.CreateTempSubdirectory("mol-paracrine-cs-").FullName;
    var legacyDir = Directory.CreateTempSubdirectory("mol-paracrine-legacy-cs-").FullName;
    try
    {
      var p = new FileParacrineStore(new ParacrineFileConfig(dir));

      var errors = new JsonObject();
      async Task Capture(string key, Func<Task> fn)
      {
        try { await fn(); errors[key] = null; }
        catch (Exception ex) { errors[key] = ex.Message; }
      }

      await Capture("badSender", () => p.Send(new ParacrineSendInput("../bad", "bob", "x")));
      await Capture("badRecipient", () => p.Send(new ParacrineSendInput("alice", "a/b", "x")));
      await Capture("badMessageId", () => p.Ack("../escape", "bob"));
      await Capture("badSince", () => p.Receive(new ParacrineQuery("bob", Since: "not-a-date")));
      await Capture("badPurgeBefore", () => p.Purge(new ParacrinePurgeOptions("not-a-date")));
      await Capture("badClaimSince", () => p.ClaimPending("bob", new ParacrineFileClaimOptions(Since: "not-a-date")));

      var initialPending = await p.Pending("bob");
      _ = await p.Send(new ParacrineSendInput("alice", "*", "all hands", Subject: "sys:ping"));
      var mDirect1 = await p.Send(new ParacrineSendInput("alice", "bob", "first", Subject: "task:1"));
      _ = await p.Send(new ParacrineSendInput("alice", "bob", "second", Subject: "other:2", ThreadId: mDirect1.Id));

      var idPatternOk = Regex.IsMatch(mDirect1.Id, @"\A[a-z0-9]+-[a-z0-9]{13}-[a-f0-9-]{36}\z");
      var pendingBefore = await p.Pending("bob");
      var recvAll = (await p.Receive(new ParacrineQuery("bob"))).Select(m => m.Body).ToArray();
      var recvPrefix = (await p.Receive(new ParacrineQuery("bob", SubjectPrefix: "task:"))).Select(m => m.Body).ToArray();

      var claim1 = await p.ClaimPending("bob", new ParacrineFileClaimOptions(Limit: 2));
      var claimedBodies1 = claim1.Claims.Select(c => c.Message.Body).ToArray();
      var hidden1 = claim1.Hidden;

      await p.AcknowledgeClaims([new ParacrineFileClaimReference(claim1.Claims[0].MessageId, "bob", "wrong-token")], "bob");
      var readsAfterWrongToken = await p.Reads(claim1.Claims[0].MessageId);
      await p.AcknowledgeClaims([new ParacrineFileClaimReference(claim1.Claims[0].MessageId, "bob", claim1.Claims[0].ClaimToken)], "bob");
      var readsAfterDeliveryAck = (await p.Reads(claim1.Claims[0].MessageId)).Select(r => r.By).ToArray();

      await p.ReleaseClaims([new ParacrineFileClaimReference(claim1.Claims[1].MessageId, "bob", claim1.Claims[1].ClaimToken)]);
      var pendingAfterRelease = (await p.Pending("bob")).Length;

      await p.Ack(mDirect1.Id, "bob");
      var readsAfterBoth = (await p.Reads(mDirect1.Id)).Select(r => r.By).ToArray();
      var unreadAfterAck = (await p.Receive(new ParacrineQuery("bob", UnreadOnly: true))).Select(m => m.Body).ToArray();

      p.Close();
      using var p2 = new FileParacrineStore(new ParacrineFileConfig(dir));
      var persistedBodies = (await p2.Receive(new ParacrineQuery("bob"))).Select(m => m.Body).ToArray();
      var purgedCount = await p2.Purge(new ParacrinePurgeOptions("2099-01-01T00:00:00.000Z", IncludeReceipts: false));
      var readsPreservedAfterPurge = (await p2.Reads(mDirect1.Id)).Select(r => r.By).ToArray();

      // Legacy plain-file import + quarantine
      Directory.CreateDirectory(Path.Combine(legacyDir, "pending", "agent-a"));
      Directory.CreateDirectory(Path.Combine(legacyDir, "messages", "agent-a"));
      Directory.CreateDirectory(Path.Combine(legacyDir, "reads", "legacy-msg-1"));
      await File.WriteAllTextAsync(
        Path.Combine(legacyDir, "messages", "agent-a", "legacy-msg-1.json"),
        JsonSerializer.Serialize(new
        {
          id = "legacy-msg-1",
          from = "sender-1",
          to = "agent-a",
          subject = "hi",
          body = "from-legacy",
          sentAt = "2026-01-01T00:00:00.000Z",
        }),
        Encoding.UTF8);
      await File.WriteAllTextAsync(
        Path.Combine(legacyDir, "reads", "legacy-msg-1", "agent-a.json"),
        JsonSerializer.Serialize(new { at = "2026-01-01T01:00:00.000Z" }),
        Encoding.UTF8);
      var corruptPath = Path.Combine(legacyDir, "messages", "agent-a", "broken.json");
      await File.WriteAllTextAsync(corruptPath, "{not valid json", Encoding.UTF8);
      File.SetLastWriteTimeUtc(corruptPath, DateTime.UtcNow.AddMinutes(-2));

      using var pLegacy = new FileParacrineStore(new ParacrineFileConfig(legacyDir));
      var legacyMsgs = await pLegacy.Receive(new ParacrineQuery("agent-a"));
      var legacyUnread = await pLegacy.Receive(new ParacrineQuery("agent-a", UnreadOnly: true));
      var legacyReads = (await pLegacy.Reads("legacy-msg-1"))
        .Select(r => new { messageId = r.MessageId, by = r.By, at = r.At })
        .ToArray();
      var legacyStatus = await pLegacy.Status();

      var actual = ToNode(new
      {
        providerName = p.Name,
        errors,
        initialPending,
        idPatternOk,
        pendingBeforeCount = pendingBefore.Length,
        pendingHasJsonSuffix = pendingBefore.All(n => n.EndsWith(".json", StringComparison.Ordinal)),
        recvAll,
        recvPrefix,
        claimedBodies1,
        hidden1,
        readsAfterWrongToken,
        readsAfterDeliveryAck,
        pendingAfterRelease,
        readsAfterBoth,
        unreadAfterAck,
        persistedBodies,
        purgedCount,
        readsPreservedAfterPurge,
        legacyImportedBody = legacyMsgs.Select(m => m.Body).ToArray(),
        legacyUnreadCount = legacyUnread.Length,
        legacyReads,
        legacyUnreadableCount = legacyStatus.UnreadableLegacyFiles.Length,
        legacyUnreadableBasename = legacyStatus.UnreadableLegacyFiles
          .Select(f => Path.GetRelativePath(legacyDir, f).Replace('\\', '/'))
          .ToArray(),
      });

      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
    finally
    {
      Directory.Delete(dir, recursive: true);
      Directory.Delete(legacyDir, recursive: true);
    }
  }
}
