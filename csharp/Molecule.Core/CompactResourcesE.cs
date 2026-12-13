using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Molecule.Utilities;

namespace Molecule.Core;

// =========================================================================
// @molecule/api-resource-status-page
// =========================================================================

public sealed class StatusPageResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string ServicesTable = "services";
  public const string ChecksTable = "checks";
  public const string IncidentsTable = "incidents";
  public const string UptimeWindowsTable = "uptimeWindows";

  static readonly HashSet<string> AllowedMethods = new(StringComparer.Ordinal) { "GET", "HEAD", "POST" };
  static readonly HashSet<string> Severities = new(StringComparer.Ordinal) { "minor", "major", "critical" };
  static readonly HashSet<string> IncidentStatuses = new(StringComparer.Ordinal) { "investigating", "identified", "monitoring", "resolved" };
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static bool IsValidServiceUrl(string? raw)
  {
    if (string.IsNullOrEmpty(raw) || !Uri.TryCreate(raw, UriKind.Absolute, out var uri)) return false;
    return uri.Scheme is "http" or "https" && string.IsNullOrEmpty(uri.UserInfo);
  }

  public async Task<ResourceHttpResult> CreateServiceAsync(bool isAdmin, JsonObject? input)
  {
    if (!isAdmin) return new(403, "status.error.forbidden");
    var body = input ?? new JsonObject();
    var name = body["name"] is JsonValue nv && nv.TryGetValue<string>(out var ns) ? ns : null;
    var url = body["url"] is JsonValue uv && uv.TryGetValue<string>(out var us) ? us : null;
    if (name is null || !IsValidServiceUrl(url)) return new(400, "status.error.validationFailed");
    var method = body["method"]?.ToString() ?? "GET";
    if (!AllowedMethods.Contains(method)) return new(400, "status.error.validationFailed");

    var row = new JsonObject
    {
      ["name"] = name,
      ["url"] = url,
      ["method"] = method,
      ["expectedStatus"] = body.ContainsKey("expectedStatus") ? ResourceJsonHelper.ReadInt(body["expectedStatus"], 200) : 200,
      ["timeoutMs"] = body.ContainsKey("timeoutMs") ? ResourceJsonHelper.ReadInt(body["timeoutMs"], 10000) : 10000,
      ["intervalMs"] = body.ContainsKey("intervalMs") ? ResourceJsonHelper.ReadInt(body["intervalMs"], 60000) : 60000,
      ["enabled"] = body["enabled"] is JsonValue ev && ev.TryGetValue<bool>(out var eb) ? eb : true,
    };
    if (body["groupName"] is JsonValue gv && gv.TryGetValue<string>(out var gs)) row["groupName"] = gs;

    var created = await database.Create(ServicesTable, row);
    return new(201, null, new JsonObject { ["props"] = created.Data });
  }

  public async Task<ResourceHttpResult> GetStatusAsync()
  {
    var services = await database.FindMany(ServicesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "enabled", @operator = "=", value = true } },
      orderBy = new[] { new { field = "name", direction = "asc" } },
    }));

    var statuses = new JsonArray();
    var anyDown = false;
    var anyDegraded = false;
    foreach (var svc in services.OfType<JsonObject>())
    {
      var sid = svc["id"]!.ToString();
      var checks = await database.FindMany(ChecksTable, ResourceJsonHelper.ToElement(new
      {
        where = new[] { new { field = "serviceId", @operator = "=", value = sid } },
        orderBy = new[] { new { field = "checkedAt", direction = "desc" } },
        limit = 1,
      }));
      var latest = checks.Count > 0 ? checks[0] as JsonObject : null;
      var st = latest?["status"]?.ToString() ?? "unknown";
      if (st == "down") anyDown = true;
      else if (st == "degraded") anyDegraded = true;
      statuses.Add(new JsonObject
      {
        ["id"] = sid,
        ["name"] = svc["name"]?.ToString(),
        ["status"] = st,
        ["latencyMs"] = latest?["latencyMs"]?.DeepClone(),
      });
    }

    var overall = anyDown ? "down" : anyDegraded ? "degraded" : "operational";
    return new(200, null, new JsonObject
    {
      ["status"] = overall,
      ["services"] = statuses,
      ["checkedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
    });
  }

  public async Task<ResourceHttpResult> CreateIncidentAsync(bool isAdmin, JsonObject? input)
  {
    if (!isAdmin) return new(403, "status.error.forbidden");
    var body = input ?? new JsonObject();
    var serviceId = body["serviceId"]?.ToString();
    var title = body["title"] is JsonValue tv && tv.TryGetValue<string>(out var ts) ? ts : null;
    var severity = body["severity"]?.ToString();
    var status = body["status"]?.ToString();
    var startedAt = body["startedAt"]?.ToString();
    if (!Guid.TryParse(serviceId, out _)
      || title is null
      || severity is null || !Severities.Contains(severity)
      || status is null || !IncidentStatuses.Contains(status)
      || string.IsNullOrEmpty(startedAt))
    {
      return new(400, "status.error.validationFailed");
    }

    var svc = await database.FindById(ServicesTable, serviceId!);
    if (svc is null) return new(404, "status.error.serviceNotFound");

    var row = new JsonObject
    {
      ["serviceId"] = serviceId,
      ["title"] = title,
      ["severity"] = severity,
      ["status"] = status,
      ["autoDetected"] = body["autoDetected"] is JsonValue av && av.TryGetValue<bool>(out var ab) && ab,
      ["startedAt"] = startedAt,
    };
    if (body["description"] is JsonValue dv && dv.TryGetValue<string>(out var ds)) row["description"] = ds;
    var created = await database.Create(IncidentsTable, row);
    return new(201, null, new JsonObject { ["props"] = created.Data });
  }

  public async Task<ResourceHttpResult> UpdateIncidentAsync(bool isAdmin, string id, JsonObject? input)
  {
    if (!isAdmin) return new(403, "status.error.forbidden");
    var existing = await database.FindById(IncidentsTable, id);
    if (existing is null) return new(404, "status.error.incidentNotFound");
    var body = input ?? new JsonObject();
    if (body.ContainsKey("severity") && !Severities.Contains(body["severity"]?.ToString() ?? ""))
      return new(400, "status.error.validationFailed");
    if (body.ContainsKey("status") && !IncidentStatuses.Contains(body["status"]?.ToString() ?? ""))
      return new(400, "status.error.validationFailed");

    var patch = new JsonObject { ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    foreach (var k in new[] { "title", "description", "severity", "status", "resolvedAt" })
      if (body.ContainsKey(k)) patch[k] = body[k]?.DeepClone();

    var updated = await database.UpdateById(IncidentsTable, id, patch);
    return new(200, null, new JsonObject { ["props"] = updated.Data });
  }

  public async Task<ResourceHttpResult> GetUptimeAsync(string? serviceId = null)
  {
    var where = new List<object>();
    if (!string.IsNullOrEmpty(serviceId))
      where.Add(new { field = "serviceId", @operator = "=", value = serviceId });
    var windows = await database.FindMany(UptimeWindowsTable, ResourceJsonHelper.ToElement(new
    {
      where = where.Count > 0 ? where : null,
      orderBy = new[] { new { field = "serviceId", direction = "asc" } },
    }));
    return new(200, null, windows);
  }
}

