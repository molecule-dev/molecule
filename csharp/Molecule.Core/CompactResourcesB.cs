using System.Globalization;
using System.Numerics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;
using Molecule.Utilities;

namespace Molecule.Core;

// =========================================================================
// @molecule/api-resource-firmware
// =========================================================================

public sealed record RolloutCreateResult(bool Ok, string? Reason = null, JsonObject? Rollout = null, string[]? Targets = null);
public sealed record RolloutStatusResult(bool Ok, string? Reason = null);

public sealed class FirmwareResourceService(DatabaseApi database, TimeProvider? clock = null, IRealtime? realtime = null)
{
  public const string FirmwareTable = "firmware_versions";
  public const string RolloutTable = "firmware_rollouts";
  public const string TaskTable = "firmware_update_tasks";
  public const string DeviceTable = "iot_devices";
  public const string CommandTable = "device_commands";

  static readonly Regex UuidRegex = new(@"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly HashSet<string> MutableFirmwareFields = new(StringComparer.Ordinal) { "release_notes", "download_url", "checksum", "file_size", "status" };
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static bool IsUuid(string? value) => !string.IsNullOrEmpty(value) && UuidRegex.IsMatch(value);

  static JsonObject NormalizeFirmware(JsonObject row)
  {
    var copy = row.DeepClone().AsObject();
    copy["file_size"] = ResourceJsonHelper.ReadInt(copy["file_size"]);
    return copy;
  }

  static JsonObject NormalizeRollout(JsonObject row)
  {
    var copy = row.DeepClone().AsObject();
    if (copy["device_ids"] is JsonValue jv && jv.TryGetValue<string>(out var raw))
    {
      try { copy["device_ids"] = JsonNode.Parse(raw) as JsonArray ?? new JsonArray(); }
      catch { copy["device_ids"] = new JsonArray(); }
    }
    else if (copy["device_ids"] is not JsonArray)
    {
      copy["device_ids"] = new JsonArray();
    }
    return copy;
  }

  public async Task<JsonArray> ListFirmwareForOwnerAsync(string userId, string? deviceType = null, string? status = null, int page = 1, int limit = 50)
  {
    List<object> where = [new { field = "owner_id", @operator = "=", value = userId }];
    if (!string.IsNullOrEmpty(deviceType)) where.Add(new { field = "device_type", @operator = "=", value = deviceType });
    if (!string.IsNullOrEmpty(status)) where.Add(new { field = "status", @operator = "=", value = status });
    var rows = await database.FindMany(FirmwareTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "created_at", direction = "desc" } },
      limit,
      offset = (page - 1) * limit,
    }));
    var outArr = new JsonArray();
    foreach (var row in rows.OfType<JsonObject>()) outArr.Add(NormalizeFirmware(row));
    return outArr;
  }

  public async Task<JsonObject?> GetFirmwareForOwnerAsync(string userId, string id)
  {
    if (!IsUuid(id)) return null;
    var row = await database.FindById(FirmwareTable, id.ToLowerInvariant());
    return row is not null && row["owner_id"]?.ToString() == userId ? NormalizeFirmware(row) : null;
  }

  public async Task<JsonObject?> CreateFirmwareForOwnerAsync(string userId, JsonObject input)
  {
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var created = await database.Create(FirmwareTable, new JsonObject
    {
      ["owner_id"] = userId,
      ["version"] = input["version"]?.ToString() ?? "",
      ["device_type"] = input["device_type"]?.ToString() ?? "",
      ["release_notes"] = input["release_notes"]?.ToString() ?? "",
      ["download_url"] = input["download_url"]?.DeepClone(),
      ["checksum"] = input["checksum"]?.DeepClone(),
      ["file_size"] = input["file_size"]?.DeepClone() ?? JsonValue.Create(0),
      ["status"] = "draft",
      ["released_at"] = null,
      ["created_at"] = now,
      ["updated_at"] = now,
    });
    return created.Data is not null ? NormalizeFirmware(created.Data) : null;
  }

  public async Task<JsonObject?> UpdateFirmwareForOwnerAsync(string userId, string id, JsonObject patch)
  {
    var existing = await GetFirmwareForOwnerAsync(userId, id);
    if (existing is null) return null;
    var changes = new JsonObject { ["updated_at"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    foreach (var (k, v) in patch)
      if (MutableFirmwareFields.Contains(k))
        changes[k] = v?.DeepClone();
    var updated = await database.UpdateById(FirmwareTable, existing["id"]!.ToString(), changes);
    return updated.Data is not null ? NormalizeFirmware(updated.Data) : null;
  }

  public async Task<JsonObject?> PublishFirmwareForOwnerAsync(string userId, string id)
  {
    var existing = await GetFirmwareForOwnerAsync(userId, id);
    if (existing is null) return null;
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var updated = await database.UpdateById(FirmwareTable, existing["id"]!.ToString(), new JsonObject
    {
      ["status"] = "published",
      ["released_at"] = now,
      ["updated_at"] = now,
    });
    return updated.Data is not null ? NormalizeFirmware(updated.Data) : null;
  }

  public async Task<RolloutCreateResult> CreateRolloutForOwnerAsync(
    string userId,
    string firmwareId,
    IReadOnlyList<string>? deviceIds = null,
    string? fleetId = null,
    string strategy = "immediate")
  {
    if (!IsUuid(firmwareId)) return new(false, "not_found");
    var normFw = firmwareId.ToLowerInvariant();
    var firmware = await GetFirmwareForOwnerAsync(userId, normFw);
    if (firmware is null) return new(false, "not_found");
    if (firmware["status"]?.ToString() != "published") return new(false, "not_published");

    var ownedRows = await database.FindMany(DeviceTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "owner_id", @operator = "=", value = userId } },
      limit = 10_000,
    }));
    var owned = new HashSet<string>(ownedRows.OfType<JsonObject>().Select(r => r["id"]!.ToString()), StringComparer.Ordinal);

    List<string> fleetDevices = [];
    if (!string.IsNullOrEmpty(fleetId))
    {
      var normFleet = fleetId.ToLowerInvariant();
      var fleet = await database.FindById("fleets", normFleet);
      if (fleet is not null && fleet["owner_id"]?.ToString() == userId)
      {
        var memberships = await database.FindMany("fleet_memberships", ResourceJsonHelper.ToElement(new
        {
          where = new[] { new { field = "fleet_id", @operator = "=", value = normFleet } },
          limit = 10_000,
        }));
        fleetDevices.AddRange(memberships.OfType<JsonObject>().Select(m => m["device_id"]!.ToString()));
      }
    }

    var candidates = (deviceIds ?? []).Select(id => id.ToLowerInvariant()).Concat(fleetDevices);
    var targets = candidates.Where(owned.Contains).Distinct(StringComparer.Ordinal).ToArray();
    if (targets.Length == 0) return new(false, "no_targets");

    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var created = await database.Create(RolloutTable, new JsonObject
    {
      ["owner_id"] = userId,
      ["firmware_id"] = normFw,
      ["fleet_id"] = !string.IsNullOrEmpty(fleetId) ? fleetId.ToLowerInvariant() : null,
      ["device_ids"] = JsonSerializer.Serialize(targets),
      ["strategy"] = strategy,
      ["status"] = "active",
      ["target_count"] = targets.Length,
      ["completed_count"] = 0,
      ["failed_count"] = 0,
      ["progress_percent"] = 0,
      ["created_at"] = now,
      ["updated_at"] = now,
    });
    var rollout = NormalizeRollout(created.Data ?? throw new InvalidOperationException("Firmware rollout was not created"));
    var rolloutId = rollout["id"]!.ToString();

    foreach (var deviceId in targets)
    {
      await database.Create(TaskTable, new JsonObject
      {
        ["rollout_id"] = rolloutId,
        ["firmware_id"] = normFw,
        ["device_id"] = deviceId,
        ["status"] = "pending",
        ["error_message"] = null,
        ["completed_at"] = null,
        ["created_at"] = now,
        ["updated_at"] = now,
      });
      var cmd = await database.Create(CommandTable, new JsonObject
      {
        ["device_id"] = deviceId,
        ["command_type"] = "firmware_update",
        ["payload"] = JsonSerializer.Serialize(new
        {
          firmware_id = normFw,
          version = firmware["version"]?.ToString(),
          download_url = firmware["download_url"]?.ToString(),
          checksum = firmware["checksum"]?.ToString(),
          rollout_id = rolloutId,
        }),
        ["priority"] = "high",
        ["status"] = "pending",
        ["result"] = null,
        ["error_message"] = null,
        ["acknowledged_at"] = null,
        ["completed_at"] = null,
        ["created_at"] = now,
        ["updated_at"] = now,
      });
      if (realtime != null)
      {
        try
        {
          await realtime.Broadcast($"firmware:{deviceId}", "rollout", new JsonObject { ["firmware"] = firmware.DeepClone(), ["rollout_id"] = rolloutId });
          await realtime.Broadcast($"commands:{deviceId}", "command", new JsonObject { ["command"] = cmd.Data?.DeepClone() });
        }
        catch { }
      }
    }

    return new(true, null, rollout, targets);
  }

  public async Task<JsonArray> ListRolloutsForOwnerAsync(string userId, string? firmwareId = null, string? status = null, int page = 1, int limit = 50)
  {
    List<object> where = [new { field = "owner_id", @operator = "=", value = userId }];
    if (!string.IsNullOrEmpty(firmwareId))
    {
      if (!IsUuid(firmwareId)) return [];
      where.Add(new { field = "firmware_id", @operator = "=", value = firmwareId.ToLowerInvariant() });
    }
    if (!string.IsNullOrEmpty(status)) where.Add(new { field = "status", @operator = "=", value = status });
    var rows = await database.FindMany(RolloutTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "created_at", direction = "desc" } },
      limit,
      offset = (page - 1) * limit,
    }));
    var arr = new JsonArray();
    foreach (var row in rows.OfType<JsonObject>()) arr.Add(NormalizeRollout(row));
    return arr;
  }

  public async Task<RolloutStatusResult> RecordRolloutDeviceStatusAsync(
    string rolloutId,
    string deviceId,
    string ownerId,
    string status,
    string? errorMessage = null)
  {
    if (!IsUuid(rolloutId) || !IsUuid(deviceId)) return new(false, "task_not_found");
    var normRollout = rolloutId.ToLowerInvariant();
    var normDevice = deviceId.ToLowerInvariant();
    var rollout = await database.FindById(RolloutTable, normRollout);
    if (rollout is null || rollout["owner_id"]?.ToString() != ownerId) return new(false, "task_not_found");
    var device = await database.FindById(DeviceTable, normDevice);
    if (device is null || device["owner_id"]?.ToString() != ownerId) return new(false, "task_not_found");

    var tasks = await database.FindMany(TaskTable, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "rollout_id", @operator = "=", value = normRollout },
        new { field = "device_id", @operator = "=", value = normDevice },
      },
      limit = 1,
    }));
    if (tasks.Count == 0 || tasks[0] is not JsonObject task) return new(false, "task_not_found");

    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var finished = status is "completed" or "failed";
    await database.UpdateById(TaskTable, task["id"]!.ToString(), new JsonObject
    {
      ["status"] = status,
      ["error_message"] = errorMessage,
      ["completed_at"] = finished ? (task["completed_at"]?.DeepClone() ?? JsonValue.Create(now)) : null,
      ["updated_at"] = now,
    });

    var completed = await database.Count(TaskTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "rollout_id", @operator = "=", value = normRollout },
      new { field = "status", @operator = "=", value = "completed" },
    }));
    var failed = await database.Count(TaskTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "rollout_id", @operator = "=", value = normRollout },
      new { field = "status", @operator = "=", value = "failed" },
    }));

    var target = ResourceJsonHelper.ReadInt(rollout["target_count"]);
    var done = completed + failed;
    var nextStatus = rollout["status"]?.ToString() == "canceled"
      ? "canceled"
      : done >= target ? (failed > 0 ? "failed" : "completed") : "active";
    var progress = target > 0 ? (int)Math.Min(100, Math.Round((done * 100.0) / target, MidpointRounding.AwayFromZero)) : 100;

    await database.UpdateById(RolloutTable, normRollout, new JsonObject
    {
      ["completed_count"] = completed,
      ["failed_count"] = failed,
      ["progress_percent"] = progress,
      ["status"] = nextStatus,
      ["updated_at"] = now,
    });

    if (status == "completed")
    {
      var fw = await GetFirmwareForOwnerAsync(ownerId, task["firmware_id"]!.ToString());
      if (fw is not null)
      {
        await database.UpdateMany(DeviceTable, ResourceJsonHelper.ToElement(new[]
        {
          new { field = "id", @operator = "=", value = normDevice },
          new { field = "owner_id", @operator = "=", value = ownerId },
        }), new JsonObject
        {
          ["firmware_version"] = fw["version"]?.DeepClone(),
          ["updated_at"] = now,
        });
      }
    }
    return new(true);
  }
}

