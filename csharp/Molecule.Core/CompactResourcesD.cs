using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

// =========================================================================
// @molecule/api-resource-share
// =========================================================================

public sealed class ShareResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string SharesTable = "resource-shares";
  public const string LinksTable = "resource-share-links";

  public static readonly string[] ShareRoles = ["viewer", "commenter", "editor", "owner"];
  readonly TimeProvider time = clock ?? TimeProvider.System;

  static int RoleRank(string role) => Array.IndexOf(ShareRoles, role);

  public static int CompareRoles(string a, string b) => RoleRank(a) - RoleRank(b);

  public static bool RoleSatisfies(string role, string required) => RoleRank(role) >= RoleRank(required);

  public static bool IsExpired(string? timestamp, DateTimeOffset? now = null)
  {
    if (string.IsNullOrEmpty(timestamp)) return false;
    if (!DateTimeOffset.TryParse(timestamp, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var parsed))
      return true;
    return parsed <= (now ?? DateTimeOffset.UtcNow);
  }

  public static string GenerateSlug() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));

  public async Task<JsonObject> GrantShareAsync(
    string resourceType,
    string resourceId,
    string principalType,
    string principalId,
    string role,
    string? expiresAt = null,
    string? grantedBy = null)
  {
    var identity = new object[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
      new { field = "principalType", @operator = "=", value = principalType },
      new { field = "principalId", @operator = "=", value = principalId },
    };
    var changes = new JsonObject { ["role"] = role, ["expiresAt"] = expiresAt };
    var existing = await database.FindOne(SharesTable, ResourceJsonHelper.ToElement(identity));
    if (existing is not null)
    {
      var updated = await database.UpdateById(SharesTable, existing["id"]!.ToString(), changes);
      if (updated.Data is not null) return updated.Data;
    }

    var created = await database.Create(SharesTable, new JsonObject
    {
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["principalType"] = principalType,
      ["principalId"] = principalId,
      ["grantedBy"] = grantedBy,
      ["role"] = role,
      ["expiresAt"] = expiresAt,
    });
    return created.Data!;
  }

  public Task<JsonObject?> GetShareByIdAsync(string id) =>
    database.FindOne(SharesTable, ResourceJsonHelper.ToElement(new[] { new { field = "id", @operator = "=", value = id } }));

  public async Task<JsonObject?> UpdateShareAsync(string id, string? role = null, bool hasExpiresAt = false, string? expiresAt = null)
  {
    var patch = new JsonObject();
    if (role is not null) patch["role"] = role;
    if (hasExpiresAt) patch["expiresAt"] = expiresAt;
    if (patch.Count == 0) return await GetShareByIdAsync(id);
    var updated = await database.UpdateById(SharesTable, id, patch);
    return updated.Data;
  }

  public Task RevokeShareAsync(string resourceType, string resourceId, string principalType, string principalId) =>
    database.DeleteMany(SharesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
      new { field = "principalType", @operator = "=", value = principalType },
      new { field = "principalId", @operator = "=", value = principalId },
    }));

  public Task RevokeShareByIdAsync(string id) =>
    database.DeleteMany(SharesTable, ResourceJsonHelper.ToElement(new[] { new { field = "id", @operator = "=", value = id } }));

  public async Task<JsonObject> ListSharesAsync(string resourceType, string resourceId, string? principalType = null, int limit = 50, int offset = 0)
  {
    var where = new List<object>
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    };
    if (!string.IsNullOrEmpty(principalType))
      where.Add(new { field = "principalType", @operator = "=", value = principalType });
    var data = await database.FindMany(SharesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit,
      offset,
    }));
    var total = await database.Count(SharesTable, ResourceJsonHelper.ToElement(where));
    return new JsonObject { ["data"] = data, ["total"] = total, ["limit"] = limit, ["offset"] = offset };
  }

  public async Task<JsonArray> ListSharesForUserAsync(string userId)
  {
    var now = time.GetUtcNow();
    var rows = await database.FindMany(SharesTable, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "principalType", @operator = "=", value = "user" },
        new { field = "principalId", @operator = "=", value = userId },
      },
    }));
    var active = new JsonArray();
    foreach (var row in rows.OfType<JsonObject>())
      if (!IsExpired(row["expiresAt"]?.ToString(), now)) active.Add(row.DeepClone());
    return active;
  }

  public async Task<string?> GetPrincipalRoleAsync(string resourceType, string resourceId, string principalType, string principalId)
  {
    var share = await database.FindOne(SharesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
      new { field = "principalType", @operator = "=", value = principalType },
      new { field = "principalId", @operator = "=", value = principalId },
    }));
    if (share is null || IsExpired(share["expiresAt"]?.ToString(), time.GetUtcNow())) return null;
    return share["role"]?.ToString();
  }

  public async Task<string?> GetEffectiveRoleAsync(string resourceType, string resourceId, string? userId, IEnumerable<string>? teamIds = null)
  {
    var candidates = new List<string>();
    if (!string.IsNullOrEmpty(userId))
    {
      var ur = await GetPrincipalRoleAsync(resourceType, resourceId, "user", userId);
      if (ur is not null) candidates.Add(ur);
    }
    if (teamIds is not null)
    {
      foreach (var tid in teamIds)
      {
        var tr = await GetPrincipalRoleAsync(resourceType, resourceId, "team", tid);
        if (tr is not null) candidates.Add(tr);
      }
    }
    var pr = await GetPrincipalRoleAsync(resourceType, resourceId, "public", "*");
    if (pr is not null) candidates.Add(pr);
    if (candidates.Count == 0) return null;
    var best = candidates[0];
    foreach (var c in candidates.Skip(1)) if (CompareRoles(c, best) > 0) best = c;
    return best;
  }

  public async Task<bool> CanAccessAsync(string resourceType, string resourceId, string required, string? userId, IEnumerable<string>? teamIds = null)
  {
    var role = await GetEffectiveRoleAsync(resourceType, resourceId, userId, teamIds);
    return role is not null && RoleSatisfies(role, required);
  }

  public async Task<JsonObject> CreateShareLinkAsync(string resourceType, string resourceId, string role, string? expiresAt = null, string? createdBy = null)
  {
    var created = await database.Create(LinksTable, new JsonObject
    {
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["slug"] = GenerateSlug(),
      ["role"] = role,
      ["createdBy"] = createdBy,
      ["expiresAt"] = expiresAt,
      ["revokedAt"] = null,
    });
    return created.Data!;
  }

  public Task<JsonObject?> GetShareLinkByIdAsync(string id) =>
    database.FindOne(LinksTable, ResourceJsonHelper.ToElement(new[] { new { field = "id", @operator = "=", value = id } }));

  public async Task<JsonObject?> RevokeShareLinkAsync(string id)
  {
    await database.UpdateMany(LinksTable, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "id", @operator = "=", value = id },
      new { field = "revokedAt", @operator = "is_null" },
    }), new JsonObject { ["revokedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) });
    return await GetShareLinkByIdAsync(id);
  }

  public Task<JsonArray> ListShareLinksAsync(string resourceType, string resourceId) =>
    database.FindMany(LinksTable, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "resourceType", @operator = "=", value = resourceType },
        new { field = "resourceId", @operator = "=", value = resourceId },
      },
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
    }));

  public async Task<JsonObject?> ResolveShareLinkAsync(string slug)
  {
    var link = await database.FindOne(LinksTable, ResourceJsonHelper.ToElement(new[] { new { field = "slug", @operator = "=", value = slug } }));
    if (link is null || link["revokedAt"] is not null || IsExpired(link["expiresAt"]?.ToString(), time.GetUtcNow()))
      return null;
    return link;
  }
}