// =========================================================================
// @molecule/api-resource-thread
// =========================================================================

public sealed class ThreadResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string ThreadsTable = "threads";
  public const string MessagesTable = "thread_messages";
  public const string ReadStatusTable = "thread_read_status";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public async Task<JsonObject> CreateThreadAsync(string creatorId, string title, string? resourceType = null, string? resourceId = null)
  {
    var created = await database.Create(ThreadsTable, new JsonObject
    {
      ["title"] = title,
      ["creatorId"] = creatorId,
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["closed"] = false,
    });
    return created.Data!;
  }

  public Task<JsonObject?> GetThreadByIdAsync(string threadId) => database.FindById(ThreadsTable, threadId);

  public async Task<JsonObject> GetThreadsAsync(string userId, string? resourceType = null, string? resourceId = null, bool? closed = null, int limit = 20, int offset = 0)
  {
    var where = new List<object> { new { field = "creatorId", @operator = "=", value = userId } };
    if (resourceType is not null) where.Add(new { field = "resourceType", @operator = "=", value = resourceType });
    if (resourceId is not null) where.Add(new { field = "resourceId", @operator = "=", value = resourceId });
    if (closed.HasValue) where.Add(new { field = "closed", @operator = "=", value = closed.Value });
    var data = await database.FindMany(ThreadsTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "updatedAt", direction = "desc" },
        new { field = "id", direction = "asc" },
      },
      limit,
      offset,
    }));
    var total = await database.Count(ThreadsTable, ResourceJsonHelper.ToElement(where));
    return new JsonObject { ["data"] = data, ["total"] = total, ["limit"] = limit, ["offset"] = offset };
  }

  public async Task<JsonObject?> UpdateThreadAsync(string threadId, string userId, string? title = null, bool? closed = null)
  {
    var existing = await database.FindById(ThreadsTable, threadId);
    if (existing is null || existing["creatorId"]?.ToString() != userId) return null;
    var patch = new JsonObject { ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    if (title is not null) patch["title"] = title;
    if (closed.HasValue) patch["closed"] = closed.Value;
    var updated = await database.UpdateById(ThreadsTable, threadId, patch);
    return updated.Data;
  }

  public async Task<bool> DeleteThreadAsync(string threadId, string userId)
  {
    var existing = await database.FindById(ThreadsTable, threadId);
    if (existing is null || existing["creatorId"]?.ToString() != userId) return false;
    await database.DeleteById(ThreadsTable, threadId);
    return true;
  }

  public async Task<JsonObject?> AddMessageAsync(string threadId, string userId, string body)
  {
    var thread = await database.FindById(ThreadsTable, threadId);
    if (thread is null || thread["closed"]?.GetValue<bool>() == true || thread["creatorId"]?.ToString() != userId)
      return null;
    var created = await database.Create(MessagesTable, new JsonObject
    {
      ["threadId"] = threadId,
      ["userId"] = userId,
      ["body"] = body,
      ["editedAt"] = null,
    });
    await database.UpdateById(ThreadsTable, threadId, new JsonObject { ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) });
    return created.Data;
  }

  public async Task<JsonObject> GetMessagesAsync(string threadId, int limit = 50, int offset = 0)
  {
    var where = new[] { new { field = "threadId", @operator = "=", value = threadId } };
    var data = await database.FindMany(MessagesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "createdAt", direction = "asc" },
        new { field = "id", direction = "asc" },
      },
      limit,
      offset,
    }));
    var total = await database.Count(MessagesTable, ResourceJsonHelper.ToElement(where));
    return new JsonObject { ["data"] = data, ["total"] = total, ["limit"] = limit, ["offset"] = offset };
  }

  public async Task<JsonObject?> UpdateMessageAsync(string messageId, string userId, string body)
  {
    var existing = await database.FindById(MessagesTable, messageId);
    if (existing is null || existing["userId"]?.ToString() != userId) return null;
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var updated = await database.UpdateById(MessagesTable, messageId, new JsonObject
    {
      ["body"] = body,
      ["editedAt"] = now,
      ["updatedAt"] = now,
    });
    return updated.Data;
  }

  public async Task<bool> DeleteMessageAsync(string messageId, string userId)
  {
    var existing = await database.FindById(MessagesTable, messageId);
    if (existing is null || existing["userId"]?.ToString() != userId) return false;
    await database.DeleteById(MessagesTable, messageId);
    return true;
  }

  public async Task<bool> MarkReadAsync(string threadId, string userId, string lastReadMessageId)
  {
    var thread = await database.FindOne(ThreadsTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = threadId },
      new { field = "creatorId", @operator = "=", value = userId },
    }));
    if (thread is null) return false;

    var msg = await database.FindOne(MessagesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = lastReadMessageId },
      new { field = "threadId", @operator = "=", value = threadId },
    }));
    if (msg is null) return false;

    var where = new[]
    {
      new { field = "threadId", @operator = "=", value = threadId },
      new { field = "userId", @operator = "=", value = userId },
    };
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var updated = await database.UpdateMany(ReadStatusTable, ResourceJsonHelper.ToElement(where), new JsonObject
    {
      ["lastReadMessageId"] = lastReadMessageId,
      ["updatedAt"] = now,
    });
    if (updated.Affected == 0)
    {
      await database.Create(ReadStatusTable, new JsonObject
      {
        ["threadId"] = threadId,
        ["userId"] = userId,
        ["lastReadMessageId"] = lastReadMessageId,
        ["updatedAt"] = now,
      });
    }
    return true;
  }

  public async Task<int> GetUnreadCountAsync(string userId)
  {
    var readStatuses = await database.FindMany(ReadStatusTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      limit = 1000,
    }));
    var threads = await database.FindMany(ThreadsTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "creatorId", @operator = "=", value = userId } },
      limit = 1000,
    }));

    var unread = 0;
    foreach (var thread in threads.OfType<JsonObject>())
    {
      var tid = thread["id"]!.ToString();
      var rs = readStatuses.OfType<JsonObject>().FirstOrDefault(x => x["threadId"]?.ToString() == tid);
      if (rs is not null)
      {
        var lastId = rs["lastReadMessageId"]?.ToString();
        var lastMsg = string.IsNullOrEmpty(lastId) ? null : await database.FindById(MessagesTable, lastId);
        if (lastMsg?["threadId"]?.ToString() == tid)
        {
          var newer = await database.Count(MessagesTable, ResourceJsonHelper.ToElement(new object[]
          {
            new { field = "threadId", @operator = "=", value = tid },
            new { field = "createdAt", @operator = ">", value = lastMsg["createdAt"]?.ToString() ?? "" },
          }));
          if (newer > 0) unread++;
          continue;
        }
      }
      var total = await database.Count(MessagesTable, ResourceJsonHelper.ToElement(new[]
      {
        new { field = "threadId", @operator = "=", value = tid },
      }));
      if (total > 0) unread++;
    }
    return unread;
  }
}

