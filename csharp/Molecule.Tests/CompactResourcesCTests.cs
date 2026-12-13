using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

internal sealed class InMemoryDataStore : IDataStore
{
  readonly Dictionary<string, List<JsonObject>> tables = new(StringComparer.Ordinal);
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

  static bool NodeEquals(JsonNode? a, JsonElement b)
  {
    if (a is null) return b.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined;
    if (b.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined) return false;
    if (b.ValueKind is JsonValueKind.True or JsonValueKind.False)
      return a is JsonValue jv && jv.TryGetValue<bool>(out var ab) && ab == b.GetBoolean();
    if (b.ValueKind == JsonValueKind.Number && a is JsonValue jn)
    {
      if (jn.TryGetValue<double>(out var ad)) return Math.Abs(ad - b.GetDouble()) < 1e-9;
    }
    return string.Equals(a.ToString(), b.ValueKind == JsonValueKind.String ? b.GetString() : b.GetRawText(), StringComparison.Ordinal);
  }

  static int CompareNode(JsonNode? a, JsonNode? b)
  {
    if (a is null && b is null) return 0;
    if (a is null) return -1;
    if (b is null) return 1;
    if (a is JsonValue av && b is JsonValue bv)
    {
      if (av.TryGetValue<bool>(out var ab) && bv.TryGetValue<bool>(out var bb))
        return ab.CompareTo(bb);
      if (av.TryGetValue<double>(out var ad) && bv.TryGetValue<double>(out var bd))
        return ad.CompareTo(bd);
    }
    return string.CompareOrdinal(a.ToString(), b.ToString());
  }