// =========================================================================
// @molecule/api-resource-subscriber
// =========================================================================

public sealed class SubscriberResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "subscribers";
  static readonly HashSet<string> Channels = new(StringComparer.Ordinal) { "email", "sms", "webhook" };
  static readonly HashSet<string> Statuses = new(StringComparer.Ordinal) { "pending", "confirmed", "unsubscribed" };
  static readonly Regex EmailRegex = new(@"^[^\s@]+@[^\s@]+\.[^\s@]+$", RegexOptions.CultureInvariant);
  static readonly Regex PhoneRegex = new(@"^\+?[1-9]\d{6,14}$", RegexOptions.CultureInvariant);
  static readonly Regex UrlRegex = new(@"^https?://.+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static string GenerateToken(int byteLength = 32) =>
    Convert.ToBase64String(RandomNumberGenerator.GetBytes(byteLength)).TrimEnd('=').Replace('+', '-').Replace('/', '_');

  public static bool IsSubscriberChannel(string? value) => value is not null && Channels.Contains(value);
  public static bool IsSubscriberStatus(string? value) => value is not null && Statuses.Contains(value);

  public static bool IsValidAddress(string channel, string? address) =>
    !string.IsNullOrEmpty(address) && channel switch
    {
      "email" => EmailRegex.IsMatch(address),
      "sms" => PhoneRegex.IsMatch(address),
      "webhook" => UrlRegex.IsMatch(address),
      _ => false,
    };

  public static JsonObject? ParseMetadata(JsonNode? raw)
  {
    if (raw is null) return null;
    if (raw is JsonObject o) return o.DeepClone().AsObject();
    if (raw is JsonValue jv && jv.TryGetValue<string>(out var s))
    {
      try { return JsonNode.Parse(s) as JsonObject; }
      catch { return null; }
    }
    return null;
  }

  public static JsonObject ToPublicSubscriber(JsonObject row) => new()
  {
    ["id"] = row["id"]?.ToString(),
    ["channel"] = row["channel"]?.ToString(),
    ["address"] = row["address"]?.ToString(),
    ["topic"] = row["topic"]?.DeepClone(),
    ["status"] = row["status"]?.ToString(),
    ["metadata"] = ParseMetadata(row["metadata"]),
    ["confirmedAt"] = row["confirmedAt"]?.DeepClone(),
    ["unsubscribedAt"] = row["unsubscribedAt"]?.DeepClone(),
    ["createdAt"] = row["createdAt"]?.ToString(),
    ["updatedAt"] = row["updatedAt"]?.ToString(),
  };

  public async Task<ResourceHttpResult> SubscribeAsync(JsonObject? input)
  {
    var channel = input?["channel"]?.ToString();
    if (!IsSubscriberChannel(channel)) return new(400, "subscriber.error.invalidChannel");
    var address = input?["address"]?.ToString();
    if (!IsValidAddress(channel!, address)) return new(400, "subscriber.error.invalidAddress");

    var rawTopic = input?["topic"]?.ToString();
    var topic = string.IsNullOrEmpty(rawTopic) ? null : rawTopic;

    var where = new List<object>
    {
      new { field = "channel", @operator = "=", value = channel! },
      new { field = "address", @operator = "=", value = address! },
      topic is null
        ? (object)new { field = "topic", @operator = "is_null" }
        : new { field = "topic", @operator = "=", value = topic },
    };
    var existing = await database.FindOne(Table, ResourceJsonHelper.ToElement(where));
    if (existing is not null) return new(409, "subscriber.error.alreadyExists");

    var confirmToken = GenerateToken();
    var unsubscribeToken = GenerateToken();
    var created = await database.Create(Table, new JsonObject
    {
      ["channel"] = channel,
      ["address"] = address,
      ["topic"] = topic,
      ["status"] = "pending",
      ["confirmToken"] = confirmToken,
      ["unsubscribeToken"] = unsubscribeToken,
      ["metadata"] = input?["metadata"] is JsonObject m ? m.ToJsonString() : null,
      ["confirmedAt"] = null,
      ["unsubscribedAt"] = null,
    });
    return new(201, null, new JsonObject
    {
      ["subscriber"] = ToPublicSubscriber(created.Data!),
      ["confirmToken"] = confirmToken,
      ["unsubscribeToken"] = unsubscribeToken,
    });
  }

  public async Task<ResourceHttpResult> SubscribeAsAdminAsync(string? userId, bool isAdmin, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!isAdmin) return new(403, "subscriber.error.forbidden");
    return await SubscribeAsync(input);
  }

  public async Task<ResourceHttpResult> ConfirmAsync(string? token)
  {
    if (string.IsNullOrEmpty(token)) return new(400, "subscriber.error.tokenRequired");
    var row = await database.FindOne(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "confirmToken", @operator = "=", value = token },
    }));
    if (row is null) return new(404, "subscriber.error.invalidToken");
    var status = row["status"]?.ToString();
    if (status == "unsubscribed") return new(409, "subscriber.error.alreadyUnsubscribed");
    if (status == "confirmed") return new(200, null, ToPublicSubscriber(row));

    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    await database.UpdateById(Table, row["id"]!.ToString(), new JsonObject
    {
      ["status"] = "confirmed",
      ["confirmedAt"] = now,
      ["updatedAt"] = now,
    });
    var copy = row.DeepClone().AsObject();
    copy["status"] = "confirmed";
    copy["confirmedAt"] = now;
    copy["updatedAt"] = now;
    return new(200, null, ToPublicSubscriber(copy));
  }

  public async Task<ResourceHttpResult> UnsubscribeAsync(string? token)
  {
    if (string.IsNullOrEmpty(token)) return new(400, "subscriber.error.unsubscribeTokenRequired");
    var row = await database.FindOne(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "unsubscribeToken", @operator = "=", value = token },
    }));
    if (row is null) return new(404, "subscriber.error.unsubscribeTokenInvalid");
    if (row["status"]?.ToString() == "unsubscribed") return new(200, null, ToPublicSubscriber(row));

    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    await database.UpdateById(Table, row["id"]!.ToString(), new JsonObject
    {
      ["status"] = "unsubscribed",
      ["unsubscribedAt"] = now,
      ["updatedAt"] = now,
    });
    var copy = row.DeepClone().AsObject();
    copy["status"] = "unsubscribed";
    copy["unsubscribedAt"] = now;
    copy["updatedAt"] = now;
    return new(200, null, ToPublicSubscriber(copy));
  }
}