// =========================================================================
// @molecule/api-resource-forum-thread
// =========================================================================

public sealed class ForumThreadResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string ThreadsTable = "forum_threads";
  public const string RepliesTable = "forum_replies";
  public const string VotesTable = "forum_votes";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public async Task<JsonObject> ListThreadsAsync(string? categoryId = null, string? status = null, string sort = "recent", int page = 1, int limit = 25)
  {
    List<object> where = [];
    if (!string.IsNullOrEmpty(categoryId)) where.Add(new { field = "category_id", @operator = "=", value = categoryId });
    if (!string.IsNullOrEmpty(status)) where.Add(new { field = "status", @operator = "=", value = status });

    object[] orderBy = sort switch
    {
      "top" => [new { field = "vote_score", direction = "desc" }],
      "pinned" => [new { field = "is_pinned", direction = "desc" }, new { field = "last_activity_at", direction = "desc" }],
      _ => [new { field = "last_activity_at", direction = "desc" }],
    };

    var whereEl = ResourceJsonHelper.ToElement(where);
    var dataTask = database.FindMany(ThreadsTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy,
      limit,
      offset = (page - 1) * limit,
    }));
    var totalTask = database.Count(ThreadsTable, whereEl);
    await Task.WhenAll(dataTask, totalTask);
    return new JsonObject { ["data"] = dataTask.Result, ["total"] = totalTask.Result };
  }

  public Task<JsonObject?> GetThreadAsync(string threadId) => database.FindById(ThreadsTable, threadId);

  public async Task<JsonObject> CreateThreadAsync(string authorId, string title, string body, string? categoryId = null)
  {
    var slug = Slugs.Slugify(title, new(MaxLength: 120));
    var created = await database.Create(ThreadsTable, new JsonObject
    {
      ["author_id"] = authorId,
      ["category_id"] = categoryId,
      ["title"] = title,
      ["body"] = body,
      ["slug"] = slug,
      ["status"] = "open",
      ["is_pinned"] = false,
      ["vote_score"] = 0,
      ["reply_count"] = 0,
      ["view_count"] = 0,
      ["last_activity_at"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdateThreadAsync(string threadId, string userId, bool isModerator, JsonObject patch)
  {
    var thread = await GetThreadAsync(threadId);
    if (thread is null) return null;
    if (thread["author_id"]?.ToString() != userId && !isModerator) return null;
    if ((patch.ContainsKey("is_pinned") || patch.ContainsKey("status")) && !isModerator) return null;
    await database.UpdateById(ThreadsTable, threadId, patch);
    return await GetThreadAsync(threadId);
  }

  public async Task<bool> DeleteThreadAsync(string threadId, string userId, bool isModerator)
  {
    var thread = await GetThreadAsync(threadId);
    if (thread is null) return false;
    if (thread["author_id"]?.ToString() != userId && !isModerator) return false;
    await database.DeleteById(ThreadsTable, threadId);
    return true;
  }

  public async Task IncrementViewCountAsync(string threadId)
  {
    var thread = await GetThreadAsync(threadId);
    if (thread is null) return;
    await database.UpdateById(ThreadsTable, threadId, new JsonObject
    {
      ["view_count"] = ResourceJsonHelper.ReadInt(thread["view_count"]) + 1,
    });
  }

  public Task<JsonArray> ListRepliesAsync(string threadId) =>
    database.FindMany(RepliesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "thread_id", @operator = "=", value = threadId } },
      orderBy = new[] { new { field = "created_at", direction = "asc" } },
    }));

  public async Task<JsonObject?> CreateReplyAsync(string threadId, string authorId, string body, string? parentReplyId = null)
  {
    var thread = await GetThreadAsync(threadId);
    if (thread is null || thread["status"]?.ToString() is "locked" or "archived") return null;
    if (!string.IsNullOrEmpty(parentReplyId))
    {
      var parent = await database.FindById(RepliesTable, parentReplyId);
      if (parent is null || parent["thread_id"]?.ToString() != threadId) return null;
    }
    var created = await database.Create(RepliesTable, new JsonObject
    {
      ["thread_id"] = threadId,
      ["parent_reply_id"] = parentReplyId,
      ["author_id"] = authorId,
      ["body"] = body,
      ["vote_score"] = 0,
      ["is_deleted"] = false,
    });
    await database.UpdateById(ThreadsTable, threadId, new JsonObject
    {
      ["reply_count"] = ResourceJsonHelper.ReadInt(thread["reply_count"]) + 1,
      ["last_activity_at"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
    });
    return created.Data!;
  }

  public async Task<bool> DeleteReplyAsync(string replyId, string userId, bool isModerator)
  {
    var reply = await database.FindById(RepliesTable, replyId);
    if (reply is null) return false;
    if (reply["author_id"]?.ToString() != userId && !isModerator) return false;
    await database.UpdateById(RepliesTable, replyId, new JsonObject
    {
      ["is_deleted"] = true,
      ["body"] = "[deleted]",
    });
    return true;
  }

  public async Task<int?> CastVoteAsync(string userId, string targetType, string targetId, int value)
  {
    var targetTable = targetType == "thread" ? ThreadsTable : RepliesTable;
    var target = await database.FindById(targetTable, targetId);
    if (target is null) return null;

    var existing = await database.FindOne(VotesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "user_id", @operator = "=", value = userId },
      new { field = "target_type", @operator = "=", value = targetType },
      new { field = "target_id", @operator = "=", value = targetId },
    }));

    var scoreDelta = 0;
    if (existing is null)
    {
      await database.Create(VotesTable, new JsonObject
      {
        ["user_id"] = userId,
        ["target_type"] = targetType,
        ["target_id"] = targetId,
        ["value"] = value,
      });
      scoreDelta = value;
    }
    else
    {
      var prev = ResourceJsonHelper.ReadInt(existing["value"]);
      if (prev != value)
      {
        await database.UpdateById(VotesTable, existing["id"]!.ToString(), new JsonObject { ["value"] = value });
        scoreDelta = value - prev;
      }
    }

    var current = ResourceJsonHelper.ReadInt(target["vote_score"]);
    if (scoreDelta != 0)
      await database.UpdateById(targetTable, targetId, new JsonObject { ["vote_score"] = current + scoreDelta });
    return current + scoreDelta;
  }
}