  static bool Matches(JsonObject row, JsonElement where)
  {
    if (where.ValueKind != JsonValueKind.Array) return true;
    foreach (var cond in where.EnumerateArray())
    {
      var field = cond.GetProperty("field").GetString()!;
      var op = cond.GetProperty("operator").GetString()!;
      var actual = row.TryGetPropertyValue(field, out var v) ? v : null;
      var hasVal = cond.TryGetProperty("value", out var expected);
      var ok = op switch
      {
        "=" => hasVal && NodeEquals(actual, expected),
        "!=" => !hasVal || !NodeEquals(actual, expected),
        ">" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expected.ValueKind == JsonValueKind.String ? expected.GetString() ?? "" : expected.GetRawText()) > 0,
        ">=" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expected.ValueKind == JsonValueKind.String ? expected.GetString() ?? "" : expected.GetRawText()) >= 0,
        "<" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expected.ValueKind == JsonValueKind.String ? expected.GetString() ?? "" : expected.GetRawText()) < 0,
        "<=" => hasVal && string.CompareOrdinal(actual?.ToString() ?? "", expected.ValueKind == JsonValueKind.String ? expected.GetString() ?? "" : expected.GetRawText()) <= 0,
        "in" => hasVal && expected.ValueKind == JsonValueKind.Array && expected.EnumerateArray().Any(e => NodeEquals(actual, e)),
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
    var key = id.ToString();
    var found = Rows(table).FirstOrDefault(r => r["id"]?.ToString() == key);
    return Task.FromResult(found?.DeepClone().AsObject());
  }

  public Task<JsonObject?> FindOne(string table, JsonElement where)
  {
    var found = Rows(table).FirstOrDefault(r => Matches(r, where));
    return Task.FromResult(found?.DeepClone().AsObject());
  }

  public Task<JsonArray> FindMany(string table, JsonElement options)
  {
    IEnumerable<JsonObject> q = Rows(table);
    if (options.ValueKind == JsonValueKind.Object)
    {
      if (options.TryGetProperty("where", out var w) && w.ValueKind == JsonValueKind.Array)
        q = q.Where(r => Matches(r, w));
      if (options.TryGetProperty("orderBy", out var ob) && ob.ValueKind == JsonValueKind.Array)
      {
        var specs = ob.EnumerateArray().Select(o => (
          Field: o.GetProperty("field").GetString()!,
          Desc: o.TryGetProperty("direction", out var d) && d.GetString() == "desc")).ToArray();
        if (specs.Length > 0)
        {
          var list = q.ToList();
          list.Sort((a, b) =>
          {
            foreach (var (field, desc) in specs)
            {
              var cmp = CompareNode(a.TryGetPropertyValue(field, out var av) ? av : null, b.TryGetPropertyValue(field, out var bv) ? bv : null);
              if (cmp != 0) return desc ? -cmp : cmp;
            }
            return 0;
          });
          q = list;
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

  public Task<long> Count(string table, JsonElement where)
  {
    long n = where.ValueKind == JsonValueKind.Array
      ? Rows(table).Count(r => Matches(r, where))
      : Rows(table).Count;
    return Task.FromResult(n);
  }

  public Task<MutationResult> Create(string table, JsonObject data)
  {
    tickMs += 1000;
    var now = DateTimeOffset.FromUnixTimeMilliseconds(tickMs).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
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

public sealed class CompactResourcesCTests
{
  internal static DatabaseApi CreateMemDb()
  {
    var db = new DatabaseApi(new Bonds([]));
    db.SetStore(new InMemoryDataStore());
    return db;
  }

  sealed class FakeRailProvider : IPaymentMethodRailProvider
  {
    public List<string> Detached { get; } = [];

    public Task<JsonObject> CreateSetupIntentAsync(string? customerId, string idempotencyKey, JsonObject metadata) =>
      Task.FromResult(new JsonObject
      {
        ["id"] = "seti_1",
        ["clientSecret"] = "seti_sec_1",
        ["customerId"] = customerId ?? "cus_1",
      });

    public Task<JsonObject?> GetPaymentMethodAsync(string providerPaymentMethodId) =>
      Task.FromResult<JsonObject?>(providerPaymentMethodId switch
      {
        "pm_1" => new JsonObject { ["id"] = "pm_1", ["customerId"] = "cus_1", ["brand"] = "visa", ["last4"] = "4242", ["expMonth"] = 12, ["expYear"] = 2030 },
        "pm_2" => new JsonObject { ["id"] = "pm_2", ["customerId"] = "cus_1", ["brand"] = "mastercard", ["last4"] = "5555", ["expMonth"] = 6, ["expYear"] = 2029 },
        _ => null,
      });

    public Task<bool> DetachPaymentMethodAsync(string providerPaymentMethodId)
    {
      Detached.Add(providerPaymentMethodId);
      return Task.FromResult(true);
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

  [Fact]
  public async Task ActivityFeedResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "activity-feed"))!.AsObject();
    var db = CreateMemDb();
    var svc = new ActivityFeedResourceService(db, new SteppingClock(new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)));

    var a1 = await svc.LogActivityAsync("u1", "created", "post", "p1", new JsonObject { ["k"] = 1 });
    var a2 = await svc.LogActivityAsync("u2", "updated", "post", "p1");
    var a3 = await svc.LogActivityAsync("u1", "created", "order", "o1");
    var unseen0 = await svc.GetUnseenCountAsync("u9");
    await svc.MarkSeenAsync("u9", a1["id"]!.ToString());
    var unseen1 = await svc.GetUnseenCountAsync("u9");
    await svc.MarkSeenAsync("u9", a3["id"]!.ToString());
    var unseen2 = await svc.GetUnseenCountAsync("u9");
    var feed = await svc.GetFeedAsync("u9", resourceType: "post");
    var timeline = await svc.GetTimelineAsync("post", "p1");

    var actual = new JsonObject
    {
      ["unseen"] = new JsonArray(unseen0, unseen1, unseen2),
      ["feedTotal"] = feed["total"]!.DeepClone(),
      ["timelineTotal"] = timeline["total"]!.DeepClone(),
      ["a2Actor"] = a2["actorId"]!.ToString(),
      ["validOk"] = ActivityFeedResourceService.IsValidCreateActivity(new JsonObject { ["action"] = "x", ["resourceType"] = "post", ["resourceId"] = "1" }),
      ["validBad"] = ActivityFeedResourceService.IsValidCreateActivity(new JsonObject { ["action"] = "", ["resourceType"] = "post", ["resourceId"] = "1" }),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task AddressResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "address"))!.AsObject();
    var db = CreateMemDb();
    var svc = new AddressResourceService(db);

    var a1 = await svc.CreateAddressAsync(new JsonObject
    {
      ["userId"] = "u1",
      ["recipientName"] = "Alice",
      ["line1"] = "1 Main St",
      ["city"] = "Austin",
      ["postalCode"] = "78701",
      ["countryIso"] = "us",
      ["isDefaultShipping"] = true,
      ["isDefaultBilling"] = true,
    });
    var a2 = await svc.CreateAddressAsync(new JsonObject
    {
      ["userId"] = "u1",
      ["recipientName"] = "Alice Work",
      ["line1"] = "2 Oak Ave",
      ["city"] = "Austin",
      ["postalCode"] = "78702",
      ["countryIso"] = "ca",
      ["isDefaultShipping"] = true,
    });
    var a1After = await svc.GetAddressAsync("u1", a1["id"]!.ToString());
    var crossUser = await svc.GetAddressAsync("u2", a1["id"]!.ToString());
    var defShip = await svc.GetDefaultAddressAsync("u1", "shipping");
    var defBill = await svc.GetDefaultAddressAsync("u1", "billing");
    await svc.SetDefaultAsync("u1", a2["id"]!.ToString(), "billing");
    var defBill2 = await svc.GetDefaultAddressAsync("u1", "billing");
    var cnt1 = await svc.CountAddressesAsync("u1");
    var delCross = await svc.DeleteAddressAsync("u2", a1["id"]!.ToString());
    var delOk = await svc.DeleteAddressAsync("u1", a1["id"]!.ToString());
    var cnt2 = await svc.CountAddressesAsync("u1");

    var actual = new JsonObject
    {
      ["iso1"] = a1["countryIso"]!.ToString(),
      ["iso2"] = a2["countryIso"]!.ToString(),
      ["a1ShipCleared"] = a1After!["isDefaultShipping"]!.GetValue<bool>(),
      ["a1BillKept"] = a1After["isDefaultBilling"]!.GetValue<bool>(),
      ["crossUser"] = crossUser,
      ["defShipCity"] = defShip!["postalCode"]!.ToString(),
      ["defBillCity"] = defBill!["postalCode"]!.ToString(),
      ["defBill2City"] = defBill2!["postalCode"]!.ToString(),
      ["counts"] = new JsonArray(cnt1, cnt2),
      ["delCross"] = delCross,
      ["delOk"] = delOk,
      ["badIso"] = AddressResourceService.ValidateCreateAddress(new JsonObject
      {
        ["recipientName"] = "A",
        ["line1"] = "1",
        ["city"] = "C",
        ["postalCode"] = "1",
        ["countryIso"] = "USA",
      }),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task AiConversationResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "ai-conversation"))!.AsObject();
    var db = CreateMemDb();
    var svc = new AiConversationResourceService(db);

    static async IAsyncEnumerable<JsonObject> MockChat(JsonObject p)
    {
      var count = (p["messages"] as JsonArray)?.Count ?? 0;
      yield return new JsonObject { ["type"] = "text", ["content"] = $"echo:{count}" };
      yield return new JsonObject { ["type"] = "tool_use", ["id"] = "tc1", ["name"] = "read", ["input"] = new JsonObject { ["path"] = "a.txt" } };
      yield return new JsonObject { ["type"] = "done", ["usage"] = new JsonObject { ["inputTokens"] = 10, ["outputTokens"] = 5 } };
      await Task.CompletedTask;
    }

    var r0 = await svc.ChatAsync("proj1", new JsonObject(), MockChat);
    var r1 = await svc.ChatAsync("proj1", new JsonObject
    {
      ["message"] = "hello",
      ["attachments"] = new JsonArray
      {
        new JsonObject { ["mediaType"] = "image/png", ["data"] = "abc" },
        new JsonObject { ["mediaType"] = "application/pdf", ["data"] = "def", ["filename"] = "spec.pdf" },
        new JsonObject { ["mediaType"] = "text/plain", ["data"] = "ghi", ["filename"] = "note.txt" },
      },
    }, MockChat);
    var r2 = await svc.UpdateContextAsync("proj1", new JsonArray("bad"), provided: true);
    var r3 = await svc.UpdateContextAsync("proj1", new JsonObject { ["system"] = "Be helpful" }, provided: true);

    var eventTypes = new JsonArray();
    foreach (var ev in r1.SseEvents.OfType<JsonObject>()) eventTypes.Add(ev["type"]!.ToString());
    var msgs = r3.Data!["messages"]!.AsArray();

    var actual = new JsonObject
    {
      ["emptyStatus"] = r0.Status,
      ["emptyKey"] = r0.ErrorKey,
      ["eventTypes"] = eventTypes,
      ["badCtxStatus"] = r2.Status,
      ["badCtxKey"] = r2.ErrorKey,
      ["updSystem"] = r3.Data["aiContext"]!["system"]!.ToString(),
      ["msgCount"] = msgs.Count,
      ["assistantContent"] = msgs[1]!["content"]!.ToString(),
      ["toolCount"] = msgs[1]!["toolCalls"]!.AsArray().Count,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task PaymentMethodResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "payment-method"))!.AsObject();
    var db = CreateMemDb();
    var svc = new PaymentMethodResourceService(db);
    var rail = new FakeRailProvider();

    var intent = await svc.CreateSetupIntentAsync("u1", rail);
    var pm1 = await svc.AttachPaymentMethodAsync("u1", "pm_1", rail);
    var pm1Dup = await svc.AttachPaymentMethodAsync("u1", "pm_1", rail);
    var pm2 = await svc.AttachPaymentMethodAsync("u1", "pm_2", rail);
    var promoted = await svc.SetDefaultPaymentMethodAsync("u1", pm2["id"]!.ToString());
    var pm1After = await svc.GetPaymentMethodAsync(pm1["id"]!.ToString(), "u1");
    var crossGet = await svc.GetPaymentMethodAsync(pm1["id"]!.ToString(), "u2");
    var delCross = await svc.DeletePaymentMethodAsync(pm1["id"]!.ToString(), "u2", rail);
    var delOk = await svc.DeletePaymentMethodAsync(pm1["id"]!.ToString(), "u1", rail);
    var list = await svc.ListPaymentMethodsAsync("u1");

    var actual = new JsonObject
    {
      ["intentProvider"] = intent["provider"]!.ToString(),
      ["intentCustomer"] = intent["customerId"]!.ToString(),
      ["pm1Default"] = pm1["isDefault"]!.GetValue<bool>(),
      ["pm1DupSameId"] = pm1Dup["id"]!.ToString() == pm1["id"]!.ToString(),
      ["pm2InitDefault"] = pm2["isDefault"]!.GetValue<bool>(),
      ["promotedDefault"] = promoted!["isDefault"]!.GetValue<bool>(),
      ["pm1Cleared"] = pm1After!["isDefault"]!.GetValue<bool>(),
      ["crossGet"] = crossGet,
      ["delCross"] = delCross,
      ["delOk"] = delOk,
      ["detached"] = new JsonArray(rail.Detached.Select(x => JsonValue.Create(x)).ToArray()),
      ["remainingCount"] = list.Count,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task ReviewResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "review"))!.AsObject();
    var db = CreateMemDb();
    var svc = new ReviewResourceService(db);

    var r1 = await svc.CreateReviewAsync("product", "p1", "u1", 5, "Great", "Loved it");
    var r2 = await svc.CreateReviewAsync("product", "p1", "u2", 4, "Good", "Solid");
    var r3 = await svc.CreateReviewAsync("product", "p1", "u3", 2, "Meh", "Okay");
    var nonOwnerUpd = await svc.UpdateReviewAsync(r1["id"]!.ToString(), "u2", rating: 1);
    var ownerUpd = await svc.UpdateReviewAsync(r1["id"]!.ToString(), "u1", title: "Awesome");
    await svc.MarkHelpfulAsync(r1["id"]!.ToString(), "u2");
    await svc.MarkHelpfulAsync(r1["id"]!.ToString(), "u2");
    await svc.MarkHelpfulAsync(r1["id"]!.ToString(), "u3");
    var r1After = await svc.GetReviewByIdAsync(r1["id"]!.ToString());
    var stats = await svc.GetAverageRatingAsync("product", "p1");
    var delWrong = await svc.DeleteReviewAsync(r2["id"]!.ToString(), "u1");
    var delOk = await svc.DeleteReviewAsync(r3["id"]!.ToString(), "u3");
    var list = await svc.GetReviewsByResourceAsync("product", "p1");

    var actual = new JsonObject
    {
      ["nonOwnerUpd"] = nonOwnerUpd,
      ["ownerUpdTitle"] = ownerUpd!["title"]!.ToString(),
      ["helpful"] = ResourceJsonHelper.ReadInt(r1After!["helpful"]),
      ["stats"] = stats,
      ["delWrong"] = delWrong,
      ["delOk"] = delOk,
      ["remaining"] = list["total"]!.DeepClone(),
      ["badRating"] = ReviewResourceService.ValidateCreateReview(new JsonObject { ["rating"] = 6, ["title"] = "x", ["body"] = "y" }),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task ProductResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "product"))!.AsObject();
    var db = CreateMemDb();
    var svc = new ProductResourceService(db);

    var unauth = await svc.CreateProductAsync(null, false, new JsonObject { ["name"] = "Shirt", ["price"] = 1999 });
    var nonAdm = await svc.CreateProductAsync("u1", false, new JsonObject { ["name"] = "Shirt", ["price"] = 1999 });
    var badPrice = await svc.CreateProductAsync("a1", true, new JsonObject { ["name"] = "Shirt", ["price"] = -5 });
    var p1 = await svc.CreateProductAsync("a1", true, new JsonObject { ["name"] = "Blue Shirt", ["price"] = 1999, ["inventory"] = 10 });
    var p2 = await svc.CreateProductAsync("a1", true, new JsonObject { ["name"] = "Blue Shirt", ["price"] = 2499 });
    var v = await svc.CreateVariantAsync("a1", true, p1.Body!["id"]!.ToString(), new JsonObject { ["name"] = "Large", ["sku"] = "BS-L", ["price"] = 2099 });
    var upd = await svc.UpdateProductAsync("a1", true, p1.Body["id"]!.ToString(), new JsonObject { ["status"] = "active", ["price"] = 1799 });
    var del = await svc.DeleteProductAsync("a1", true, p2.Body!["id"]!.ToString());

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(unauth.Status, nonAdm.Status, badPrice.Status, p1.Status, p2.Status, v.Status, upd.Status, del.Status),
      ["slugs"] = new JsonArray(p1.Body["slug"]!.ToString(), p2.Body["slug"]!.ToString()),
      ["defaultCurrency"] = p1.Body["currency"]!.ToString(),
      ["defaultStatus"] = p1.Body["status"]!.ToString(),
      ["updatedStatus"] = upd.Body!["status"]!.ToString(),
      ["updatedPrice"] = ResourceJsonHelper.ReadLong(upd.Body["price"]),
      ["variantName"] = v.Body!["name"]!.ToString(),
      ["badPriceKey"] = badPrice.ErrorKey,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task RoomTypeResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "room-type"))!.AsObject();
    var db = CreateMemDb();
    var svc = new RoomTypeResourceService(db);

    var errFields = RoomTypeResourceService.ValidateCreateInput(new JsonObject { ["propertyId"] = "", ["name"] = "Suite", ["currency"] = "USD", ["capacity"] = 2, ["baseRateCents"] = 10000, ["totalUnits"] = 5 });
    var errCap = RoomTypeResourceService.ValidateCreateInput(new JsonObject { ["propertyId"] = "p1", ["name"] = "Suite", ["currency"] = "USD", ["capacity"] = 0, ["baseRateCents"] = 10000, ["totalUnits"] = 5 });
    var errRate = RoomTypeResourceService.ValidateCreateInput(new JsonObject { ["propertyId"] = "p1", ["name"] = "Suite", ["currency"] = "USD", ["capacity"] = 2, ["baseRateCents"] = -1, ["totalUnits"] = 5 });
    var errUnits = RoomTypeResourceService.ValidateCreateInput(new JsonObject { ["propertyId"] = "p1", ["name"] = "Suite", ["currency"] = "USD", ["capacity"] = 2, ["baseRateCents"] = 10000, ["totalUnits"] = -1 });
    var unauth = await svc.CreateRoomTypeAsync(null, false, new JsonObject());
    var nonAdm = await svc.CreateRoomTypeAsync("u1", false, new JsonObject());
    var cr = await svc.CreateRoomTypeAsync("a1", true, new JsonObject
    {
      ["propertyId"] = "prop1",
      ["name"] = "King Suite",
      ["capacity"] = 2,
      ["baseRateCents"] = 25000,
      ["currency"] = "USD",
      ["amenities"] = new JsonArray("wifi", "pool"),
      ["photos"] = new JsonArray("a.jpg"),
      ["totalUnits"] = 4,
      ["metadata"] = new JsonObject { ["floor"] = 3 },
    });
    var up = await svc.UpdateRoomTypeAsync("a1", true, cr.Body!["id"]!.ToString(), new JsonObject { ["baseRateCents"] = 27500, ["active"] = false });

    var actual = new JsonObject
    {
      ["validationErrors"] = new JsonArray(errFields, errCap, errRate, errUnits),
      ["statuses"] = new JsonArray(unauth.Status, nonAdm.Status, cr.Status, up.Status),
      ["amenities"] = cr.Body["amenities"]!.DeepClone(),
      ["floor"] = ResourceJsonHelper.ReadInt(cr.Body["metadata"]!["floor"]),
      ["updatedRate"] = ResourceJsonHelper.ReadLong(up.Body!["baseRateCents"]),
      ["updatedActive"] = up.Body["active"]!.GetValue<bool>(),
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }

  [Fact]
  public async Task TagResourceMatchesPublishedContract()
  {
    var expected = JsonNode.Parse(await Published.Run("compact-resources-c.mjs", "tag"))!.AsObject();
    var db = CreateMemDb();
    var svc = new TagResourceService(db);

    var nonAdm = await svc.CreateTagAsync("u1", false, new JsonObject { ["name"] = "News" });
    var t1 = await svc.CreateTagAsync("a1", true, new JsonObject { ["name"] = "Tech News", ["color"] = "#00f" });
    var t2 = await svc.CreateTagAsync("a1", true, new JsonObject { ["name"] = "Tech News" });
    var closed = await svc.AddTagAsync("u1", "posts", "p1", t1.Body!["id"]!.ToString());
    svc.Ownership.Register("posts", ctx => ValueTask.FromResult(ctx.ResourceId == "p1" && ctx.UserId == "u1"));
    var add1 = await svc.AddTagAsync("u1", "posts", "p1", t1.Body["id"]!.ToString());
    var addDup = await svc.AddTagAsync("u1", "posts", "p1", t1.Body["id"]!.ToString());
    var addOther = await svc.AddTagAsync("u2", "posts", "p1", t1.Body["id"]!.ToString());
    var remOk = await svc.RemoveTagAsync("u1", "posts", "p1", t1.Body["id"]!.ToString());
    var remMiss = await svc.RemoveTagAsync("u1", "posts", "p1", t1.Body["id"]!.ToString());

    var actual = new JsonObject
    {
      ["statuses"] = new JsonArray(nonAdm.Status, t1.Status, t2.Status, closed.Status, add1.Status, addDup.Status, addOther.Status, remOk.Status, remMiss.Status),
      ["slugs"] = new JsonArray(t1.Body["slug"]!.ToString(), t2.Body!["slug"]!.ToString()),
      ["remMissKey"] = remMiss.ErrorKey,
    };

    Assert.True(JsonNode.DeepEquals(expected, actual), $"Expected {expected.ToJsonString()}, got {actual.ToJsonString()}");
  }
}
