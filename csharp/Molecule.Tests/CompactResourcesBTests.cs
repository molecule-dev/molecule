using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class CompactResourcesBTests
{
  sealed class InMemoryStore : IDataStore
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
          ">=" => valStr is not null && expectedStr is not null && string.CompareOrdinal(valStr, expectedStr) >= 0,
          "<" => valStr is not null && expectedStr is not null && string.CompareOrdinal(valStr, expectedStr) < 0,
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
      var now = DateTimeOffset.FromUnixTimeMilliseconds(1700000000000L + ++seq * 1000L).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
      var uuid = $"00000000-0000-4000-8000-{seq:D12}";
      var row = new JsonObject
      {
        ["id"] = data["id"]?.ToString() ?? uuid,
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
  }

  static DatabaseApi NewDb()
  {
    var db = new DatabaseApi(new Bonds([]));
    db.SetStore(new InMemoryStore());
    return db;
  }

  [Fact]
  public async Task FirmwareResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-b.mjs", "firmware")).RootElement;
    var db = NewDb();
    const string dev1 = "11111111-1111-4111-8111-111111111111";
    const string dev2 = "22222222-2222-4222-8222-222222222222";
    await db.Create("iot_devices", new JsonObject { ["id"] = dev1, ["owner_id"] = "u1", ["firmware_version"] = "0.9.0" });
    await db.Create("iot_devices", new JsonObject { ["id"] = dev2, ["owner_id"] = "u2", ["firmware_version"] = "0.9.0" });

    var svc = new FirmwareResourceService(db);
    var fw = (await svc.CreateFirmwareForOwnerAsync("u1", new JsonObject { ["version"] = "1.2.0", ["device_type"] = "sensor", ["file_size"] = 4096 }))!;
    var fwId = fw["id"]!.ToString();
    var draftRollout = await svc.CreateRolloutForOwnerAsync("u1", fwId, [dev1]);
    var published = (await svc.PublishFirmwareForOwnerAsync("u1", fwId))!;
    var noTargets = await svc.CreateRolloutForOwnerAsync("u1", fwId, [dev2]);
    var okRollout = await svc.CreateRolloutForOwnerAsync("u1", fwId, [dev1, dev2]);
    var reportRes = await svc.RecordRolloutDeviceStatusAsync(okRollout.Rollout!["id"]!.ToString(), dev1, "u1", "completed");
    var rollouts = await svc.ListRolloutsForOwnerAsync("u1", fwId);
    var updatedDevice = await db.FindById("iot_devices", dev1);

    Assert.Equal(expected.GetProperty("initialStatus").GetString(), fw["status"]?.ToString());
    Assert.Equal(expected.GetProperty("draftRolloutReason").GetString(), draftRollout.Reason);
    Assert.Equal(expected.GetProperty("publishedStatus").GetString(), published["status"]?.ToString());
    Assert.Equal(expected.GetProperty("noTargetsReason").GetString(), noTargets.Reason);
    Assert.Equal(expected.GetProperty("okRolloutTargets").EnumerateArray().Select(e => e.GetString()).ToArray(), okRollout.Targets);
    Assert.Equal(expected.GetProperty("reportOk").GetBoolean(), reportRes.Ok);
    Assert.Equal(expected.GetProperty("finalRolloutStatus").GetString(), rollouts[0]!["status"]?.ToString());
    Assert.Equal(expected.GetProperty("finalRolloutProgress").GetInt32(), rollouts[0]!["progress_percent"]!.GetValue<int>());
    Assert.Equal(expected.GetProperty("deviceVersionAfter").GetString(), updatedDevice!["firmware_version"]?.ToString());
  }

  [Fact]
  public async Task ForumThreadResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-b.mjs", "forum-thread")).RootElement;
    var svc = new ForumThreadResourceService(NewDb());

    var t = await svc.CreateThreadAsync("u1", "Hello World!", "First post");
    var tid = t["id"]!.ToString();
    var nonModPin = await svc.UpdateThreadAsync(tid, "u1", false, new JsonObject { ["is_pinned"] = true });
    var modPin = await svc.UpdateThreadAsync(tid, "mod1", true, new JsonObject { ["is_pinned"] = true });
    await svc.IncrementViewCountAsync(tid);
    var afterView = await svc.GetThreadAsync(tid);
    var r1 = (await svc.CreateReplyAsync(tid, "u2", "Great!"))!;
    var v1 = await svc.CastVoteAsync("u2", "thread", tid, 1);
    var v2 = await svc.CastVoteAsync("u2", "thread", tid, -1);
    var v3 = await svc.CastVoteAsync("u2", "thread", tid, -1);
    var softDel = await svc.DeleteReplyAsync(r1["id"]!.ToString(), "u2", false);
    var replies = await svc.ListRepliesAsync(tid);
    await svc.UpdateThreadAsync(tid, "mod1", true, new JsonObject { ["status"] = "locked" });
    var replyOnLocked = await svc.CreateReplyAsync(tid, "u2", "blocked");

    Assert.Equal(expected.GetProperty("slug").GetString(), t["slug"]?.ToString());
    Assert.Null(nonModPin);
    Assert.Equal(expected.GetProperty("modPinned").GetBoolean(), modPin!["is_pinned"]!.GetValue<bool>());
    Assert.Equal(expected.GetProperty("viewCount").GetInt32(), afterView!["view_count"]!.GetValue<int>());
    Assert.Equal(expected.GetProperty("votes").EnumerateArray().Select(e => e.GetInt32()).ToArray(), new[] { v1!.Value, v2!.Value, v3!.Value });
    Assert.Equal(expected.GetProperty("softDel").GetBoolean(), softDel);
    Assert.Equal(expected.GetProperty("replyDeletedBody").GetString(), replies[0]!["body"]?.ToString());
    Assert.Null(replyOnLocked);
  }

  [Fact]
  public async Task InvoiceResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-b.mjs", "invoice")).RootElement;
    var svc = new InvoiceResourceService(NewDb());

    var totals = InvoiceResourceService.ComputeTotals([
      new InvoiceLineItem("Design", 2.5, 100.33),
      new InvoiceLineItem("Hosting", 1, 19.99),
    ], 8.25);
    var inv = await svc.CreateInvoiceForUserAsync("u1", "c1", [new InvoiceLineItem("Consulting", 2, 50)], taxRate: 10, dueDate: "2026-06-30");
    var invId = inv["id"]!.ToString();
    var partial = (await svc.RecordPaymentAsync(invId, "u1", 40))!;
    var paid = (await svc.RecordPaymentAsync(invId, "u1", 70))!;
    var badDue = await Assert.ThrowsAsync<InvoiceValidationException>(() =>
      svc.CreateInvoiceForUserAsync("u1", "c1", [new InvoiceLineItem("x", 1, 1)], dueDate: "2026-02-31"));
    var badPay = await Assert.ThrowsAsync<InvoiceValidationException>(() => svc.RecordPaymentAsync(invId, "u1", 0));

    Assert.Equal(expected.GetProperty("totals").GetProperty("subtotal").GetDouble(), totals.Subtotal);
    Assert.Equal(expected.GetProperty("totals").GetProperty("tax_amount").GetDouble(), totals.TaxAmount);
    Assert.Equal(expected.GetProperty("totals").GetProperty("total").GetDouble(), totals.Total);
    Assert.Equal(expected.GetProperty("numberPrefix").GetBoolean(), inv["number"]!.ToString().StartsWith("INV-", StringComparison.Ordinal));
    Assert.Equal(expected.GetProperty("invTotal").GetDouble(), inv["total"]!.GetValue<double>());
    Assert.Equal(expected.GetProperty("partialStatus").GetString(), partial["status"]?.ToString());
    Assert.Equal(expected.GetProperty("partialPaid").GetDouble(), partial["amount_paid"]!.GetValue<double>());
    Assert.Equal(expected.GetProperty("paidStatus").GetString(), paid["status"]?.ToString());
    Assert.Equal(expected.GetProperty("paidAmount").GetDouble(), paid["amount_paid"]!.GetValue<double>());
    Assert.Equal(expected.GetProperty("badDueErr").GetString(), badDue.Message);
    Assert.Equal(expected.GetProperty("badPayErr").GetString(), badPay.Message);
  }

  [Fact]
  public async Task JournalEntryResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-b.mjs", "journal-entry")).RootElement;
    var svc = new JournalEntryResourceService(NewDb());
    var today = DateTimeOffset.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
    var yesterday = DateTimeOffset.UtcNow.AddDays(-1).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");

    var e1 = (await svc.CreateEntryForOwnerAsync("u1", new JsonObject
    {
      ["title"] = "Morning",
      ["body"] = "Felt energized and wrote some code today",
      ["mood"] = "radiant",
      ["tags"] = new JsonArray("work", "coding"),
      ["written_at"] = today,
    }))!;
    await svc.CreateEntryForOwnerAsync("u1", new JsonObject
    {
      ["title"] = "Yesterday",
      ["body"] = "Quiet day",
      ["mood"] = "good",
      ["written_at"] = yesterday,
    });
    var streakDays = await svc.ComputeStreakAsync("u1");
    var (ct, csvBody) = JournalEntryResourceService.FormatExportCsv(new JsonArray(new JsonObject
    {
      ["id"] = "1",
      ["date"] = "2026-01-01T00:00:00.000Z",
      ["title"] = "Hi, \"World\"",
      ["mood"] = "radiant",
      ["tags"] = new JsonArray("a", "b"),
      ["word_count"] = 2,
      ["body"] = "line1\nline2",
    }));

    Assert.Equal(expected.GetProperty("e1Mood").GetString(), e1["mood"]?.ToString());
    Assert.Equal(expected.GetProperty("e1Words").GetInt32(), e1["word_count"]!.GetValue<int>());
    Assert.Equal(expected.GetProperty("e1Tags").EnumerateArray().Select(e => e.GetString()).ToArray(), e1["tags"]!.AsArray().Select(n => n!.ToString()).ToArray());
    Assert.Equal(expected.GetProperty("streakDays").GetInt32(), streakDays);
    Assert.Equal(expected.GetProperty("csvContentType").GetString(), ct);
    Assert.Equal(expected.GetProperty("csvBody").GetString(), csvBody);
    Assert.Equal(
      expected.GetProperty("levels").EnumerateArray().Select(e => e.GetString()).ToArray(),
      new double?[] { 0, 1, 2, 3, 4, 5, 9 }.Select(JournalEntryResourceService.LevelByScore).ToArray());
    Assert.Equal(
      expected.GetProperty("normScores").EnumerateArray().Select(e => e.GetDouble()).ToArray(),
      new double?[] { null, 1, 3, 5 }.Select(JournalEntryResourceService.NormalizeScore).ToArray());
  }

  [Fact]
  public async Task MedicationResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-b.mjs", "medication")).RootElement;
    var svc = new MedicationResourceService(NewDb());

    var m1 = await svc.CreateMedicationForOwnerAsync("u1", new JsonObject { ["name"] = "Vitamin D", ["dosage"] = "2000", ["unit"] = "IU" });
    var m2 = await svc.CreateMedicationForOwnerAsync("u1", new JsonObject { ["name"] = "Old Med", ["dosage"] = "10", ["unit"] = "mg" });
    await svc.UpdateMedicationForOwnerAsync(m2["id"]!.ToString(), "u1", new JsonObject { ["is_active"] = false });
    var active = await svc.ListMedicationsForOwnerAsync("u1");
    var all = await svc.ListMedicationsForOwnerAsync("u1", includeInactive: true);
    var m1Id = m1["id"]!.ToString();
    await svc.LogDoseAsync(m1Id, "u1", new JsonObject { ["taken_at"] = "2026-03-01T08:00:00.000Z", ["status"] = "taken" });
    await svc.LogDoseAsync(m1Id, "u1", new JsonObject { ["taken_at"] = "2026-03-02T08:00:00.000Z", ["status"] = "taken" });
    await svc.LogDoseAsync(m1Id, "u1", new JsonObject { ["taken_at"] = "2026-03-03T08:00:00.000Z", ["status"] = "skipped" });
    var adh = await svc.AdherenceRateAsync("u1", "2026-03-01T00:00:00.000Z", "2026-03-04T00:00:00.000Z");
    var logs = await svc.ListLogsAsync(m1Id, "u1");

    Assert.Equal(expected.GetProperty("activeCount").GetInt32(), active.Count);
    Assert.Equal(expected.GetProperty("allCount").GetInt32(), all.Count);
    Assert.Equal(expected.GetProperty("adh").GetProperty("taken").GetInt64(), adh.Taken);
    Assert.Equal(expected.GetProperty("adh").GetProperty("total").GetInt64(), adh.Total);
    Assert.Equal(expected.GetProperty("adh").GetProperty("rate").GetDouble(), adh.Rate, 10);
    Assert.Equal(expected.GetProperty("logsCount").GetInt32(), logs!.Count);
  }

  [Fact]
  public async Task WikiPageResourceMatchesPublishedContract()
  {
    var expected = JsonDocument.Parse(await Published.Run("compact-resources-b.mjs", "wiki-page")).RootElement;
    var db = NewDb();
    await db.Create("wiki_spaces", new JsonObject { ["id"] = "sp1", ["owner_id"] = "u1", ["is_public"] = false });
    await db.Create("wiki_spaces", new JsonObject { ["id"] = "sp2", ["owner_id"] = "u2", ["is_public"] = true });

    var svc = new WikiPageResourceService(db);
    var accPrivateOwner = await svc.GetAccessibleSpaceAsync("sp1", "u1");
    var accPrivateOther = await svc.GetAccessibleSpaceAsync("sp1", "u2");
    var accPublicOther = await svc.GetAccessibleSpaceAsync("sp2", "u1");

    var root = await svc.CreatePageAsync(new JsonObject { ["space_id"] = "sp1", ["slug"] = "home", ["title"] = "Home", ["body"] = "Welcome" });
    var child = await svc.CreatePageAsync(new JsonObject { ["space_id"] = "sp1", ["parent_id"] = root["id"]!.ToString(), ["slug"] = "guide", ["title"] = "Guide" });
    var grand = await svc.CreatePageAsync(new JsonObject { ["space_id"] = "sp1", ["parent_id"] = child["id"]!.ToString(), ["slug"] = "faq", ["title"] = "FAQ" });
    var crumbs = await svc.GetBreadcrumbsAsync(grand["id"]!.ToString());

    var dupSlug = await Assert.ThrowsAsync<WikiSlugConflictException>(() =>
      svc.CreatePageAsync(new JsonObject { ["space_id"] = "sp1", ["slug"] = "home", ["title"] = "Dup" }));
    var cycle = await Assert.ThrowsAsync<InvalidWikiParentException>(() =>
      svc.UpdatePageAsync(root["id"]!.ToString(), new JsonObject { ["parent_id"] = grand["id"]!.ToString() }));

    await svc.DeletePageAsync(child["id"]!.ToString());
    var countAfter = await svc.CountPagesInSpaceAsync("sp1");

    Assert.Equal(expected.GetProperty("accPrivateOwner").GetBoolean(), accPrivateOwner is not null);
    Assert.Equal(expected.GetProperty("accPrivateOther").GetBoolean(), accPrivateOther is not null);
    Assert.Equal(expected.GetProperty("accPublicOther").GetBoolean(), accPublicOther is not null);
    Assert.Equal(expected.GetProperty("crumbSlugs").EnumerateArray().Select(e => e.GetString()).ToArray(), crumbs.Select(c => c!["slug"]!.ToString()).ToArray());
    Assert.Equal(expected.GetProperty("dupSlugErr").GetString(), dupSlug.Message);
    Assert.Equal(expected.GetProperty("cycleErr").GetString(), cycle.Message);
    Assert.Equal(expected.GetProperty("countAfterSubtreeDelete").GetInt64(), countAfter);
  }
}