// =========================================================================
// @molecule/api-resource-invoice
// =========================================================================

public sealed record InvoiceLineItem(string Description, double Quantity, double UnitPrice);
public sealed record InvoiceTotals(double Subtotal, double TaxAmount, double Total);

public sealed class InvoiceValidationException(string message, string errorKey) : Exception(message)
{
  public int StatusCode => 400;
  public string ErrorKey { get; } = errorKey;
}

public sealed class InvoiceResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "invoices";
  static readonly BigInteger MaxCents = BigInteger.Parse("999999999999", CultureInfo.InvariantCulture);
  static readonly Regex IsoDayRegex = new(@"^\d{4}-\d{2}-\d{2}$", RegexOptions.CultureInvariant);
  readonly TimeProvider time = clock ?? TimeProvider.System;

  readonly record struct DecVal(BigInteger Coefficient, int Scale);

  static DecVal ToDec(double value)
  {
    var raw = value.ToString(CultureInfo.InvariantCulture);
    var parts = raw.Split(['e', 'E']);
    var exp = parts.Length > 1 ? int.Parse(parts[1], CultureInfo.InvariantCulture) : 0;
    var num = parts[0].Split('.');
    var frac = num.Length > 1 ? num[1] : "";
    return new(BigInteger.Parse(num[0] + frac, CultureInfo.InvariantCulture), frac.Length - exp);
  }

  static DecVal Add(DecVal left, DecVal right)
  {
    var scale = Math.Max(left.Scale, right.Scale);
    var l = left.Coefficient * BigInteger.Pow(10, scale - left.Scale);
    var r = right.Coefficient * BigInteger.Pow(10, scale - right.Scale);
    return new(l + r, scale);
  }

  static BigInteger ToCents(DecVal val)
  {
    if (val.Scale <= 2) return val.Coefficient * BigInteger.Pow(10, 2 - val.Scale);
    var divisor = BigInteger.Pow(10, val.Scale - 2);
    var sign = val.Coefficient < 0 ? BigInteger.MinusOne : BigInteger.One;
    return sign * ((sign * val.Coefficient + divisor / 2) / divisor);
  }

  static double Money(BigInteger centsVal)
  {
    if (centsVal > MaxCents)
      throw new InvoiceValidationException("Invoice amount exceeds the supported range", "invoice.invalidAmount");
    return (double)centsVal / 100.0;
  }

  public static InvoiceTotals ComputeTotals(IReadOnlyList<InvoiceLineItem> items, double taxRate)
  {
    var sum = new DecVal(BigInteger.Zero, 0);
    foreach (var item in items)
    {
      var q = ToDec(item.Quantity);
      var p = ToDec(item.UnitPrice);
      sum = Add(sum, new(q.Coefficient * p.Coefficient, q.Scale + p.Scale));
    }
    var sub = ToCents(sum);
    var rate = ToDec(taxRate);
    var tax = ToCents(new(sub * rate.Coefficient, rate.Scale + 4));
    return new(Money(sub), Money(tax), Money(sub + tax));
  }

  static string? ValidateDueDate(string? value)
  {
    if (value is null) return null;
    var day = value.Length >= 10 ? value[..10] : value;
    if (!IsoDayRegex.IsMatch(day) || day.StartsWith("0000-", StringComparison.Ordinal) ||
        !DateTimeOffset.TryParseExact(day + "T00:00:00Z", "yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var dt) ||
        dt.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) != day)
    {
      throw new InvoiceValidationException("Invoice due date is invalid", "invoice.invalidDueDate");
    }
    return day;
  }

  static double ReadNum(JsonNode? node)
  {
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<double>(out var d)) return d;
      if (jv.TryGetValue<long>(out var l)) return l;
      if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)) return p;
    }
    return 0;
  }

  static JsonObject ToInvoice(JsonObject row)
  {
    var copy = row.DeepClone().AsObject();
    copy["subtotal"] = ReadNum(copy["subtotal"]);
    copy["tax_rate"] = ReadNum(copy["tax_rate"]);
    copy["tax_amount"] = ReadNum(copy["tax_amount"]);
    copy["total"] = ReadNum(copy["total"]);
    copy["amount_paid"] = ReadNum(copy["amount_paid"]);
    if (copy["issue_date"]?.ToString() is { Length: >= 10 } id) copy["issue_date"] = id[..10];
    if (copy["due_date"]?.ToString() is { Length: >= 10 } dd) copy["due_date"] = dd[..10];
    return copy;
  }

  async Task<string> NextInvoiceNumberAsync(string userId)
  {
    var year = time.GetUtcNow().UtcDateTime.Year;
    var seq = 1 + (int)await database.Count(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "user_id", @operator = "=", value = userId },
    }));
    while (true)
    {
      var number = $"INV-{year}-{seq.ToString("D4", CultureInfo.InvariantCulture)}";
      var existing = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
      {
        where = new[]
        {
          new { field = "user_id", @operator = "=", value = userId },
          new { field = "number", @operator = "=", value = number },
        },
        limit = 1,
      }));
      if (existing.Count == 0) return number;
      seq++;
    }
  }

  public async Task<JsonObject> CreateInvoiceForUserAsync(
    string userId,
    string clientId,
    IReadOnlyList<InvoiceLineItem> items,
    double taxRate = 0,
    string? dueDate = null,
    string? notes = null,
    string currency = "USD")
  {
    var totals = ComputeTotals(items, taxRate);
    var validatedDue = ValidateDueDate(dueDate);
    var number = await NextInvoiceNumberAsync(userId);
    var today = time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    var itemsArr = new JsonArray(items.Select(i => (JsonNode)new JsonObject
    {
      ["description"] = i.Description,
      ["quantity"] = i.Quantity,
      ["unit_price"] = i.UnitPrice,
    }).ToArray());
    var created = await database.Create(Table, new JsonObject
    {
      ["user_id"] = userId,
      ["client_id"] = clientId,
      ["number"] = number,
      ["status"] = "draft",
      ["items"] = itemsArr,
      ["subtotal"] = totals.Subtotal,
      ["tax_rate"] = taxRate,
      ["tax_amount"] = totals.TaxAmount,
      ["total"] = totals.Total,
      ["amount_paid"] = 0,
      ["currency"] = currency,
      ["issue_date"] = today,
      ["due_date"] = validatedDue,
      ["paid_at"] = null,
      ["notes"] = notes,
    });
    return ToInvoice(created.Data!);
  }

  public async Task<JsonObject?> GetInvoiceForUserAsync(string invoiceId, string userId)
  {
    var row = await database.FindById(Table, invoiceId);
    return row is not null && row["user_id"]?.ToString() == userId ? ToInvoice(row) : null;
  }

  public async Task<JsonObject> ListInvoicesForUserAsync(string userId, string? clientId = null, string? status = null, int page = 1, int limit = 50)
  {
    var p = Math.Max(1, page);
    var l = Math.Max(1, limit);
    List<object> where = [new { field = "user_id", @operator = "=", value = userId }];
    if (!string.IsNullOrEmpty(clientId)) where.Add(new { field = "client_id", @operator = "=", value = clientId });
    if (!string.IsNullOrEmpty(status)) where.Add(new { field = "status", @operator = "=", value = status });
    var whereEl = ResourceJsonHelper.ToElement(where);
    var rows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "issue_date", direction = "desc" },
        new { field = "created_at", direction = "desc" },
        new { field = "id", direction = "asc" },
      },
      limit = l,
      offset = (p - 1) * l,
    }));
    var total = await database.Count(Table, whereEl);
    var mapped = new JsonArray(rows.OfType<JsonObject>().Select(r => (JsonNode)ToInvoice(r)).ToArray());
    return new JsonObject { ["data"] = mapped, ["total"] = total, ["page"] = p, ["limit"] = l };
  }

  public async Task<JsonObject?> UpdateInvoiceForUserAsync(string invoiceId, string userId, JsonObject patch)
  {
    var existing = await database.FindById(Table, invoiceId);
    if (existing is null || existing["user_id"]?.ToString() != userId) return null;
    var updates = patch.DeepClone().AsObject();
    if (patch["due_date"] is JsonValue dv && dv.TryGetValue<string>(out var dd))
      updates["due_date"] = ValidateDueDate(dd);
    if (patch["items"] is JsonArray || patch["tax_rate"] is not null)
    {
      var itemArr = (patch["items"] as JsonArray) ?? (existing["items"] as JsonArray) ?? new JsonArray();
      var parsedItems = itemArr.OfType<JsonObject>().Select(o => new InvoiceLineItem(
        o["description"]?.ToString() ?? "",
        ReadNum(o["quantity"]),
        ReadNum(o["unit_price"]))).ToList();
      var taxRate = patch["tax_rate"] is not null ? ReadNum(patch["tax_rate"]) : ReadNum(existing["tax_rate"]);
      var totals = ComputeTotals(parsedItems, taxRate);
      updates["subtotal"] = totals.Subtotal;
      updates["tax_amount"] = totals.TaxAmount;
      updates["total"] = totals.Total;
    }
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    updates["updated_at"] = now;
    if (patch["status"]?.ToString() == "paid" && existing["status"]?.ToString() != "paid")
    {
      updates["paid_at"] = now;
      updates["amount_paid"] = updates["total"]?.DeepClone() ?? JsonValue.Create(ReadNum(existing["total"]));
    }
    await database.UpdateById(Table, invoiceId, updates);
    var next = await database.FindById(Table, invoiceId);
    return next is not null ? ToInvoice(next) : null;
  }

  public async Task<JsonObject?> RecordPaymentAsync(string invoiceId, string userId, double amount)
  {
    if (!double.IsFinite(amount) || amount <= 0)
      throw new InvoiceValidationException("Invoice payment must be positive", "invoice.invalidAmount");
    var existing = await database.FindById(Table, invoiceId);
    if (existing is null || existing["user_id"]?.ToString() != userId) return null;
    var newPaid = Money(ToCents(Add(ToDec(ReadNum(existing["amount_paid"])), ToDec(amount))));
    var isFullyPaid = newPaid >= ReadNum(existing["total"]);
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var updates = new JsonObject
    {
      ["amount_paid"] = newPaid,
      ["status"] = isFullyPaid ? "paid" : "partial",
      ["updated_at"] = now,
    };
    if (isFullyPaid) updates["paid_at"] = now;
    await database.UpdateById(Table, invoiceId, updates);
    var next = await database.FindById(Table, invoiceId);
    return next is not null ? ToInvoice(next) : null;
  }

  public async Task<bool> DeleteInvoiceForUserAsync(string invoiceId, string userId)
  {
    var existing = await database.FindById(Table, invoiceId);
    if (existing is null || existing["user_id"]?.ToString() != userId) return false;
    await database.DeleteById(Table, invoiceId);
    return true;
  }
}