// =========================================================================
// @molecule/api-resource-version-history
// =========================================================================

public sealed record VersionOwnershipContext(string ResourceType, string ResourceId, string UserId);

public sealed class VersionOwnershipRegistry
{
  readonly ConcurrentDictionary<string, Func<VersionOwnershipContext, ValueTask<bool>>> resolvers = new(StringComparer.Ordinal);

  public void Register(string resourceType, Func<VersionOwnershipContext, ValueTask<bool>> resolver) =>
    resolvers[resourceType] = resolver;

  public Func<VersionOwnershipContext, ValueTask<bool>>? Get(string resourceType) =>
    resolvers.TryGetValue(resourceType, out var r) ? r : null;

  public bool Unregister(string resourceType) => resolvers.TryRemove(resourceType, out _);
  public void Clear() => resolvers.Clear();

  public async Task<bool> IsAuthorizedAsync(VersionOwnershipContext context)
  {
    if (!resolvers.TryGetValue(context.ResourceType, out var resolver)) return false;
    try { return await resolver(context); }
    catch { return false; }
  }
}

public sealed class VersionHistoryResourceService(DatabaseApi database, VersionOwnershipRegistry? registry = null)
{
  public const string Table = "versions";
  public VersionOwnershipRegistry Ownership { get; } = registry ?? new VersionOwnershipRegistry();