// =========================================================================
// @molecule/api-resource-template
// =========================================================================

public sealed class TemplateConflictException(string message) : Exception(message)
{
  public string Code => "conflict";
}

public sealed class TemplateResourceService(DatabaseApi database)
{
  public const string Table = "resource-templates";
  public const int MaxListLimit = 500;
  static readonly Regex PlaceholderRegex = new(@"\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}", RegexOptions.CultureInvariant);

  static string PrimitiveToString(JsonNode? node)
  {
    if (node is null) return "";
    if (node is JsonValue jv)
    {
      if (jv.TryGetValue<string>(out var s)) return s;
      if (jv.TryGetValue<bool>(out var b)) return b ? "true" : "false";
      if (jv.TryGetValue<long>(out var l)) return l.ToString(CultureInfo.InvariantCulture);
      if (jv.TryGetValue<double>(out var d)) return d.ToString(CultureInfo.InvariantCulture);
    }
    return node.ToJsonString();
  }

  public static string SubstituteString(string input, JsonObject variables, List<string>? missing = null)
  {
    missing ??= [];
    return PlaceholderRegex.Replace(input, match =>
    {
      var name = match.Groups[1].Value;
      if (!variables.ContainsKey(name))
      {
        if (!missing.Contains(name, StringComparer.Ordinal)) missing.Add(name);
        return match.Value;
      }
      var val = variables[name];
      return val is null ? "" : PrimitiveToString(val);
    });
  }