// =========================================================================
// @molecule/api-resource-journal-entry
// =========================================================================

public sealed class JournalEntryResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "journal_entries";
  public const string MoodTable = "mood_entries";
  static readonly Regex Whitespace = new(@"\s+", RegexOptions.CultureInvariant);
  static readonly IReadOnlyDictionary<string, int> ScoreByLevel = new Dictionary<string, int>(StringComparer.Ordinal)
  {
    ["radiant"] = 5,
    ["good"] = 4,
    ["neutral"] = 3,
    ["low"] = 2,
    ["struggling"] = 1,
  };
  static readonly string[] Levels = ["struggling", "low", "neutral", "good", "radiant"];
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static string LevelByScore(double? score)
  {
    var n = Math.Clamp((int)Math.Round(score ?? 3.0, MidpointRounding.AwayFromZero), 1, 5);
    return Levels[n - 1];
  }

  public static double NormalizeScore(double? score) =>
    score is null ? 0.5 : Math.Clamp((score.Value - 1.0) / 4.0, 0.0, 1.0);

  static string PreviewText(string body)
  {
    var collapsed = Whitespace.Replace(body, " ").Trim();
    return collapsed.Length <= 200 ? collapsed : collapsed[..197] + "\u2026";
  }

  static JsonArray ParseJsonArray(JsonNode? node)
  {
    if (node is JsonArray arr) return arr.DeepClone().AsArray();
    if (node is JsonValue jv && jv.TryGetValue<string>(out var s))
    {
      try { if (JsonNode.Parse(s) is JsonArray parsed) return parsed; }
      catch { }
    }
    return new JsonArray();
  }

  async Task<string> MoodLevelForEntryAsync(JsonObject entry)
  {
    var moodId = entry["mood_id"]?.ToString();
    if (!string.IsNullOrEmpty(moodId))
    {
      var mood = await database.FindById(MoodTable, moodId);
      if (mood is not null)
        return LevelByScore(ResourceJsonHelper.ReadInt(mood["score"], 3));
    }
    return "neutral";
  }

  async Task<JsonObject> ShapeEntryAsync(JsonObject entry)
  {
    var body = entry["body"]?.ToString() ?? "";
    return new JsonObject
    {
      ["id"] = entry["id"]?.ToString() ?? "",
      ["date"] = entry["written_at"]?.ToString() ?? ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
      ["title"] = entry["title"]?.ToString() ?? "",
      ["preview"] = PreviewText(body),
      ["body"] = body,
      ["mood"] = await MoodLevelForEntryAsync(entry),
      ["tags"] = ParseJsonArray(entry["tags"]),
      ["word_count"] = ResourceJsonHelper.ReadInt(entry["word_count"]),
      ["ai_summary"] = entry["ai_summary"]?.DeepClone(),
      ["ai_themes"] = ParseJsonArray(entry["ai_themes"]),
      ["prompt"] = entry["prompt_id"]?.DeepClone(),
    };
  }

  public async Task<JsonObject?> CreateEntryForOwnerAsync(string userId, JsonObject input)
  {
    string? moodId = null;
    var mood = input["mood"]?.ToString();
    var now = time.GetUtcNow();
    if (!string.IsNullOrEmpty(mood) && ScoreByLevel.TryGetValue(mood, out var score))
    {
      var dayStart = new DateTimeOffset(now.Year, now.Month, now.Day, 0, 0, 0, TimeSpan.Zero);
      var existingMoods = await database.FindMany(MoodTable, ResourceJsonHelper.ToElement(new
      {
        where = new[]
        {
          new { field = "user_id", @operator = "=", value = userId },
          new { field = "recorded_at", @operator = ">=", value = ResourceJsonHelper.IsoUtc(dayStart) },
          new { field = "recorded_at", @operator = "<", value = ResourceJsonHelper.IsoUtc(dayStart.AddDays(1)) },
        },
        orderBy = new[] { new { field = "recorded_at", direction = "desc" } },
        limit = 1,
      }));
      if (existingMoods.Count > 0 && existingMoods[0] is JsonObject existingMood)
      {
        moodId = existingMood["id"]!.ToString();
        await database.UpdateById(MoodTable, moodId, new JsonObject { ["score"] = score, ["label"] = mood });
      }
      else
      {
        var createdMood = await database.Create(MoodTable, new JsonObject
        {
          ["user_id"] = userId,
          ["score"] = score,
          ["label"] = mood,
          ["activities"] = "[]",
          ["recorded_at"] = ResourceJsonHelper.IsoUtc(now),
          ["created_at"] = ResourceJsonHelper.IsoUtc(now),
        });
        moodId = createdMood.Data?["id"]?.ToString();
      }
    }

    var body = input["body"]?.ToString() ?? "";
    var wordCount = Whitespace.Split(body.Trim()).Count(static w => w.Length > 0);
    var writtenAt = input["written_at"]?.ToString() ?? ResourceJsonHelper.IsoUtc(now);
    var tags = input["tags"] is JsonArray ta ? ta.ToJsonString() : "[]";

    var created = await database.Create(Table, new JsonObject
    {
      ["user_id"] = userId,
      ["title"] = input["title"]?.DeepClone(),
      ["body"] = body,
      ["body_encrypted"] = null,
      ["body_iv"] = null,
      ["mood_id"] = moodId,
      ["prompt_id"] = input["prompt_id"]?.DeepClone(),
      ["activity_ids"] = "[]",
      ["tags"] = tags,
      ["word_count"] = wordCount,
      ["ai_summary"] = null,
      ["ai_themes"] = null,
      ["is_private"] = true,
      ["written_at"] = writtenAt,
      ["created_at"] = ResourceJsonHelper.IsoUtc(now),
    });
    var entryId = created.Data?["id"]?.ToString();
    if (moodId is not null && entryId is not null)
      await database.UpdateById(MoodTable, moodId, new JsonObject { ["journal_entry_id"] = entryId });
    if (entryId is null) return null;
    var full = await database.FindById(Table, entryId);
    return full is not null ? await ShapeEntryAsync(full) : null;
  }

  public async Task<JsonArray> ListEntriesForOwnerAsync(string userId, int limit = 100)
  {
    var rows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "user_id", @operator = "=", value = userId } },
      orderBy = new[] { new { field = "written_at", direction = "desc" } },
      limit,
    }));
    var outArr = new JsonArray();
    foreach (var row in rows.OfType<JsonObject>()) outArr.Add(await ShapeEntryAsync(row));
    return outArr;
  }

  public async Task<JsonObject?> GetEntryForOwnerAsync(string userId, string id)
  {
    var row = await database.FindById(Table, id);
    return row is not null && row["user_id"]?.ToString() == userId ? await ShapeEntryAsync(row) : null;
  }

  public async Task<bool> DeleteEntryForOwnerAsync(string userId, string id)
  {
    var row = await database.FindById(Table, id);
    if (row is null || row["user_id"]?.ToString() != userId) return false;
    await database.DeleteById(Table, id);
    return true;
  }

  public async Task<int> ComputeStreakAsync(string userId)
  {
    var now = time.GetUtcNow();
    var today = new DateTimeOffset(now.Year, now.Month, now.Day, 0, 0, 0, TimeSpan.Zero);
    var rows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "user_id", @operator = "=", value = userId },
        new { field = "written_at", @operator = ">=", value = ResourceJsonHelper.IsoUtc(today.AddDays(-364)) },
        new { field = "written_at", @operator = "<", value = ResourceJsonHelper.IsoUtc(today.AddDays(1)) },
      },
    }));
    var days = new HashSet<string>(
      rows.OfType<JsonObject>()
        .Select(r => r["written_at"]?.ToString() ?? "")
        .Where(s => s.Length >= 10)
        .Select(s => s[..10]),
      StringComparer.Ordinal);
    var streak = 0;
    for (var i = 0; i < 365; i++)
    {
      var day = today.AddDays(-i).UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
      if (days.Contains(day)) streak++;
      else if (i > 0) break;
    }
    return streak;
  }

  public static (string ContentType, string Body) FormatExportCsv(JsonArray records)
  {
    static string Esc(string? v)
    {
      var s = v ?? "";
      return s.IndexOfAny([',', '"', '\n', '\r']) >= 0 ? $"\"{s.Replace("\"", "\"\"", StringComparison.Ordinal)}\"" : s;
    }
    var lines = new List<string> { "id,date,title,mood,tags,word_count,body" };
    foreach (var r in records.OfType<JsonObject>())
    {
      var tags = r["tags"] is JsonArray ta ? string.Join('|', ta.Select(t => t?.ToString() ?? "")) : "";
      lines.Add(string.Join(',',
        Esc(r["id"]?.ToString()),
        Esc(r["date"]?.ToString()),
        Esc(r["title"]?.ToString()),
        Esc(r["mood"]?.ToString()),
        Esc(tags),
        Esc(r["word_count"]?.ToString()),
        Esc(r["body"]?.ToString())));
    }
    return ("text/csv; charset=utf-8", string.Join('\n', lines));
  }
}

