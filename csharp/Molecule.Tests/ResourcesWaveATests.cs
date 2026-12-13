using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public sealed class ResourcesWaveATests
{
  sealed class WaveADataStore : IDataStore
  {
    readonly Dictionary<string, List<JsonObject>> tables = new(StringComparer.Ordinal);
    public HashSet<string> MissingTables { get; } = new(StringComparer.Ordinal);
    int seq;
    long tickMs = 1_700_000_000_000L;

    List<JsonObject> Rows(string table)
    {
      if (!tables.TryGetValue(table, out var list))
      {
        list = [];
        tables[table] = list;
      }
      return list;
    }

    void AssertTable(string table)
    {
      if (MissingTables.Contains(table))
        throw new InvalidOperationException($"no such table: {table}");
    }

    static bool NodeEquals(JsonNode? a, JsonElement b)
    {
      if (a is null) return b.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined;
      if (b.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined) return false;
      if (b.ValueKind is JsonValueKind.True or JsonValueKind.False)
        return a is JsonValue jv && jv.TryGetValue<bool>(out var ab) && ab == b.GetBoolean();
      if (b.ValueKind == JsonValueKind.Number && a is JsonValue jn && jn.TryGetValue<double>(out var ad))
        return Math.Abs(ad - b.GetDouble()) < 1e-9;
      return string.Equals(
        a.ToString(),
        b.ValueKind == JsonValueKind.String ? b.GetString() : b.GetRawText(),
        StringComparison.Ordinal);
    }

    static int CompareNode(JsonNode? a, JsonNode? b, bool desc)
    {
      if (a is null && b is null) return 0;
      if (a is null) return desc ? 1 : -1;
      if (b is null) return desc ? -1 : 1;
      int cmp;
      if (a is JsonValue av && b is JsonValue bv)
      {
        if (av.TryGetValue<bool>(out var ab) && bv.TryGetValue<bool>(out var bb))
          cmp = ab.CompareTo(bb);
        else if (av.TryGetValue<double>(out var ad) && bv.TryGetValue<double>(out var bd))
          cmp = ad.CompareTo(bd);
        else
          cmp = string.CompareOrdinal(a.ToString(), b.ToString());
      }
      else
      {
        cmp = string.CompareOrdinal(a.ToString(), b.ToString());
      }
      return desc ? -cmp : cmp;
    }

    static bool Matches(JsonObject row, JsonElement where)
    {
      if (where.ValueKind != JsonValueKind.Array) return true;
      foreach (var cond in where.EnumerateArray())
      {
        var field = cond.GetProperty("field").GetString() ?? "";
        var op = cond.GetProperty("operator").GetString() ?? "=";
        var actual = row.TryGetPropertyValue(field, out var v) ? v : null;
        var hasVal = cond.TryGetProperty("value", out var expected);
        var expStr = hasVal
          ? (expected.ValueKind == JsonValueKind.String ? expected.GetString() ?? "" : expected.GetRawText())
          : "";
        var ok = op switch
        {
          "=" => hasVal && NodeEquals(actual, expected),
          "!=" => !hasVal || !NodeEquals(actual, expected),
          ">" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expStr) > 0,
          ">=" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expStr) >= 0,
          "<" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expStr) < 0,
          "<=" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expStr) <= 0,
          "in" => hasVal && expected.ValueKind == JsonValueKind.Array && expected.EnumerateArray().Any(e => NodeEquals(actual, e)),
          "ilike" => hasVal && (actual?.ToString() ?? "").Contains(expStr, StringComparison.OrdinalIgnoreCase),
          "is_null" => actual is null,
          "is_not_null" => actual is not null,
          _ => true,
        };
        if (!ok) return false;
      }
      return true;
    }

    public Task<JsonObject?> FindById(string table, object id)
    {
      AssertTable(table);
      var key = id.ToString();
      var found = Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key);
      return Task.FromResult(found?.DeepClone().AsObject());
    }

    public Task<JsonObject?> FindOne(string table, JsonElement where)
    {
      AssertTable(table);
      var found = Rows(table).FirstOrDefault(r => Matches(r, where));
      return Task.FromResult(found?.DeepClone().AsObject());
    }

    public Task<JsonArray> FindMany(string table, JsonElement options = default)
    {
      AssertTable(table);
      IEnumerable<JsonObject> q = Rows(table);
      if (options.ValueKind == JsonValueKind.Object)
      {
        if (options.TryGetProperty("where", out var w) && w.ValueKind == JsonValueKind.Array)
          q = q.Where(r => Matches(r, w));
        if (options.TryGetProperty("orderBy", out var ob) && ob.ValueKind == JsonValueKind.Array)
        {
          var specs = ob.EnumerateArray().Select(o => (
            Field: o.GetProperty("field").GetString() ?? "",
            Desc: o.TryGetProperty("direction", out var d) && d.GetString() == "desc")).ToArray();
          if (specs.Length > 0)
          {
            var indexed = q.Select((row, idx) => (Row: row, Index: idx)).ToList();
            indexed.Sort((a, b) =>
            {
              foreach (var (field, desc) in specs)
              {
                var av = a.Row.TryGetPropertyValue(field, out var x) ? x : null;
                var bv = b.Row.TryGetPropertyValue(field, out var y) ? y : null;
                var cmp = CompareNode(av, bv, desc);
                if (cmp != 0) return cmp;
              }
              return a.Index.CompareTo(b.Index);
            });
            q = indexed.Select(x => x.Row);
          }
        }
        if (options.TryGetProperty("offset", out var off) && off.ValueKind == JsonValueKind.Number)
          q = q.Skip(off.GetInt32());
        if (options.TryGetProperty("limit", out var lim) && lim.ValueKind == JsonValueKind.Number)
          q = q.Take(lim.GetInt32());
      }
      var arr = new JsonArray();
      foreach (var r in q) arr.Add(r.DeepClone());
      return Task.FromResult(arr);
    }

    public Task<long> Count(string table, JsonElement where = default)
    {
      AssertTable(table);
      long n = where.ValueKind == JsonValueKind.Array
        ? Rows(table).Count(r => Matches(r, where))
        : Rows(table).Count;
      return Task.FromResult(n);
    }

    public Task<MutationResult> Create(string table, JsonObject data)
    {
      AssertTable(table);
      tickMs += 1000;
      var now = DateTimeOffset.FromUnixTimeMilliseconds(tickMs).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
      var copy = data.DeepClone().AsObject();
      if (!copy.ContainsKey("id") || copy["id"] is null)
        copy["id"] = $"00000000-0000-4000-8000-{++seq:D12}";
      if (!copy.ContainsKey("createdAt")) copy["createdAt"] = now;
      if (!copy.ContainsKey("updatedAt")) copy["updatedAt"] = now;
      Rows(table).Add(copy);
      return Task.FromResult(new MutationResult(copy.DeepClone().AsObject(), 1));
    }

    public Task<MutationResult> UpdateById(string table, object id, JsonObject data)
    {
      AssertTable(table);
      var key = id.ToString();
      var row = Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key);
      if (row is null) return Task.FromResult(new MutationResult(null, 0));
      foreach (var (k, v) in data) row[k] = v?.DeepClone();
      return Task.FromResult(new MutationResult(row.DeepClone().AsObject(), 1));
    }

    public Task<MutationResult> UpdateMany(string table, JsonElement where, JsonObject data)
    {
      AssertTable(table);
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
      AssertTable(table);
      var key = id.ToString();
      var rows = Rows(table);
      var idx = rows.FindIndex(r => r["id"]?.ToString() == key);
      if (idx < 0) return Task.FromResult(new MutationResult(null, 0));
      rows.RemoveAt(idx);
      return Task.FromResult(new MutationResult(null, 1));
    }

    public Task<MutationResult> DeleteMany(string table, JsonElement where)
    {
      AssertTable(table);
      var rows = Rows(table);
      long affected = 0;
      for (var i = rows.Count - 1; i >= 0; i--)
      {
        if (Matches(rows[i], where))
        {
          rows.RemoveAt(i);
          affected++;
        }
      }
      return Task.FromResult(new MutationResult(null, affected));
    }
  }

  sealed class SteppingClock(DateTimeOffset start) : TimeProvider
  {
    DateTimeOffset current = start;
    public override DateTimeOffset GetUtcNow()
    {
      current = current.AddSeconds(1);
      return current;
    }
  }

  sealed class RecordingRealtime : IRealtime
  {
    public List<(string RoomId, string Event, bool HasPayload)> Broadcasts { get; } = [];
    public Task<Room> CreateRoom(string name, RoomOptions? options = null) => Task.FromResult(new Room(name, name, []));
    public Task JoinRoom(string roomId, string clientId) => Task.CompletedTask;
    public Task LeaveRoom(string roomId, string clientId) => Task.CompletedTask;
    public Task Broadcast(string roomId, string name, JsonNode? data)
    {
      Broadcasts.Add((roomId, name, data is not null));
      return Task.CompletedTask;
    }
    public Task SendTo(string clientId, string name, JsonNode? data) => Task.CompletedTask;
    public void OnMessage(MessageHandler handler) { }
    public void OnConnection(ConnectionHandler handler) { }
    public void OnDisconnection(DisconnectionHandler handler) { }
    public Task<PresenceInfo[]> GetPresence(string roomId) => Task.FromResult(Array.Empty<PresenceInfo>());
    public Task<Room[]> GetRooms() => Task.FromResult(Array.Empty<Room>());
    public Task Close() => Task.CompletedTask;
  }

  static (DatabaseApi Db, WaveADataStore Store) NewDb()
  {
    var store = new WaveADataStore();
    var db = new DatabaseApi(new Bonds([]));
    db.SetStore(store);
    return (db, store);
  }

  static JsonObject ScaleToJson(GradeScale scale)
  {
    var rungs = new JsonArray();
    foreach (var r in scale.Rungs)
    {
      rungs.Add(new JsonObject
      {
        ["letter"] = r.Letter,
        ["minPercent"] = r.MinPercent,
        ["gpaPoints"] = r.GpaPoints,
      });
    }
    return new JsonObject { ["name"] = scale.Name, ["rungs"] = rungs };
  }

  [Fact]
  public async Task ArticleResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "article"))!.AsObject();
    var (db, _) = NewDb();
    var svc = new ArticleResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var a1 = await svc.CreateArticleAsync("u1", new JsonObject
    {
      ["title"] = "Hello World",
      ["description"] = "Intro post",
      ["body"] = "Body text about Molecule.",
      ["tagList"] = new JsonArray("csharp", "api", "csharp"),
      ["metadata"] = new JsonObject { ["coverImageUrl"] = "https://example.com/a.png" },
    });
    var a2 = await svc.CreateArticleAsync("u1", new JsonObject { ["title"] = "Hello World", ["body"] = "Second body" });
    var aFeed = await svc.CreateArticleAsync("u1", new JsonObject { ["title"] = "Feed", ["body"] = "Reserved word test" });
    var aFallback = await svc.CreateArticleAsync("u1", new JsonObject { ["title"] = "!!!", ["body"] = "Fallback slug test" });
    var draft = await svc.CreateArticleAsync("u1", new JsonObject
    {
      ["title"] = "Secret Draft",
      ["body"] = "Unpublished notes",
      ["tagList"] = new JsonArray("draft-only", "api"),
      ["status"] = "draft",
    });
    var hiddenDraft = await svc.CreateArticleAsync("u1", new JsonObject
    {
      ["title"] = "Always Draft",
      ["body"] = "Stays draft",
      ["tagList"] = new JsonArray("hidden-tag"),
      ["status"] = "draft",
    });

    var draftSlug = draft["slug"]!.ToString();
    var a1Slug = a1["slug"]!.ToString();
    var hiddenSlug = hiddenDraft["slug"]!.ToString();

    var draftReadAnon = await svc.GetArticleBySlugAsync(draftSlug, null);
    var draftReadOther = await svc.GetArticleBySlugAsync(draftSlug, "u2");
    var draftReadOwner = await svc.GetArticleBySlugAsync(draftSlug, "u1");

    var updDraftOther = await svc.UpdateArticleAsync(draftSlug, "u2", new JsonObject { ["title"] = "Hack" });
    var updPubOther = await svc.UpdateArticleAsync(a1Slug, "u2", new JsonObject { ["title"] = "Hack" });
    var delDraftOther = await svc.DeleteArticleAsync(draftSlug, "u2");
    var delPubOther = await svc.DeleteArticleAsync(a1Slug, "u2");

    var updKeep = await svc.UpdateArticleAsync(a1Slug, "u1", new JsonObject
    {
      ["title"] = "Hello Universe",
      ["preserveSlug"] = "published",
    });
    var updDraftRename = await svc.UpdateArticleAsync(draftSlug, "u1", new JsonObject
    {
      ["title"] = "Renamed Draft",
      ["preserveSlug"] = "published",
    });
    var updPublish = await svc.UpdateArticleAsync(updDraftRename.Article!["slug"]!.ToString(), "u1", new JsonObject
    {
      ["status"] = "published",
    });

    var favDraft = await svc.SetFavoriteAsync(hiddenSlug, "u1", true);
    var fav1 = await svc.SetFavoriteAsync(a1Slug, "u2", true);
    var fav1Dup = await svc.SetFavoriteAsync(a1Slug, "u2", true);
    var readAnonFav = await svc.GetArticleBySlugAsync(a1Slug, null);
    var fav2 = await svc.SetFavoriteAsync(a1Slug, "u1", true);
    var unfav1 = await svc.SetFavoriteAsync(a1Slug, "u2", false);
    var unfav1Dup = await svc.SetFavoriteAsync(a1Slug, "u2", false);

    var listTag = await svc.ListArticlesAsync(tag: "api");
    var listFav = await svc.ListArticlesAsync(favoritedBy: "u1");
    var listSearch = await svc.ListArticlesAsync(q: "UNIVERSE");
    var listDraftAnon = await svc.ListArticlesAsync(status: "draft");
    var listDraftOwner = await svc.ListArticlesAsync(status: "draft", viewerId: "u1");
    var listAllOwner = await svc.ListArticlesAsync(status: "all", viewerId: "u1");

    await db.Create("follows", new JsonObject { ["followerId"] = "u3", ["targetType"] = "user", ["targetId"] = "u1" });
    var feedU3 = await svc.GetFeedAsync("u3");
    var feedU2 = await svc.GetFeedAsync("u2");

    var tagsAll = await svc.AllTagsAsync();
    var tagsTop1 = await svc.PopularTagsAsync(1);

    var a1Id = a1["id"]!.ToString();
    var hiddenId = hiddenDraft["id"]!.ToString();
    var accPubRead = await svc.CheckArticleResourceAccessAsync(a1Id, "read", null);
    var accPubCreate = await svc.CheckArticleResourceAccessAsync(a1Id, "create", null);
    var accPubModOther = await svc.CheckArticleResourceAccessAsync(a1Id, "moderate", "u2");
    var accPubModOwner = await svc.CheckArticleResourceAccessAsync(a1Id, "moderate", "u1");
    var accDraftReadAnon = await svc.CheckArticleResourceAccessAsync(hiddenId, "read", null);
    var accDraftReadOwner = await svc.CheckArticleResourceAccessAsync(hiddenId, "read", "u1");
    var accDraftCreate = await svc.CheckArticleResourceAccessAsync(hiddenId, "create", "u1");

    var hUnauth = await svc.CreateHandlerAsync(null, new JsonObject { ["title"] = "X", ["body"] = "Y" });
    var hBad = await svc.CreateHandlerAsync("u1", new JsonObject { ["title"] = "   ", ["body"] = "Y" });
    var hBadStatus = await svc.ListHandlerAsync(status: "bogus");
    var hDel = await svc.DeleteHandlerAsync("u1", a2["slug"]!.ToString());

    var actual = new JsonObject
    {
      ["slugs"] = new JsonArray(a1Slug, a2["slug"]!.ToString(), aFeed["slug"]!.ToString(), aFallback["slug"]!.ToString()),
      ["a1Tags"] = a1["tagList"]!.DeepClone(),
      ["a1Cover"] = a1["metadata"]!["coverImageUrl"]!.ToString(),
      ["draftVis"] = new JsonArray(draftReadAnon is null, draftReadOther is null, draftReadOwner!["status"]!.ToString(), draftReadOwner["publishedAt"]?.DeepClone()),
      ["nonAuthorStatuses"] = new JsonArray(updDraftOther.Status, updPubOther.Status, delDraftOther.Status, delPubOther.Status),
      ["preservePublishedSlug"] = updKeep.Article!["slug"]!.ToString(),
      ["preservePublishedUpdatedMoved"] = string.CompareOrdinal(updKeep.Article["updatedAt"]!.ToString(), a1["updatedAt"]!.ToString()) > 0,
      ["draftRenamedSlug"] = updDraftRename.Article["slug"]!.ToString(),
      ["publishedNowStatus"] = updPublish.Article!["status"]!.ToString(),
      ["publishedNowHasAt"] = updPublish.Article["publishedAt"] is not null,
      ["favDraftNull"] = favDraft is null,
      ["favCounts"] = new JsonArray(
        fav1!["favoritesCount"]!.DeepClone(),
        fav1Dup!["favoritesCount"]!.DeepClone(),
        readAnonFav!["favoritesCount"]!.DeepClone(),
        fav2!["favoritesCount"]!.DeepClone(),
        unfav1!["favoritesCount"]!.DeepClone(),
        unfav1Dup!["favoritesCount"]!.DeepClone()),
      ["favFlags"] = new JsonArray(
        fav1["favorited"]!.GetValue<bool>(),
        readAnonFav["favorited"]!.GetValue<bool>(),
        unfav1["favorited"]!.GetValue<bool>()),
      ["listTotals"] = new JsonArray(
        listTag["total"]!.DeepClone(),
        listFav["total"]!.DeepClone(),
        listSearch["total"]!.DeepClone(),
        listDraftAnon["total"]!.DeepClone(),
        listDraftOwner["total"]!.DeepClone(),
        listAllOwner["total"]!.DeepClone()),
      ["searchSlug"] = listSearch["data"]![0]!["slug"]!.ToString(),
      ["feeds"] = new JsonArray(feedU3["total"]!.DeepClone(), feedU2["total"]!.DeepClone()),
      ["tagsAll"] = tagsAll,
      ["tagsTop1"] = tagsTop1,
      ["access"] = new JsonArray(accPubRead, accPubCreate, accPubModOther, accPubModOwner, accDraftReadAnon, accDraftReadOwner, accDraftCreate),
      ["handlerStatuses"] = new JsonArray(hUnauth.Status, hBad.Status, hBadStatus.Status, hDel.Status),
      ["handlerKeys"] = new JsonArray(hUnauth.ErrorKey, hBad.ErrorKey, hBadStatus.ErrorKey),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task BookingResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "booking"))!.AsObject();
    var (db, _) = NewDb();
    var svc = new BookingResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var s0 = await svc.BookAsync(null, new JsonObject());
    var sBadDate = await svc.BookAsync("u1", new JsonObject
    {
      ["resourceType"] = "room",
      ["resourceId"] = "r1",
      ["startTime"] = "2026-02-31",
      ["duration"] = 60,
    });
    var sBadDur = await svc.BookAsync("u1", new JsonObject
    {
      ["resourceType"] = "room",
      ["resourceId"] = "r1",
      ["startTime"] = "2026-06-15T10:00:00.000Z",
      ["duration"] = 0,
    });

    var s1 = await svc.BookAsync("u1", new JsonObject
    {
      ["resourceType"] = "room",
      ["resourceId"] = "r1",
      ["startTime"] = "2026-06-15T10:00:00.000Z",
      ["duration"] = 60,
      ["notes"] = "Team sync",
    });
    var b1 = s1.Body!.AsObject();
    var b1Id = b1["id"]!.ToString();

    var sOverlap = await svc.BookAsync("u2", new JsonObject
    {
      ["resourceType"] = "room",
      ["resourceId"] = "r1",
      ["startTime"] = "2026-06-15T10:30:00.000Z",
      ["duration"] = 60,
    });

    var sAvBad = await svc.CheckAvailabilityAsync("u1", "room", "r1", "2026-02-30");
    var sAv1 = await svc.CheckAvailabilityAsync("u1", "room", "r1", "2026-06-15");

    var sOtherGet = await svc.GetByIdAsync("u2", b1Id);
    var sCompEarly = await svc.CompleteAsync("u1", b1Id);
    var sConf = await svc.ConfirmAsync("u1", b1Id);
    var sConf2 = await svc.ConfirmAsync("u1", b1Id);

    var sResch = await svc.RescheduleAsync("u1", b1Id, new JsonObject
    {
      ["startTime"] = "2026-06-15T12:00:00.000Z",
      ["duration"] = 90,
    });
    var sAv2 = await svc.CheckAvailabilityAsync("u1", "room", "r1", "2026-06-15");

    var s2 = await svc.BookAsync("u1", new JsonObject
    {
      ["resourceType"] = "room",
      ["resourceId"] = "r1",
      ["startTime"] = "2026-06-15T10:00:00.000Z",
      ["duration"] = 60,
    });
    var b2Id = s2.Body!["id"]!.ToString();

    var sReschConf = await svc.RescheduleAsync("u1", b1Id, new JsonObject { ["startTime"] = "2026-06-15T10:00:00.000Z" });
    var sComp = await svc.CompleteAsync("u1", b1Id);
    var sCancelDone = await svc.CancelAsync("u1", b1Id);
    var sReschDone = await svc.RescheduleAsync("u1", b1Id, new JsonObject { ["startTime"] = "2026-06-15T15:00:00.000Z" });

    var sCancel2 = await svc.CancelAsync("u1", b2Id, new JsonObject { ["reason"] = "Changed plans" });

    var sListAll = await svc.GetBookingsAsync("u1");
    var sListComp = await svc.GetBookingsAsync("u1", status: "completed");
    var sListU2 = await svc.GetBookingsAsync("u2");

    var av1Arr = sAv1.Body!.AsArray();
    var av2Arr = sAv2.Body!.AsArray();

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(
        s0.Status, sBadDate.Status, sBadDur.Status, s1.Status, sOverlap.Status,
        sAvBad.Status, sOtherGet.Status, sCompEarly.Status, sConf.Status, sConf2.Status,
        sResch.Status, s2.Status, sReschConf.Status, sComp.Status, sCancelDone.Status,
        sReschDone.Status, sCancel2.Status),
      ["errorKeys"] = new JsonArray(
        s0.ErrorKey, sBadDate.ErrorKey, sBadDur.ErrorKey, sOverlap.ErrorKey,
        sAvBad.ErrorKey, sOtherGet.ErrorKey, sCompEarly.ErrorKey, sConf2.ErrorKey,
        sReschConf.ErrorKey, sCancelDone.ErrorKey, sReschDone.ErrorKey),
      ["b1EndTime"] = b1["endTime"]!.ToString(),
      ["reschedEndTime"] = sResch.Body!["endTime"]!.ToString(),
      ["avail1Count"] = av1Arr.Count,
      ["avail1At10And11"] = new JsonArray(av1Arr[2]!["available"]!.GetValue<bool>(), av1Arr[3]!["available"]!.GetValue<bool>()),
      ["avail2At10_12_13"] = new JsonArray(
        av2Arr[2]!["available"]!.GetValue<bool>(),
        av2Arr[4]!["available"]!.GetValue<bool>(),
        av2Arr[5]!["available"]!.GetValue<bool>()),
      ["cancelReason"] = sCancel2.Body!["metadata"]!["cancellationReason"]!.ToString(),
      ["listTotals"] = new JsonArray(
        sListAll.Body!["total"]!.DeepClone(),
        sListComp.Body!["total"]!.DeepClone(),
        sListU2.Body!["total"]!.DeepClone()),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task CartResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "cart"))!.AsObject();
    var (db, _) = NewDb();
    var svc = new CartResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var s0 = await svc.GetCartAsync(null);
    var sSum0 = await svc.GetCartSummaryAsync("u1");

    var sBad1 = await svc.AddItemAsync("u1", new JsonObject { ["productId"] = "p1" });
    var sBadPrice = await svc.AddItemAsync("u1", new JsonObject { ["productId"] = "p1", ["name"] = "Mug", ["price"] = -1, ["quantity"] = 1 });
    var sBadQty = await svc.AddItemAsync("u1", new JsonObject { ["productId"] = "p1", ["name"] = "Mug", ["price"] = 10, ["quantity"] = 0 });

    var sAdd1 = await svc.AddItemAsync("u1", new JsonObject { ["productId"] = "p1", ["name"] = "Mug", ["price"] = 19.995, ["quantity"] = 2 });
    var sAdd1Merge = await svc.AddItemAsync("u1", new JsonObject { ["productId"] = "p1", ["variantId"] = "", ["name"] = "Mug", ["price"] = 19.995, ["quantity"] = 3 });
    var sAdd2 = await svc.AddItemAsync("u1", new JsonObject { ["productId"] = "p1", ["variantId"] = "large", ["name"] = "Mug Large", ["price"] = 12.34, ["quantity"] = 1 });

    var item1Id = sAdd2.Body!["items"]![0]!["id"]!.ToString();
    var item2Id = sAdd2.Body["items"]![1]!["id"]!.ToString();

    var sUpdBad = await svc.UpdateQuantityAsync("u1", item2Id, new JsonObject { ["quantity"] = 0 });
    var sUpd2 = await svc.UpdateQuantityAsync("u1", item2Id, new JsonObject { ["quantity"] = 2 });

    var sCrossNoCart = await svc.UpdateQuantityAsync("u2", item1Id, new JsonObject { ["quantity"] = 9 });
    await svc.GetCartAsync("u2");
    var sCrossItem = await svc.RemoveItemAsync("u2", item1Id);

    await db.Create("coupons", new JsonObject { ["code"] = "SAVE15", ["type"] = "percentage", ["value"] = 15, ["active"] = true });
    await db.Create("coupons", new JsonObject { ["code"] = "FLAT500", ["type"] = "fixed", ["value"] = 500, ["active"] = true });
    await db.Create("coupons", new JsonObject { ["code"] = "EXPIRED", ["type"] = "fixed", ["value"] = 10, ["active"] = false });

    var sCpnEmpty = await svc.ApplyCouponAsync("u1", new JsonObject());
    var sCpnExp = await svc.ApplyCouponAsync("u1", new JsonObject { ["code"] = "EXPIRED" });
    var sCpnPct = await svc.ApplyCouponAsync("u1", new JsonObject { ["code"] = "SAVE15" });
    var sCpnClamp = await svc.ApplyCouponAsync("u1", new JsonObject { ["code"] = "FLAT500" });

    var sSum1 = await svc.GetCartSummaryAsync("u1");
    var sRemCpn = await svc.RemoveCouponAsync("u1");
    var sRemItem = await svc.RemoveItemAsync("u1", item1Id);
    var sClear = await svc.ClearCartAsync("u1");
    var sFinal = await svc.GetCartAsync("u1");

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(
        s0.Status, sBad1.Status, sBadPrice.Status, sBadQty.Status,
        sAdd1.Status, sAdd1Merge.Status, sAdd2.Status, sUpdBad.Status,
        sUpd2.Status, sCrossNoCart.Status, sCrossItem.Status,
        sCpnEmpty.Status, sCpnExp.Status, sCpnPct.Status, sCpnClamp.Status,
        sRemCpn.Status, sRemItem.Status, sClear.Status),
      ["errorKeys"] = new JsonArray(
        s0.ErrorKey, sBad1.ErrorKey, sBadPrice.ErrorKey, sBadQty.ErrorKey,
        sUpdBad.ErrorKey, sCrossNoCart.ErrorKey, sCrossItem.ErrorKey,
        sCpnEmpty.ErrorKey, sCpnExp.ErrorKey),
      ["summaryEmpty"] = sSum0.Body!.DeepClone(),
      ["mergedQty"] = sAdd1Merge.Body!["items"]![0]!["quantity"]!.DeepClone(),
      ["roundedPrice"] = sAdd1.Body!["items"]![0]!["price"]!.DeepClone(),
      ["pctTotals"] = new JsonArray(
        sCpnPct.Body!["subtotal"]!.DeepClone(),
        sCpnPct.Body["discount"]!.DeepClone(),
        sCpnPct.Body["tax"]!.DeepClone(),
        sCpnPct.Body["total"]!.DeepClone()),
      ["clampedTotals"] = new JsonArray(
        sCpnClamp.Body!["subtotal"]!.DeepClone(),
        sCpnClamp.Body["discount"]!.DeepClone(),
        sCpnClamp.Body["total"]!.DeepClone()),
      ["summaryFull"] = sSum1.Body!.DeepClone(),
      ["afterRemoveCouponTotal"] = sRemCpn.Body!["total"]!.DeepClone(),
      ["afterRemoveItem"] = new JsonArray(
        sRemItem.Body!["items"]!.AsArray().Count,
        sRemItem.Body["subtotal"]!.DeepClone(),
        sRemItem.Body["total"]!.DeepClone()),
      ["afterClear"] = new JsonArray(
        sFinal.Body!["items"]!.AsArray().Count,
        sFinal.Body["subtotal"]!.DeepClone(),
        sFinal.Body["total"]!.DeepClone()),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task GradeResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "grade"))!.AsObject();
    var (db, _) = NewDb();
    var svc = new GradeResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var adminSess = new ResourceSession(UserId: "inst1", IsAdmin: true);
    var permSess = new ResourceSession(UserId: "inst2", Permissions: ["grade:manage"]);
    var s1Sess = new ResourceSession(UserId: "s1");
    var s2Sess = new ResourceSession(UserId: "s2");
    var scaleJson = ScaleToJson(GradeResourceService.DefaultGradeScale);

    var s0 = await svc.CreateAsync(null, new JsonObject());
    var sStuPost = await svc.CreateAsync(s1Sess, new JsonObject());
    var sNoFk = await svc.CreateAsync(adminSess, new JsonObject { ["enrollmentId"] = "e1" });
    var sBadMax = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e1",
      ["assignmentId"] = "a1",
      ["userId"] = "s1",
      ["courseId"] = "c1",
      ["scorePoints"] = 0,
      ["maxPoints"] = 0,
    });
    var sOutRange = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e1",
      ["assignmentId"] = "a1",
      ["userId"] = "s1",
      ["courseId"] = "c1",
      ["scorePoints"] = 105,
      ["maxPoints"] = 100,
    });

    var sG1 = await svc.CreateAsync(permSess, new JsonObject
    {
      ["enrollmentId"] = "e1",
      ["assignmentId"] = "a1",
      ["userId"] = "s1",
      ["courseId"] = "c1",
      ["scorePoints"] = 90,
      ["maxPoints"] = 100,
      ["scale"] = scaleJson.DeepClone(),
      ["comment"] = "Nice",
    });
    var sG2 = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e1",
      ["assignmentId"] = "a2",
      ["userId"] = "s1",
      ["courseId"] = "c1",
      ["scorePoints"] = 96,
      ["maxPoints"] = 100,
    });
    var sDup = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e1",
      ["assignmentId"] = "a1",
      ["userId"] = "s1",
      ["courseId"] = "c1",
      ["scorePoints"] = 80,
      ["maxPoints"] = 100,
    });
    var sBadEnr = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e1",
      ["assignmentId"] = "a9",
      ["userId"] = "s2",
      ["courseId"] = "c1",
      ["scorePoints"] = 80,
      ["maxPoints"] = 100,
    });
    var sG3 = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e2",
      ["assignmentId"] = "a3",
      ["userId"] = "s1",
      ["courseId"] = "c2",
      ["scorePoints"] = 80,
      ["maxPoints"] = 100,
      ["scale"] = scaleJson.DeepClone(),
    });
    var sG4 = await svc.CreateAsync(adminSess, new JsonObject
    {
      ["enrollmentId"] = "e3",
      ["assignmentId"] = "a1",
      ["userId"] = "s2",
      ["courseId"] = "c1",
      ["scorePoints"] = 70,
      ["maxPoints"] = 100,
      ["scale"] = scaleJson.DeepClone(),
    });

    var sListSpoof = await svc.ListAsync(s1Sess, userId: "s2");
    var sListAdmin = await svc.ListAsync(adminSess, userId: "s2");

    var g1Id = sG1.Body!["id"]!.ToString();
    var g2Id = sG2.Body!["id"]!.ToString();
    var g4Id = sG4.Body!["id"]!.ToString();

    var sReadOther = await svc.ReadAsync(s1Sess, g4Id);
    var sReadOwn = await svc.ReadAsync(s1Sess, g1Id);

    var sAvg = await svc.CourseAverageHandlerAsync(s1Sess, "e1");
    var sAvgRaw = await svc.CourseAverageHandlerAsync(s1Sess, "e1", rawScale: true);
    var sAvgOther = await svc.CourseAverageHandlerAsync(s2Sess, "e1");
    var sAvgMiss = await svc.CourseAverageHandlerAsync(adminSess, "missing");

    var sGpa = await svc.GpaHandlerAsync(s1Sess, "s1");
    var sGpaOther = await svc.GpaHandlerAsync(s2Sess, "s1");

    var sTr = await svc.TranscriptHandlerAsync(s1Sess, "s1");
    var sTrRaw = await svc.TranscriptHandlerAsync(s1Sess, "s1", rawScale: true);

    var sUpdStu = await svc.UpdateAsync(s1Sess, g2Id, new JsonObject { ["scorePoints"] = 100 });
    var sUpdBad = await svc.UpdateAsync(adminSess, g2Id, new JsonObject { ["scorePoints"] = 150 });
    var sUpdOk = await svc.UpdateAsync(adminSess, g2Id, new JsonObject
    {
      ["scorePoints"] = 100,
      ["scale"] = scaleJson.DeepClone(),
    });
    var avgAfter = await svc.GetCourseAverageAsync("e1", GradeResourceService.DefaultGradeScale);

    var sDelStu = await svc.DeleteAsync(s2Sess, g4Id);
    var sDelOk = await svc.DeleteAsync(adminSess, g4Id);
    var sDelMiss = await svc.DeleteAsync(adminSess, g4Id);

    var pct1 = GradeResourceService.ToPercent(85, 100);
    var pct2 = GradeResourceService.ToPercent(10, 0);

    var actual = new JsonObject
    {
      ["scaleChecks"] = new JsonArray(
        pct1.HasValue ? JsonValue.Create((long)pct1.Value) : null,
        pct2.HasValue ? JsonValue.Create(pct2.Value) : null,
        GradeResourceService.ResolveLetter(93, GradeResourceService.DefaultGradeScale),
        GradeResourceService.ResolveLetter(92.9, GradeResourceService.DefaultGradeScale),
        GradeResourceService.ResolveLetter(59, GradeResourceService.DefaultGradeScale)),
      ["statuses"] = new JsonArray(
        s0.Status, sStuPost.Status, sNoFk.Status, sBadMax.Status, sOutRange.Status,
        sG1.Status, sG2.Status, sDup.Status, sBadEnr.Status, sG3.Status, sG4.Status,
        sReadOther.Status, sReadOwn.Status, sAvgOther.Status, sAvgMiss.Status,
        sGpaOther.Status, sUpdStu.Status, sUpdBad.Status, sUpdOk.Status,
        sDelStu.Status, sDelOk.Status, sDelMiss.Status),
      ["errorKeys"] = new JsonArray(
        s0.ErrorKey, sStuPost.ErrorKey, sNoFk.ErrorKey, sBadMax.ErrorKey,
        sOutRange.ErrorKey, sDup.ErrorKey, sBadEnr.ErrorKey,
        sReadOther.ErrorKey, sAvgMiss.ErrorKey, sUpdBad.ErrorKey, sDelMiss.ErrorKey),
      ["g1Letter"] = sG1.Body["letter"]?.DeepClone(),
      ["g2Letter"] = sG2.Body["letter"]?.DeepClone(),
      ["listCounts"] = new JsonArray(
        sListSpoof.Body!["data"]!.AsArray().Count,
        sListAdmin.Body!["data"]!.AsArray().Count),
      ["courseAvg"] = sAvg.Body!.DeepClone(),
      ["courseAvgRawLetter"] = sAvgRaw.Body!["letter"]?.DeepClone(),
      ["gpa"] = sGpa.Body!.DeepClone(),
      ["transcript"] = sTr.Body!.DeepClone(),
      ["transcriptRawGpa"] = sTrRaw.Body!["gpa"]?.DeepClone(),
      ["updatedLetter"] = sUpdOk.Body!["letter"]?.DeepClone(),
      ["avgAfterPercent"] = avgAfter!["averagePercent"]!.DeepClone(),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task InventoryResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "inventory"))!.AsObject();
    var (db, _) = NewDb();
    var svc = new InventoryResourceService(db);

    var adminSess = new ResourceSession(UserId: "adm1", Permissions: ["inventory:manage"]);
    var u1Sess = new ResourceSession(UserId: "u1");
    var u2Sess = new ResourceSession(UserId: "u2");

    var sUnauth = await svc.GetStockAsync(null, "p1");
    var sNonAdm = await svc.UpdateStockAsync(u1Sess, "p1", new JsonObject { ["type"] = "set", ["quantity"] = 10 });
    var sBulkNonAdm = await svc.BulkUpdateAsync(u1Sess, new JsonObject { ["adjustments"] = new JsonArray() });
    var sBadType = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["type"] = "bogus", ["quantity"] = 5 });
    var sNeg = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["type"] = "set", ["quantity"] = -1 });

    var sSet = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["type"] = "set", ["quantity"] = 20, ["reason"] = "init" });
    var sAdd = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["type"] = "add", ["quantity"] = 5, ["reason"] = "restock" });
    var sVar = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["variantId"] = "v1", ["type"] = "set", ["quantity"] = 8 });

    var sResBadQty = await svc.ReserveAsync(u1Sess, "p1", new JsonObject { ["quantity"] = 0, ["orderId"] = "o1" });
    var sResNoOrd = await svc.ReserveAsync(u1Sess, "p1", new JsonObject { ["quantity"] = 1 });
    var sResMiss = await svc.ReserveAsync(u1Sess, "nope", new JsonObject { ["quantity"] = 1, ["orderId"] = "o1" });

    var sRes1 = await svc.ReserveAsync(u1Sess, "p1", new JsonObject { ["quantity"] = 10, ["orderId"] = "ord-1" });
    var sResTooMany = await svc.ReserveAsync(u2Sess, "p1", new JsonObject { ["quantity"] = 20, ["orderId"] = "ord-2" });
    var sRes2 = await svc.ReserveAsync(u2Sess, "p1", new JsonObject { ["quantity"] = 5, ["orderId"] = "ord-2" });

    var sSetBelow = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["type"] = "set", ["quantity"] = 10 });
    var sRemBelow = await svc.UpdateStockAsync(adminSess, "p1", new JsonObject { ["type"] = "remove", ["quantity"] = 12 });

    var res1Id = sRes1.Body!["id"]!.ToString();
    var res2Id = sRes2.Body!["id"]!.ToString();

    var sConfOther = await svc.ConfirmAsync(u2Sess, res1Id);
    var sConfOk = await svc.ConfirmAsync(u1Sess, res1Id);
    var sRelAdmin = await svc.ReleaseAsync(adminSess, res2Id);
    var sRelMiss = await svc.ReleaseAsync(adminSess, res2Id);

    var sStockAfter = await svc.GetStockAsync(u1Sess, "p1");

    var sBulk = await svc.BulkUpdateAsync(adminSess, new JsonObject
    {
      ["adjustments"] = new JsonArray
      {
        new JsonObject { ["productId"] = "p2", ["type"] = "set", ["quantity"] = 5 },
        new JsonObject { ["productId"] = "p3", ["type"] = "set", ["quantity"] = -1 },
        new JsonObject { ["productId"] = "p1", ["type"] = "remove", ["quantity"] = 20 },
      },
    });

    var sAlertsDef = await svc.GetAlertsAsync(u1Sess);
    var sAlertsCustom = await svc.GetAlertsAsync(u1Sess, customThreshold: 15);
    var sMov = await svc.GetMovementsAsync(u1Sess, "p1");

    var bulkErrors = new JsonArray();
    foreach (var r in sBulk.Body!["results"]!.AsArray().OfType<JsonObject>())
      bulkErrors.Add(r["error"]?.DeepClone());

    var movSummary = new JsonArray();
    foreach (var m in sMov.Body!["data"]!.AsArray().OfType<JsonObject>())
      movSummary.Add(new JsonArray(m["type"]!.ToString(), m["quantity"]!.DeepClone()));

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(
        sUnauth.Status, sNonAdm.Status, sBulkNonAdm.Status, sBadType.Status, sNeg.Status,
        sSet.Status, sAdd.Status, sVar.Status, sResBadQty.Status, sResNoOrd.Status,
        sResMiss.Status, sRes1.Status, sResTooMany.Status, sRes2.Status,
        sSetBelow.Status, sRemBelow.Status, sConfOther.Status, sConfOk.Status,
        sRelAdmin.Status, sRelMiss.Status, sBulk.Status),
      ["errorKeys"] = new JsonArray(
        sUnauth.ErrorKey, sNonAdm.ErrorKey, sBulkNonAdm.ErrorKey, sBadType.ErrorKey,
        sNeg.ErrorKey, sResBadQty.ErrorKey, sResNoOrd.ErrorKey, sResMiss.ErrorKey,
        sResTooMany.ErrorKey, sSetBelow.ErrorKey, sRemBelow.ErrorKey,
        sConfOther.ErrorKey, sRelMiss.ErrorKey),
      ["stockInit"] = sSet.Body!.DeepClone(),
      ["stockAdded"] = sAdd.Body!.DeepClone(),
      ["stockVar"] = sVar.Body!.DeepClone(),
      ["stockAfterSettle"] = sStockAfter.Body!.DeepClone(),
      ["bulkSummary"] = new JsonObject
      {
        ["total"] = sBulk.Body["total"]!.DeepClone(),
        ["succeeded"] = sBulk.Body["succeeded"]!.DeepClone(),
        ["failed"] = sBulk.Body["failed"]!.DeepClone(),
        ["errors"] = bulkErrors,
      },
      ["alertsDefCount"] = sAlertsDef.Body!.AsArray().Count,
      ["alertsCustomCount"] = sAlertsCustom.Body!.AsArray().Count,
      ["movementsTotal"] = sMov.Body["total"]!.DeepClone(),
      ["movementSummary"] = movSummary,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task MessageResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "message"))!.AsObject();
    var (db, _) = NewDb();
    var rt = new RecordingRealtime();
    var svc = new MessageResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)), rt);

    var (ca, cb) = MessageResourceService.CanonicaliseParticipants("u2", "u1");
    var sSelf = await svc.CreateThreadHandlerAsync("u1", new JsonObject { ["participantId"] = "u1" });
    var sTh1 = await svc.CreateThreadHandlerAsync("u2", new JsonObject { ["participantId"] = "u1" });
    var sTh1Again = await svc.CreateThreadHandlerAsync("u1", new JsonObject { ["participantId"] = "u2" });
    var th1 = sTh1.Body!.AsObject();
    var th1Id = th1["id"]!.ToString();

    var sReadNon = await svc.ReadThreadHandlerAsync("u3", th1Id);
    var sReadMiss = await svc.ReadThreadHandlerAsync("u1", "00000000-0000-4000-8000-999999999999");

    var sSendBlank = await svc.SendMessageHandlerAsync("u1", th1Id, new JsonObject { ["body"] = "   " });
    var sSendNon = await svc.SendMessageHandlerAsync("u3", th1Id, new JsonObject { ["body"] = "hi" });

    var sM1 = await svc.SendMessageHandlerAsync("u1", th1Id, new JsonObject
    {
      ["body"] = "Hello B",
      ["attachments"] = new JsonArray { new JsonObject { ["url"] = "https://example.com/a.png", ["mime"] = "image/png" } },
    });
    var sM2 = await svc.SendMessageHandlerAsync("u1", th1Id, new JsonObject { ["body"] = "Second msg" });
    var sM3 = await svc.SendMessageHandlerAsync("u2", th1Id, new JsonObject { ["body"] = "Reply" });
    Assert.Equal(201, sM3.Status);

    var sUnr1 = await svc.UnreadCountHandlerAsync("u1");
    var sUnr2 = await svc.UnreadCountHandlerAsync("u2");

    var sMkNon = await svc.MarkReadHandlerAsync("u3", th1Id);
    var sMk2 = await svc.MarkReadHandlerAsync("u2", th1Id);
    var sUnr2After = await svc.UnreadCountHandlerAsync("u2");

    var m1Id = sM1.Body!["id"]!.ToString();
    var m2Id = sM2.Body!["id"]!.ToString();

    var sEditOther = await svc.EditMessageHandlerAsync("u2", m1Id, new JsonObject { ["body"] = "hack" });
    var sEditOk = await svc.EditMessageHandlerAsync("u1", m1Id, new JsonObject { ["body"] = "Hello B (edited)" });

    var sDelOther = await svc.DeleteMessageHandlerAsync("u2", m2Id);
    var sDelOk = await svc.DeleteMessageHandlerAsync("u1", m2Id);
    var sDelAgain = await svc.DeleteMessageHandlerAsync("u1", m2Id);
    var sEditDeleted = await svc.EditMessageHandlerAsync("u1", m2Id, new JsonObject { ["body"] = "revive" });

    var sListMsgs = await svc.ListMessagesHandlerAsync("u1", th1Id);
    var msgCount = await svc.CountMessagesAsync(th1Id);

    var th2 = await svc.GetOrCreateThreadAsync("u1", "u3");
    var th2Id = th2["id"]!.ToString();
    await svc.SendMessageAsync(th2Id, "u3", "Hi from u3");
    var sListTh = await svc.ListThreadsHandlerAsync("u1");

    var listedMsgs = sListMsgs.Body!["data"]!.AsArray().OfType<JsonObject>().ToList();
    var delMsg = listedMsgs.First(m => m["id"]!.ToString() == m2Id);

    var broadcastEvents = new JsonArray();
    foreach (var b in rt.Broadcasts)
    {
      var matchesRoom = b.RoomId == MessageResourceService.ThreadRoomId(th1Id)
        || b.RoomId == MessageResourceService.ThreadRoomId(th2Id);
      broadcastEvents.Add(new JsonArray(matchesRoom, b.Event, b.HasPayload));
    }

    var actual = new JsonObject
    {
      ["canon"] = new JsonArray(ca, cb),
      ["sameThreadId"] = th1Id == sTh1Again.Body!["id"]!.ToString(),
      ["participants"] = new JsonArray(th1["participantAId"]!.ToString(), th1["participantBId"]!.ToString()),
      ["statuses"] = new JsonArray(
        sSelf.Status, sTh1.Status, sReadNon.Status, sReadMiss.Status,
        sSendBlank.Status, sSendNon.Status, sM1.Status, sMkNon.Status,
        sMk2.Status, sEditOther.Status, sEditOk.Status, sDelOther.Status,
        sDelOk.Status, sDelAgain.Status, sEditDeleted.Status),
      ["errorKeys"] = new JsonArray(
        sSelf.ErrorKey, sReadNon.ErrorKey, sReadMiss.ErrorKey,
        sSendBlank.ErrorKey, sSendNon.ErrorKey, sMkNon.ErrorKey,
        sEditOther.ErrorKey, sDelOther.ErrorKey, sEditDeleted.ErrorKey),
      ["unreads"] = new JsonArray(
        sUnr1.Body!["unreadCount"]!.DeepClone(),
        sUnr2.Body!["unreadCount"]!.DeepClone(),
        sUnr2After.Body!["unreadCount"]!.DeepClone()),
      ["editedBody"] = sEditOk.Body!["body"]!.ToString(),
      ["editedHasTimestamp"] = sEditOk.Body["editedAt"] is not null,
      ["listedCount"] = listedMsgs.Count,
      ["msgCount"] = msgCount,
      ["deletedMsgShape"] = new JsonObject
      {
        ["body"] = delMsg["body"]!.ToString(),
        ["attCount"] = delMsg["attachments"]!.AsArray().Count,
        ["isDeleted"] = delMsg["deletedAt"] is not null,
      },
      ["threadsOrderedNewestFirst"] = sListTh.Body!["data"]![0]!["id"]!.ToString() == th2Id,
      ["threadCount"] = sListTh.Body["data"]!.AsArray().Count,
      ["broadcastEvents"] = broadcastEvents,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task OrderResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "order"))!.AsObject();
    var (db, store) = NewDb();
    var svc = new OrderResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));
    svc.SetMerchantAuthorizer(null);
    store.MissingTables.Add("products");

    var s0 = await svc.CreateAsync(null, new JsonObject());
    var sEmpty = await svc.CreateAsync("u1", new JsonObject { ["items"] = new JsonArray() });
    var sBadItem = await svc.CreateAsync("u1", new JsonObject
    {
      ["items"] = new JsonArray { new JsonObject { ["productId"] = "p1", ["name"] = "X", ["price"] = -5, ["quantity"] = 1 } },
    });
    var sBadAmt = await svc.CreateAsync("u1", new JsonObject
    {
      ["items"] = new JsonArray { new JsonObject { ["productId"] = "p1", ["name"] = "X", ["price"] = 10, ["quantity"] = 1 } },
      ["discount"] = -1,
    });

    var sO1 = await svc.CreateAsync("u1", new JsonObject
    {
      ["items"] = new JsonArray
      {
        new JsonObject { ["productId"] = "p1", ["name"] = "Widget", ["price"] = 10.5, ["quantity"] = 2 },
        new JsonObject { ["productId"] = "p2", ["name"] = "Gadget", ["price"] = 5.25, ["quantity"] = 1 },
      },
      ["discount"] = 2,
      ["tax"] = 1.5,
      ["shipping"] = 3,
      ["notes"] = "Leave at door",
    });
    var o1 = sO1.Body!.AsObject();
    var o1Id = o1["id"]!.ToString();

    store.MissingTables.Remove("products");
    await db.Create("products", new JsonObject { ["id"] = "cat1", ["name"] = "Coat", ["price"] = 25, ["deletedAt"] = null });
    await db.Create("products", new JsonObject { ["id"] = "cat2", ["name"] = "Shoes", ["price"] = 40, ["deletedAt"] = null });
    await db.Create("products", new JsonObject { ["id"] = "del1", ["name"] = "Retired", ["price"] = 10, ["deletedAt"] = "2026-01-01T00:00:00.000Z" });
    await db.Create("product_variants", new JsonObject { ["id"] = "v1", ["productId"] = "cat2", ["name"] = "Size 10", ["price"] = 35 });

    var sO2 = await svc.CreateAsync("u1", new JsonObject
    {
      ["items"] = new JsonArray
      {
        new JsonObject { ["productId"] = "cat1", ["name"] = "Coat", ["price"] = 0.01, ["quantity"] = 2 },
        new JsonObject { ["productId"] = "cat2", ["variantId"] = "v1", ["name"] = "Shoes 10", ["price"] = 0.01, ["quantity"] = 1 },
      },
    });
    var o2 = sO2.Body!.AsObject();
    var o2Id = o2["id"]!.ToString();

    var sDelProd = await svc.CreateAsync("u1", new JsonObject
    {
      ["items"] = new JsonArray { new JsonObject { ["productId"] = "del1", ["name"] = "Retired", ["price"] = 10, ["quantity"] = 1 } },
    });
    var sUnkProd = await svc.CreateAsync("u1", new JsonObject
    {
      ["items"] = new JsonArray { new JsonObject { ["productId"] = "nope", ["name"] = "Unknown", ["price"] = 10, ["quantity"] = 1 } },
    });

    var sNoAuthz = await svc.UpdateStatusAsync("u1", o1Id, new JsonObject { ["status"] = "confirmed" });
    var sOtherRead = await svc.ReadAsync("u2", o1Id);
    var sOtherCancel = await svc.CancelAsync("u2", o1Id);

    var sBuyerCancel = await svc.CancelAsync("u1", o1Id, new JsonObject { ["reason"] = "oops" });
    var sCancelAgain = await svc.CancelAsync("u1", o1Id);

    svc.SetMerchantAuthorizer((_, uid) => ValueTask.FromResult(uid == "merchant-1"));

    var sBadSt = await svc.UpdateStatusAsync("merchant-1", o2Id, new JsonObject { ["status"] = "bogus" });
    var sJump = await svc.UpdateStatusAsync("merchant-1", o2Id, new JsonObject { ["status"] = "shipped" });
    var sRefEarly = await svc.RefundAsync("merchant-1", o2Id, new JsonObject { ["amount"] = 10 });

    var stepStatuses = new List<int>();
    foreach (var st in new[] { "confirmed", "processing", "shipped", "delivered" })
    {
      var step = await svc.UpdateStatusAsync("merchant-1", o2Id, new JsonObject { ["status"] = st });
      stepStatuses.Add(step.Status);
    }

    var sCancelDeliv = await svc.CancelAsync("merchant-1", o2Id);
    var sRefTooBig = await svc.RefundAsync("merchant-1", o2Id, new JsonObject { ["amount"] = 999 });
    var sRefOk = await svc.RefundAsync("merchant-1", o2Id, new JsonObject { ["amount"] = 30, ["reason"] = "damaged" });
    var sRefAgain = await svc.RefundAsync("merchant-1", o2Id, new JsonObject { ["amount"] = 5 });

    var sHist = await svc.GetHistoryAsync("u1", o2Id);
    var sListAll = await svc.ListAsync("u1");
    var sListRef = await svc.ListAsync("u1", status: "refunded");

    var statuses = new JsonArray(
      s0.Status, sEmpty.Status, sBadItem.Status, sBadAmt.Status,
      sO1.Status, sO2.Status, sDelProd.Status, sUnkProd.Status,
      sNoAuthz.Status, sOtherRead.Status, sOtherCancel.Status,
      sBuyerCancel.Status, sCancelAgain.Status, sBadSt.Status, sJump.Status,
      sRefEarly.Status);
    foreach (var st in stepStatuses) statuses.Add(st);
    statuses.Add(sCancelDeliv.Status);
    statuses.Add(sRefTooBig.Status);
    statuses.Add(sRefOk.Status);
    statuses.Add(sRefAgain.Status);

    var o1ItemIds = new JsonArray();
    foreach (var it in o1["items"]!.AsArray().OfType<JsonObject>()) o1ItemIds.Add(it["productId"]!.ToString());

    var o2Repriced = new JsonArray();
    foreach (var it in o2["items"]!.AsArray().OfType<JsonObject>()) o2Repriced.Add(it["price"]!.DeepClone());

    var histArr = sHist.Body!.AsArray().OfType<JsonObject>().ToList();
    var histStatuses = new JsonArray();
    foreach (var ev in histArr) histStatuses.Add(ev["status"]!.ToString());

    var actual = new JsonObject
    {
      ["statuses"] = statuses,
      ["errorKeys"] = new JsonArray(
        s0.ErrorKey, sEmpty.ErrorKey, sBadItem.ErrorKey, sBadAmt.ErrorKey,
        sDelProd.ErrorKey, sUnkProd.ErrorKey, sNoAuthz.ErrorKey,
        sOtherRead.ErrorKey, sOtherCancel.ErrorKey, sCancelAgain.ErrorKey,
        sBadSt.ErrorKey, sJump.ErrorKey, sRefEarly.ErrorKey,
        sCancelDeliv.ErrorKey, sRefTooBig.ErrorKey, sRefAgain.ErrorKey),
      ["o1Totals"] = new JsonArray(
        o1["subtotal"]!.DeepClone(),
        o1["discount"]!.DeepClone(),
        o1["tax"]!.DeepClone(),
        o1["shipping"]!.DeepClone(),
        o1["total"]!.DeepClone()),
      ["o1ItemIds"] = o1ItemIds,
      ["o2Repriced"] = o2Repriced,
      ["o2Totals"] = new JsonArray(o2["subtotal"]!.DeepClone(), o2["total"]!.DeepClone()),
      ["refundResult"] = new JsonObject
      {
        ["amount"] = sRefOk.Body!["amount"]!.DeepClone(),
        ["status"] = sRefOk.Body["status"]!.ToString(),
      },
      ["historyStatuses"] = histStatuses,
      ["lastEventMeta"] = histArr[^1]["metadata"]!.DeepClone(),
      ["listTotals"] = new JsonArray(sListAll.Body!["total"]!.DeepClone(), sListRef.Body!["total"]!.DeepClone()),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task PropertyResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("resources-wave-a.mjs", "property"))!.AsObject();
    var (db, _) = NewDb();
    var svc = new PropertyResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var s0 = await svc.CreateAsync(null, new JsonObject());
    var sNoName = await svc.CreateAsync("u1", new JsonObject { ["name"] = "  " });
    var sBadAddr = await svc.CreateAsync("u1", new JsonObject
    {
      ["name"] = "Villa",
      ["addressLine1"] = "1 St",
      ["city"] = "Austin",
      ["countryCode"] = "USA",
    });
    var sBadLat = await svc.CreateAsync("u1", new JsonObject
    {
      ["name"] = "Villa",
      ["addressLine1"] = "1 St",
      ["city"] = "Austin",
      ["countryCode"] = "us",
      ["latitude"] = 95,
    });
    var sBadSlug = await svc.CreateAsync("u1", new JsonObject
    {
      ["name"] = "!!!",
      ["addressLine1"] = "1 St",
      ["city"] = "Austin",
      ["countryCode"] = "us",
    });

    var sP1 = await svc.CreateAsync("u1", new JsonObject
    {
      ["name"] = "Sunset Villa",
      ["addressLine1"] = "100 Main St",
      ["city"] = "Denver",
      ["countryCode"] = "us",
    });
    var p1 = sP1.Body!.AsObject();
    var p1Id = p1["id"]!.ToString();

    var sP2 = await svc.CreateAsync("u1", new JsonObject
    {
      ["name"] = "Sunset Villa",
      ["type"] = "house",
      ["status"] = "active",
      ["addressLine1"] = "200 Oak Ave",
      ["city"] = "Austin",
      ["countryCode"] = "us",
    });
    var p2 = sP2.Body!.AsObject();
    var p2Id = p2["id"]!.ToString();

    var sDraftAnon = await svc.ReadAsync(null, p1Id);
    var sDraftOther = await svc.ReadAsync("u2", p1Id);
    var sDraftOwner = await svc.ReadAsync("u1", p1Id);

    var sListAnonDraft = await svc.ListAsync(null, status: "draft");
    var sListU2Draft = await svc.ListAsync("u2", status: "draft");
    var sListU1Draft = await svc.ListAsync("u1", status: "draft");
    var sListHouse = await svc.ListAsync(null, type: "house", city: "Austin");

    var sUpdOther = await svc.UpdateAsync("u2", p1Id, new JsonObject { ["status"] = "active" });
    var sUpdOk = await svc.UpdateAsync("u1", p1Id, new JsonObject { ["status"] = "active", ["countryCode"] = "ca" });

    var sUnitOther = await svc.CreateUnitAsync("u2", p1Id, new JsonObject { ["name"] = "101" });
    var sUnitNoName = await svc.CreateUnitAsync("u1", p1Id, new JsonObject { ["name"] = "" });
    var sUnitBadBed = await svc.CreateUnitAsync("u1", p1Id, new JsonObject { ["name"] = "101", ["bedrooms"] = -1 });
    var sUnit1 = await svc.CreateUnitAsync("u1", p1Id, new JsonObject
    {
      ["name"] = "101",
      ["floor"] = 1,
      ["bedrooms"] = 2,
      ["bathrooms"] = 1,
      ["maxOccupancy"] = 4,
      ["areaSquareMetres"] = 75.5,
    });
    var sUnit2 = await svc.CreateUnitAsync("u1", p1Id, new JsonObject { ["name"] = "102" });
    var sP1AfterUnits = await svc.ReadAsync(null, p1Id);

    await svc.CreatePhotoAsync("u1", p1Id, new JsonObject { ["url"] = "https://example.com/2.jpg", ["position"] = 2 });
    await svc.CreatePhotoAsync("u1", p1Id, new JsonObject { ["url"] = "https://example.com/0.jpg", ["position"] = 0 });
    var sListPh = await svc.ListPhotosAsync(null, p1Id);

    var sAm1 = await svc.CreateAmenityAsync("u1", p1Id, new JsonObject { ["code"] = " Pool ", ["label"] = "Swimming Pool" });
    var sAmDup = await svc.CreateAmenityAsync("u1", p1Id, new JsonObject { ["code"] = "POOL", ["label"] = "Dup" });
    var sAm2 = await svc.CreateAmenityAsync("u1", p1Id, new JsonObject { ["code"] = "gym", ["label"] = "Gym" });
    var sListAm = await svc.ListAmenitiesAsync(null, p1Id);

    var sDelOther = await svc.DeleteAsync("u2", p2Id);
    var sDelOk = await svc.DeleteAsync("u1", p2Id);
    var sReadDeleted = await svc.ReadAsync("u1", p2Id);
    var sUnitsDeleted = await svc.ListUnitsAsync("u1", p2Id);
    var sListFinal = await svc.ListAsync();

    var photoPositions = new JsonArray();
    foreach (var ph in sListPh.Body!.AsArray().OfType<JsonObject>()) photoPositions.Add(ph["position"]!.DeepClone());

    var amenityCodes = new JsonArray();
    foreach (var am in sListAm.Body!.AsArray().OfType<JsonObject>()) amenityCodes.Add(am["code"]!.ToString());

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(
        s0.Status, sNoName.Status, sBadAddr.Status, sBadLat.Status, sBadSlug.Status,
        sP1.Status, sP2.Status, sDraftAnon.Status, sDraftOther.Status, sDraftOwner.Status,
        sUpdOther.Status, sUpdOk.Status, sUnitOther.Status, sUnitNoName.Status,
        sUnitBadBed.Status, sUnit1.Status, sUnit2.Status, sAm1.Status, sAmDup.Status,
        sAm2.Status, sDelOther.Status, sDelOk.Status, sReadDeleted.Status, sUnitsDeleted.Status),
      ["errorKeys"] = new JsonArray(
        s0.ErrorKey, sNoName.ErrorKey, sBadAddr.ErrorKey, sBadLat.ErrorKey,
        sBadSlug.ErrorKey, sDraftAnon.ErrorKey, sUpdOther.ErrorKey,
        sUnitNoName.ErrorKey, sUnitBadBed.ErrorKey, sAmDup.ErrorKey, sReadDeleted.ErrorKey),
      ["slugs"] = new JsonArray(p1["slug"]!.ToString(), p2["slug"]!.ToString()),
      ["p1Defaults"] = new JsonArray(
        p1["type"]!.ToString(),
        p1["status"]!.ToString(),
        p1["countryCode"]!.ToString(),
        p1["unitCount"]!.DeepClone()),
      ["p1Updated"] = new JsonArray(sUpdOk.Body!["status"]!.ToString(), sUpdOk.Body["countryCode"]!.ToString()),
      ["p1UnitCountAfter"] = sP1AfterUnits.Body!["unitCount"]!.DeepClone(),
      ["listCounts"] = new JsonArray(
        sListAnonDraft.Body!["data"]!.AsArray().Count,
        sListU2Draft.Body!["data"]!.AsArray().Count,
        sListU1Draft.Body!["data"]!.AsArray().Count,
        sListHouse.Body!["data"]!.AsArray().Count,
        sListFinal.Body!["data"]!.AsArray().Count),
      ["photoPositions"] = photoPositions,
      ["amenityCodes"] = amenityCodes,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }
}