  public static JsonObject DiffSnapshots(JsonNode? before, JsonNode? after)
  {
    var changes = new JsonObject();
    if (before is null)
    {
      if (after is JsonObject ao)
      {
        foreach (var (k, v) in ao) changes[k] = new JsonObject { ["after"] = v?.DeepClone() };
      }
      else
      {
        changes["$value"] = new JsonObject { ["after"] = after?.DeepClone() };
      }
      return changes;
    }

    if (before is not JsonObject bo || after is not JsonObject aObj)
    {
      if (!JsonNode.DeepEquals(before, after))
        changes["$value"] = new JsonObject { ["before"] = before.DeepClone(), ["after"] = after?.DeepClone() };
      return changes;
    }

    var keys = new HashSet<string>(StringComparer.Ordinal);
    foreach (var (k, _) in bo) keys.Add(k);
    foreach (var (k, _) in aObj) keys.Add(k);

    foreach (var k in keys)
    {
      var hasB = bo.ContainsKey(k);
      var hasA = aObj.ContainsKey(k);
      var bv = hasB ? bo[k] : null;
      var av = hasA ? aObj[k] : null;
      if (hasB == hasA && JsonNode.DeepEquals(bv, av)) continue;
      var diff = new JsonObject();
      if (hasB) diff["before"] = bv?.DeepClone();
      if (hasA) diff["after"] = av?.DeepClone();
      changes[k] = diff;
    }
    return changes;
  }