// =========================================================================
// @molecule/api-resource-medication
// =========================================================================

public sealed class MedicationResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string MedsTable = "medications";
  public const string LogsTable = "medication_logs";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public Task<JsonArray> ListMedicationsForOwnerAsync(string ownerId, bool includeInactive = false)
  {
    List<object> where = [new { field = "owner_id", @operator = "=", value = ownerId }];
    if (!includeInactive) where.Add(new { field = "is_active", @operator = "=", value = true });
    return database.FindMany(MedsTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "name", direction = "asc" } },
    }));
  }

  public async Task<JsonObject?> GetMedicationForOwnerAsync(string medicationId, string ownerId)
  {
    var row = await database.FindById(MedsTable, medicationId);
    return row is not null && row["owner_id"]?.ToString() == ownerId ? row : null;
  }

  public async Task<JsonObject> CreateMedicationForOwnerAsync(string ownerId, JsonObject data)
  {
    var created = await database.Create(MedsTable, new JsonObject
    {
      ["owner_id"] = ownerId,
      ["name"] = data["name"]?.ToString() ?? "",
      ["generic_name"] = data["generic_name"]?.DeepClone(),
      ["dosage"] = data["dosage"]?.ToString() ?? "",
      ["unit"] = data["unit"]?.DeepClone(),
      ["frequency"] = data["frequency"]?.ToString() ?? "daily",
      ["times_of_day"] = data["times_of_day"]?.DeepClone() ?? new JsonArray(),
      ["start_date"] = data["start_date"]?.DeepClone(),
      ["end_date"] = data["end_date"]?.DeepClone(),
      ["notes"] = data["notes"]?.DeepClone(),
      ["is_active"] = true,
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdateMedicationForOwnerAsync(string medicationId, string ownerId, JsonObject patch)
  {
    if (await GetMedicationForOwnerAsync(medicationId, ownerId) is null) return null;
    await database.UpdateById(MedsTable, medicationId, patch);
    return await database.FindById(MedsTable, medicationId);
  }

  public async Task<bool> DeleteMedicationForOwnerAsync(string medicationId, string ownerId)
  {
    if (await GetMedicationForOwnerAsync(medicationId, ownerId) is null) return false;
    await database.DeleteById(MedsTable, medicationId);
    return true;
  }

  public async Task<JsonObject?> LogDoseAsync(string medicationId, string ownerId, JsonObject data)
  {
    if (await GetMedicationForOwnerAsync(medicationId, ownerId) is null) return null;
    var created = await database.Create(LogsTable, new JsonObject
    {
      ["medication_id"] = medicationId,
      ["owner_id"] = ownerId,
      ["taken_at"] = data["taken_at"]?.ToString() ?? ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
      ["status"] = data["status"]?.ToString() ?? "taken",
      ["notes"] = data["notes"]?.DeepClone(),
    });
    return created.Data!;
  }

  public async Task<JsonArray?> ListLogsAsync(string medicationId, string ownerId, string? from = null, string? to = null, int limit = 200)
  {
    if (await GetMedicationForOwnerAsync(medicationId, ownerId) is null) return null;
    List<object> where =
    [
      new { field = "medication_id", @operator = "=", value = medicationId },
      new { field = "owner_id", @operator = "=", value = ownerId },
    ];
    if (!string.IsNullOrEmpty(from)) where.Add(new { field = "taken_at", @operator = ">=", value = from });
    if (!string.IsNullOrEmpty(to)) where.Add(new { field = "taken_at", @operator = "<=", value = to });
    return await database.FindMany(LogsTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "taken_at", direction = "desc" } },
      limit,
    }));
  }

  public async Task<(long Taken, long Total, double Rate)> AdherenceRateAsync(string ownerId, string from, string to)
  {
    List<object> where =
    [
      new { field = "owner_id", @operator = "=", value = ownerId },
      new { field = "taken_at", @operator = ">=", value = from },
      new { field = "taken_at", @operator = "<=", value = to },
    ];
    var total = await database.Count(LogsTable, ResourceJsonHelper.ToElement(where));
    List<object> takenWhere = [.. where, new { field = "status", @operator = "=", value = "taken" }];
    var taken = await database.Count(LogsTable, ResourceJsonHelper.ToElement(takenWhere));
    return (taken, total, total > 0 ? (double)taken / total : 0.0);
  }
}