  public static JsonNode? Substitute(JsonNode? value, JsonObject variables, List<string>? missing = null)
  {
    missing ??= [];
    if (value is null) return null;
    if (value is JsonValue jv && jv.TryGetValue<string>(out var s))
      return JsonValue.Create(SubstituteString(s, variables, missing));
    if (value is JsonArray arr)
    {
      var outArr = new JsonArray();
      foreach (var item in arr) outArr.Add(Substitute(item, variables, missing));
      return outArr;
    }
    if (value is JsonObject obj)
    {
      var outObj = new JsonObject();
      foreach (var (k, v) in obj) outObj[k] = Substitute(v, variables, missing);
      return outObj;
    }
    return value.DeepClone();
  }

  public static JsonObject MergeVariableValues(JsonArray? declared, JsonObject? supplied = null)
  {
    var merged = new JsonObject();
    if (declared is not null)
    {
      foreach (var decl in declared.OfType<JsonObject>())
      {
        if (decl.ContainsKey("defaultValue"))
        {
          var name = decl["name"]!.ToString();
          merged[name] = decl["defaultValue"]?.DeepClone();
        }
      }
    }
    if (supplied is not null)
    {
      foreach (var (k, v) in supplied) merged[k] = v?.DeepClone();
    }
    return merged;
  }

  public static JsonObject InstantiateTemplate(JsonObject template, JsonObject? variables = null)
  {
    var declared = template["variables"] as JsonArray ?? new JsonArray();
    var resolved = MergeVariableValues(declared, variables);
    var missing = new List<string>();
    var payload = Substitute(template["snapshot"], resolved, missing);

    foreach (var decl in declared.OfType<JsonObject>())
    {
      var required = decl["required"] is JsonValue rv && rv.TryGetValue<bool>(out var rb) && rb;
      var name = decl["name"]!.ToString();
      if (required && (!resolved.ContainsKey(name) || resolved[name] is null) && !missing.Contains(name, StringComparer.Ordinal))
        missing.Add(name);
    }

    return new JsonObject
    {
      ["payload"] = payload,
      ["resolvedVariables"] = resolved,
      ["missingVariables"] = new JsonArray(missing.Select(x => JsonValue.Create(x)).ToArray()),
    };
  }