  public async Task<JsonObject> CreateVersionAsync(string resourceType, string resourceId, JsonNode? snapshot, string? userId = null, string? reason = null)
  {
    var previous = await GetLatestVersionAsync(resourceType, resourceId);
    var nextVersion = previous is not null ? ResourceJsonHelper.ReadInt(previous["version"]) + 1 : 1;
    var changes = previous is not null ? DiffSnapshots(previous["snapshot"], snapshot) : null;
    var created = await database.Create(Table, new JsonObject
    {
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["version"] = nextVersion,
      ["userId"] = userId,
      ["snapshot"] = snapshot?.DeepClone(),
      ["changes"] = changes,
      ["reason"] = reason,
    });
    return created.Data ?? throw new InvalidOperationException("Failed to create version");
  }

  public async Task<JsonObject?> GetLatestVersionAsync(string resourceType, string resourceId)
  {
    var rows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "resourceType", @operator = "=", value = resourceType },
        new { field = "resourceId", @operator = "=", value = resourceId },
      },
      orderBy = new[] { new { field = "version", direction = "desc" } },
      limit = 1,
    }));
    return rows.Count > 0 ? rows[0] as JsonObject : null;
  }

  public async Task<JsonObject> GetVersionsForResourceAsync(string resourceType, string resourceId, int limit = 20, int offset = 0)
  {
    var where = new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    };
    var data = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "version", direction = "desc" } },
      limit,
      offset,
    }));
    var total = await database.Count(Table, ResourceJsonHelper.ToElement(where));
    return new JsonObject { ["data"] = data, ["total"] = total, ["limit"] = limit, ["offset"] = offset };
  }

  public Task<JsonObject?> GetVersionByIdAsync(string versionId) => database.FindById(Table, versionId);

  public Task<JsonObject?> GetVersionByNumberAsync(string resourceType, string resourceId, int version) =>
    database.FindOne(Table, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
      new { field = "version", @operator = "=", value = version },
    }));

  public async Task<JsonObject?> DiffVersionsAsync(string fromVersionId, string toVersionId)
  {
    var a = await GetVersionByIdAsync(fromVersionId);
    var b = await GetVersionByIdAsync(toVersionId);
    if (a is null || b is null) return null;
    if (a["resourceType"]?.ToString() != b["resourceType"]?.ToString()
      || a["resourceId"]?.ToString() != b["resourceId"]?.ToString())
      return null;
    var va = ResourceJsonHelper.ReadInt(a["version"]);
    var vb = ResourceJsonHelper.ReadInt(b["version"]);
    var (from, to) = va <= vb ? (a, b) : (b, a);
    return new JsonObject
    {
      ["from"] = from.DeepClone(),
      ["to"] = to.DeepClone(),
      ["changes"] = DiffSnapshots(from["snapshot"], to["snapshot"]),
    };
  }

  public async Task<JsonObject?> RestoreVersionAsync(string versionId, string? userId, string? reason = null)
  {
    var target = await GetVersionByIdAsync(versionId);
    if (target is null) return null;
    var ver = ResourceJsonHelper.ReadInt(target["version"]);
    return await CreateVersionAsync(
      target["resourceType"]!.ToString(),
      target["resourceId"]!.ToString(),
      target["snapshot"],
      userId,
      reason ?? $"Restored from version {ver}");
  }

  public async Task<long> DeleteVersionsForResourceAsync(string resourceType, string resourceId)
  {
    var res = await database.DeleteMany(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    }));
    return res.Affected;
  }

  public Task<long> GetVersionCountAsync(string resourceType, string resourceId) =>
    database.Count(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    }));
}