// =========================================================================
// @molecule/api-resource-wiki-page
// =========================================================================

public sealed class InvalidWikiParentException() : Exception("Invalid wiki page parent");
public sealed class WikiSlugConflictException() : Exception("A page already uses this slug");

public sealed class WikiPageResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string PagesTable = "wiki_pages";
  public const string SpacesTable = "wiki_spaces";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public async Task<JsonObject?> GetAccessibleSpaceAsync(string spaceId, string userId)
  {
    var space = await database.FindById(SpacesTable, spaceId);
    if (space is null) return null;
    var isPublic = space["is_public"] is JsonValue jv && jv.TryGetValue<bool>(out var b) && b;
    return space["owner_id"]?.ToString() == userId || isPublic ? space : null;
  }

  public Task<JsonArray> ListPagesInSpaceAsync(string spaceId, bool filterParent = false, string? parentId = null, bool? isPublished = null)
  {
    List<object> where = [new { field = "space_id", @operator = "=", value = spaceId }];
    if (filterParent)
    {
      where.Add(parentId is null
        ? new { field = "parent_id", @operator = "is_null" }
        : new { field = "parent_id", @operator = "=", value = parentId });
    }
    if (isPublished.HasValue) where.Add(new { field = "is_published", @operator = "=", value = isPublished.Value });
    return database.FindMany(PagesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "position", direction = "asc" },
        new { field = "created_at", direction = "asc" },
        new { field = "id", direction = "asc" },
      },
    }));
  }

  public Task<JsonObject?> GetPageByIdAsync(string pageId) => database.FindById(PagesTable, pageId);

  public Task<JsonObject?> GetPageBySlugAsync(string spaceId, string slug) =>
    database.FindOne(PagesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "space_id", @operator = "=", value = spaceId },
      new { field = "slug", @operator = "=", value = slug },
    }));

  async Task AssertSlugAvailableAsync(string spaceId, string slug, string? pageId = null)
  {
    var existing = await GetPageBySlugAsync(spaceId, slug);
    if (existing is not null && existing["id"]?.ToString() != pageId)
      throw new WikiSlugConflictException();
  }

  async Task ValidateParentAsync(string spaceId, string parentId, string? pageId = null)
  {
    var seen = new HashSet<string>(StringComparer.Ordinal);
    if (pageId is not null) seen.Add(pageId);
    string? nextId = parentId;
    while (!string.IsNullOrEmpty(nextId))
    {
      if (!seen.Add(nextId)) throw new InvalidWikiParentException();
      var parent = await GetPageByIdAsync(nextId);
      if (parent is null || parent["space_id"]?.ToString() != spaceId)
        throw new InvalidWikiParentException();
      nextId = parent["parent_id"]?.ToString();
    }
  }

  public async Task<JsonArray> GetBreadcrumbsAsync(string pageId, int maxDepth = 10)
  {
    var trail = new List<JsonObject>();
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var current = await GetPageByIdAsync(pageId);
    var spaceId = current?["space_id"]?.ToString();
    while (current is not null &&
           current["space_id"]?.ToString() == spaceId &&
           seen.Add(current["id"]!.ToString()) &&
           trail.Count < maxDepth)
    {
      trail.Insert(0, new JsonObject
      {
        ["id"] = current["id"]?.ToString(),
        ["slug"] = current["slug"]?.ToString(),
        ["title"] = current["title"]?.ToString(),
      });
      var parentId = current["parent_id"]?.ToString();
      if (string.IsNullOrEmpty(parentId) || trail.Count >= maxDepth) break;
      current = await GetPageByIdAsync(parentId);
    }
    return new JsonArray(trail.Cast<JsonNode>().ToArray());
  }

  public async Task<JsonObject> CreatePageAsync(JsonObject data)
  {
    var spaceId = data["space_id"]!.ToString();
    var slug = data["slug"]!.ToString();
    var parentId = data["parent_id"]?.ToString();
    await AssertSlugAvailableAsync(spaceId, slug);
    if (!string.IsNullOrEmpty(parentId)) await ValidateParentAsync(spaceId, parentId);
    var created = await database.Create(PagesTable, new JsonObject
    {
      ["space_id"] = spaceId,
      ["parent_id"] = parentId,
      ["slug"] = slug,
      ["title"] = data["title"]?.ToString() ?? "",
      ["body"] = data["body"]?.ToString() ?? "",
      ["position"] = data["position"]?.DeepClone() ?? JsonValue.Create(0),
      ["is_published"] = data["is_published"]?.DeepClone() ?? JsonValue.Create(false),
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdatePageAsync(string pageId, JsonObject patch)
  {
    var current = await GetPageByIdAsync(pageId);
    if (current is null) return null;
    var spaceId = patch["space_id"]?.ToString() ?? current["space_id"]!.ToString();
    if (patch.ContainsKey("slug") || patch.ContainsKey("space_id"))
      await AssertSlugAvailableAsync(spaceId, patch["slug"]?.ToString() ?? current["slug"]!.ToString(), pageId);
    var parentId = patch.ContainsKey("parent_id") ? patch["parent_id"]?.ToString() : current["parent_id"]?.ToString();
    if (!string.IsNullOrEmpty(parentId)) await ValidateParentAsync(spaceId, parentId, pageId);

    var updates = new JsonObject { ["updated_at"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    foreach (var (k, v) in patch) updates[k] = v?.DeepClone();
    await database.UpdateById(PagesTable, pageId, updates);
    return await GetPageByIdAsync(pageId);
  }

  public async Task<bool> DeletePageAsync(string pageId)
  {
    var page = await GetPageByIdAsync(pageId);
    if (page is not null)
    {
      var visited = new HashSet<string>(StringComparer.Ordinal);
      await DeletePageTreeAsync(page, visited);
    }
    return true;
  }

  async Task DeletePageTreeAsync(JsonObject page, HashSet<string> visited)
  {
    var id = page["id"]!.ToString();
    var spaceId = page["space_id"]!.ToString();
    if (!visited.Add(id)) return;
    var children = await database.FindMany(PagesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "parent_id", @operator = "=", value = id } },
    }));
    foreach (var child in children.OfType<JsonObject>())
    {
      if (child["space_id"]?.ToString() == spaceId)
        await DeletePageTreeAsync(child, visited);
    }
    await database.DeleteById(PagesTable, id);
  }

  public Task<long> CountPagesInSpaceAsync(string spaceId) =>
    database.Count(PagesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "space_id", @operator = "=", value = spaceId },
    }));
}