  public async Task<JsonObject> CreateTemplateAsync(JsonObject input)
  {
    var resourceType = input["resourceType"]!.ToString();
    var slug = input["slug"]!.ToString();
    var existing = await database.FindOne(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "slug", @operator = "=", value = slug },
    }));
    if (existing is not null) throw new TemplateConflictException("template already exists");

    var created = await database.Create(Table, new JsonObject
    {
      ["resourceType"] = resourceType,
      ["slug"] = slug,
      ["name"] = input["name"]!.ToString(),
      ["description"] = input["description"]?.DeepClone(),
      ["snapshot"] = input["snapshot"]?.DeepClone(),
      ["variables"] = (input["variables"] as JsonArray)?.DeepClone() ?? new JsonArray(),
      ["tags"] = (input["tags"] as JsonArray)?.DeepClone() ?? new JsonArray(),
      ["version"] = 1,
      ["isPublic"] = input["isPublic"] is JsonValue pv && pv.TryGetValue<bool>(out var pb) && pb,
      ["createdBy"] = input["createdBy"]?.DeepClone(),
    });
    return created.Data!;
  }

  public async Task<JsonObject?> UpdateTemplateAsync(string id, JsonObject patch)
  {
    var existing = await GetTemplateAsync(id);
    if (existing is null) return null;
    var next = new JsonObject();
    foreach (var k in new[] { "name", "description", "snapshot", "variables", "tags", "isPublic" })
      if (patch.ContainsKey(k)) next[k] = patch[k]?.DeepClone();
    if (next.Count == 0) return existing;
    next["version"] = ResourceJsonHelper.ReadInt(existing["version"], 1) + 1;
    var updated = await database.UpdateById(Table, id, next);
    return updated.Data;
  }

  public Task<JsonObject?> GetTemplateAsync(string id) =>
    database.FindOne(Table, ResourceJsonHelper.ToElement(new[] { new { field = "id", @operator = "=", value = id } }));

  public Task<JsonObject?> GetTemplateBySlugAsync(string resourceType, string slug) =>
    database.FindOne(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "slug", @operator = "=", value = slug },
    }));

  public async Task<JsonObject> ListTemplatesAsync(
    string? resourceType = null,
    string? createdBy = null,
    string? viewerId = null,
    bool publicOnly = false,
    IEnumerable<string>? tags = null,
    int limit = 50,
    int offset = 0)
  {
    var clampedLimit = Math.Min(MaxListLimit, Math.Max(1, limit));
    var baseWhere = new List<object>();
    if (!string.IsNullOrEmpty(resourceType))
      baseWhere.Add(new { field = "resourceType", @operator = "=", value = resourceType });
    if (!string.IsNullOrEmpty(createdBy))
      baseWhere.Add(new { field = "createdBy", @operator = "=", value = createdBy });

    var publicWhere = new List<object>(baseWhere) { new { field = "isPublic", @operator = "=", value = true } };
    var fetchLimit = Math.Max(clampedLimit + offset, 200);
    var publicRows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = publicWhere,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit = fetchLimit,
      offset = 0,
    }));

    var byId = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
    foreach (var row in publicRows.OfType<JsonObject>()) byId[row["id"]!.ToString()] = row;

    var includeOwn = !publicOnly && !string.IsNullOrEmpty(viewerId) && (createdBy is null || createdBy == viewerId);
    if (includeOwn)
    {
      var ownWhere = new List<object>(baseWhere) { new { field = "createdBy", @operator = "=", value = viewerId! } };
      var ownRows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
      {
        where = ownWhere,
        orderBy = new[] { new { field = "createdAt", direction = "desc" } },
        limit = fetchLimit,
        offset = 0,
      }));
      foreach (var row in ownRows.OfType<JsonObject>()) byId[row["id"]!.ToString()] = row;
    }

    var merged = byId.Values.ToList();
    var tagSet = tags?.ToHashSet(StringComparer.Ordinal);
    if (tagSet is { Count: > 0 })
    {
      merged = merged.Where(r =>
        r["tags"] is JsonArray arr && arr.Any(x => x is not null && tagSet.Contains(x.ToString()))).ToList();
    }

    merged.Sort((a, b) => string.CompareOrdinal(b["createdAt"]?.ToString() ?? "", a["createdAt"]?.ToString() ?? ""));
    var page = new JsonArray();
    foreach (var item in merged.Skip(offset).Take(clampedLimit)) page.Add(item.DeepClone());
    return new JsonObject
    {
      ["data"] = page,
      ["total"] = merged.Count,
      ["limit"] = clampedLimit,
      ["offset"] = offset,
    };
  }

  public async Task<bool> DeleteTemplateAsync(string id)
  {
    var res = await database.DeleteMany(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = id },
    }));
    return res.Affected > 0;
  }

  public async Task<JsonObject?> InstantiateByIdAsync(string id, JsonObject? variables = null)
  {
    var tpl = await GetTemplateAsync(id);
    return tpl is null ? null : InstantiateTemplate(tpl, variables);
  }
}