// =========================================================================
// @molecule/api-resource-workspace
// =========================================================================

public sealed class WorkspaceError(string code) : Exception(code)
{
  public string Code { get; } = code;
}

public sealed class WorkspaceResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string WorkspacesTable = "workspaces";
  public const string MembersTable = "workspace_members";
  public const string InvitesTable = "workspace_invites";
  public const long DefaultInviteTtlMs = 7L * 24 * 60 * 60 * 1000;
  public const long MaxInviteTtlMs = 3_153_600_000_000L;

  public static readonly string[] WorkspaceRoles = ["member", "admin", "owner"];
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static string Slugify(string input) => Slugs.Slugify(input, new(MaxLength: 255));

  public static bool RoleAtLeast(string actual, string required) =>
    Array.IndexOf(WorkspaceRoles, actual) >= Array.IndexOf(WorkspaceRoles, required);

  public static string GenerateInviteToken() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));

  async Task RequireAvailableSlugAsync(string slug, string? exceptId = null)
  {
    var existing = await database.FindOne(WorkspacesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "slug", @operator = "=", value = slug },
    }));
    if (existing is not null && existing["id"]?.ToString() != exceptId)
      throw new WorkspaceError("workspace.error.slugTaken");
  }

  public async Task<JsonObject> CreateWorkspaceAsync(string ownerId, string name, string? explicitSlug = null)
  {
    var slug = explicitSlug ?? await Slugs.UniqueSlug(name, async candidate =>
    {
      var found = await database.FindOne(WorkspacesTable, ResourceJsonHelper.ToElement(new[]
      {
        new { field = "slug", @operator = "=", value = candidate },
      }));
      return found is not null;
    }, new(MaxLength: 255));
    if (explicitSlug is not null) await RequireAvailableSlugAsync(slug);

    var created = await database.Create(WorkspacesTable, new JsonObject
    {
      ["ownerId"] = ownerId,
      ["name"] = name,
      ["slug"] = slug,
      ["deletedAt"] = null,
    });
    var ws = created.Data!;
    await database.Create(MembersTable, new JsonObject
    {
      ["workspaceId"] = ws["id"]!.ToString(),
      ["userId"] = ownerId,
      ["role"] = "owner",
    });
    return ws;
  }

  public async Task<JsonObject?> GetWorkspaceAsync(string id)
  {
    var ws = await database.FindOne(WorkspacesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = id },
    }));
    return ws is null || ws["deletedAt"] is not null ? null : ws;
  }

  public async Task<JsonObject> UpdateWorkspaceAsync(string id, JsonObject patch)
  {
    var slug = patch["slug"]?.ToString();
    if (!string.IsNullOrEmpty(slug)) await RequireAvailableSlugAsync(slug, id);
    var updated = await database.UpdateById(WorkspacesTable, id, patch);
    return updated.Data!;
  }

  public async Task DeleteWorkspaceAsync(string id)
  {
    await database.UpdateById(WorkspacesTable, id, new JsonObject { ["deletedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) });
    await database.DeleteMany(MembersTable, ResourceJsonHelper.ToElement(new[] { new { field = "workspaceId", @operator = "=", value = id } }));
    await database.DeleteMany(InvitesTable, ResourceJsonHelper.ToElement(new[] { new { field = "workspaceId", @operator = "=", value = id } }));
  }

  public async Task<JsonObject> ListWorkspacesForUserAsync(string userId, int limit = 20, int offset = 0)
  {
    var memberships = await database.FindMany(MembersTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
    }));
    var ids = memberships.OfType<JsonObject>().Select(m => m["workspaceId"]!.ToString()).ToArray();
    if (ids.Length == 0)
      return new JsonObject { ["data"] = new JsonArray(), ["total"] = 0, ["limit"] = limit, ["offset"] = offset };

    var where = new object[]
    {
      new { field = "id", @operator = "in", value = ids },
      new { field = "deletedAt", @operator = "is_null" },
    };
    var data = await database.FindMany(WorkspacesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "createdAt", direction = "desc" },
        new { field = "id", direction = "asc" },
      },
      limit,
      offset,
    }));
    var total = await database.Count(WorkspacesTable, ResourceJsonHelper.ToElement(where));
    return new JsonObject { ["data"] = data, ["total"] = total, ["limit"] = limit, ["offset"] = offset };
  }

  public Task<JsonObject?> GetMembershipAsync(string workspaceId, string userId) =>
    database.FindOne(MembersTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "workspaceId", @operator = "=", value = workspaceId },
      new { field = "userId", @operator = "=", value = userId },
    }));

  public async Task<JsonObject> AssertMemberAsync(string workspaceId, string userId, string minRole = "member")
  {
    var membership = await GetMembershipAsync(workspaceId, userId) ?? throw new WorkspaceError("workspace.error.notAMember");
    if (!RoleAtLeast(membership["role"]!.ToString(), minRole))
      throw new WorkspaceError("workspace.error.insufficientRole");
    return membership;
  }

  public static void AssertCanGrantRole(string callerRole, string targetRole)
  {
    if (!RoleAtLeast(callerRole, targetRole))
      throw new WorkspaceError("workspace.error.cannotGrantHigherRole");
  }

  async Task RetainWorkspaceOwnerAsync(string workspaceId, string existingRole, string? nextRole = null)
  {
    if (existingRole != "owner" || nextRole == "owner") return;
    var owners = await database.FindMany(MembersTable, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "workspaceId", @operator = "=", value = workspaceId },
        new { field = "role", @operator = "=", value = "owner" },
      },
      limit = 2,
    }));
    if (owners.Count <= 1) throw new WorkspaceError("workspace.error.lastOwner");
  }

  public async Task<JsonObject> UpdateMemberRoleAsync(string workspaceId, string userId, string role, string callerRole)
  {
    AssertCanGrantRole(callerRole, role);
    var membership = await GetMembershipAsync(workspaceId, userId) ?? throw new WorkspaceError("workspace.error.notAMember");
    AssertCanGrantRole(callerRole, membership["role"]!.ToString());
    await RetainWorkspaceOwnerAsync(workspaceId, membership["role"]!.ToString(), role);
    await database.UpdateMany(MembersTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "workspaceId", @operator = "=", value = workspaceId },
      new { field = "userId", @operator = "=", value = userId },
    }), new JsonObject { ["role"] = role });
    var copy = membership.DeepClone().AsObject();
    copy["role"] = role;
    return copy;
  }

  public async Task RemoveMemberAsync(string workspaceId, string userId, string? callerRole = null)
  {
    var membership = await GetMembershipAsync(workspaceId, userId);
    if (membership is null) return;
    if (callerRole is not null) AssertCanGrantRole(callerRole, membership["role"]!.ToString());
    await RetainWorkspaceOwnerAsync(workspaceId, membership["role"]!.ToString());
    await database.DeleteMany(MembersTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "workspaceId", @operator = "=", value = workspaceId },
      new { field = "userId", @operator = "=", value = userId },
    }));
  }

  public async Task<JsonObject> InviteMemberAsync(string workspaceId, string email, string callerRole, string role = "member", long ttlMs = DefaultInviteTtlMs)
  {
    AssertCanGrantRole(callerRole, role);
    var now = time.GetUtcNow();
    var existing = await database.FindOne(InvitesTable, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "workspaceId", @operator = "=", value = workspaceId },
      new { field = "email", @operator = "=", value = email },
      new { field = "acceptedAt", @operator = "is_null" },
    }));
    if (existing is not null
      && DateTimeOffset.TryParse(existing["expiresAt"]?.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var exp)
      && exp > now)
    {
      AssertCanGrantRole(callerRole, existing["role"]!.ToString());
      return existing;
    }

    var safeTtl = ttlMs > 0 ? Math.Min(ttlMs, MaxInviteTtlMs) : DefaultInviteTtlMs;
    var created = await database.Create(InvitesTable, new JsonObject
    {
      ["workspaceId"] = workspaceId,
      ["email"] = email,
      ["role"] = role,
      ["token"] = GenerateInviteToken(),
      ["expiresAt"] = ResourceJsonHelper.IsoUtc(now.AddMilliseconds(safeTtl)),
      ["acceptedAt"] = null,
    });
    return created.Data!;
  }

  public async Task<JsonObject?> GetPendingInviteAsync(string token)
  {
    var invite = await database.FindOne(InvitesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "token", @operator = "=", value = token },
    }));
    if (invite is null || invite["acceptedAt"] is not null) return null;
    if (!DateTimeOffset.TryParse(invite["expiresAt"]?.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var exp)
      || exp <= time.GetUtcNow())
      return null;
    return invite;
  }

  public async Task<JsonObject> AcceptInviteAsync(string token, string userId)
  {
    var invite = await GetPendingInviteAsync(token) ?? throw new WorkspaceError("workspace.error.invalidInvite");
    var account = await database.FindById("users", userId);
    var accEmail = account?["email"]?.ToString()?.Trim();
    if (string.IsNullOrEmpty(accEmail)
      || !string.Equals(accEmail, invite["email"]!.ToString().Trim(), StringComparison.OrdinalIgnoreCase))
      throw new WorkspaceError("workspace.error.invalidInvite");

    var workspaceId = invite["workspaceId"]!.ToString();
    if (await GetWorkspaceAsync(workspaceId) is null)
      throw new WorkspaceError("workspace.error.invalidInvite");

    var nowIso = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var claim = await database.UpdateMany(InvitesTable, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "id", @operator = "=", value = invite["id"]!.ToString() },
      new { field = "acceptedAt", @operator = "is_null" },
      new { field = "expiresAt", @operator = ">", value = nowIso },
    }), new JsonObject { ["acceptedAt"] = nowIso });
    if (claim.Affected != 1) throw new WorkspaceError("workspace.error.invalidInvite");

    var existing = await GetMembershipAsync(workspaceId, userId);
    if (existing is not null) return existing;

    var created = await database.Create(MembersTable, new JsonObject
    {
      ["workspaceId"] = workspaceId,
      ["userId"] = userId,
      ["role"] = invite["role"]!.ToString(),
    });
    return created.Data!;
  }
}
