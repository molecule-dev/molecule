using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Utilities;

namespace Molecule.Core;

// =========================================================================
// @molecule/api-resource-activity-feed
// =========================================================================

public sealed class ActivityFeedResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string ActivitiesTable = "activities";
  public const string SeenStatusTable = "activity_seen_status";

  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static bool IsValidCreateActivity(JsonObject? input)
  {
    if (input is null) return false;
    var action = input["action"]?.ToString();
    var resourceType = input["resourceType"]?.ToString();
    var resourceId = input["resourceId"]?.ToString();
    if (string.IsNullOrEmpty(action) || action.Length > 255) return false;
    if (string.IsNullOrEmpty(resourceType) || resourceType.Length > 255) return false;
    if (string.IsNullOrEmpty(resourceId) || resourceId.Length > 255) return false;
    if (input.ContainsKey("metadata") && input["metadata"] is not null && input["metadata"] is not JsonObject)
      return false;
    return true;
  }

  public static bool IsValidMarkSeen(JsonObject? input)
  {
    var upToId = input?["upToId"]?.ToString();
    return !string.IsNullOrEmpty(upToId) && upToId.Length <= 255;
  }

  public async Task<JsonObject> LogActivityAsync(string actorId, string action, string resourceType, string resourceId, JsonObject? metadata = null)
  {
    var result = await database.Create(ActivitiesTable, new JsonObject
    {
      ["actorId"] = actorId,
      ["action"] = action,
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["metadata"] = metadata?.DeepClone(),
    });
    return result.Data!;
  }

  public async Task<JsonObject> GetFeedAsync(string _userId, string? resourceType = null, string? action = null, int limit = 20, int offset = 0)
  {
    var where = new List<object>();
    if (resourceType is not null) where.Add(new { field = "resourceType", @operator = "=", value = resourceType });
    if (action is not null) where.Add(new { field = "action", @operator = "=", value = action });
    var rows = await database.FindMany(ActivitiesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit,
      offset,
    }));
    var total = await database.Count(ActivitiesTable, ResourceJsonHelper.ToElement(where));
    return new JsonObject
    {
      ["data"] = rows,
      ["total"] = total,
      ["limit"] = limit,
      ["offset"] = offset,
    };
  }

  public async Task<JsonObject> GetTimelineAsync(string resourceType, string resourceId, int limit = 20, int offset = 0)
  {
    var where = new object[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    };
    var rows = await database.FindMany(ActivitiesTable, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit,
      offset,
    }));
    var total = await database.Count(ActivitiesTable, ResourceJsonHelper.ToElement(where));
    return new JsonObject
    {
      ["data"] = rows,
      ["total"] = total,
      ["limit"] = limit,
      ["offset"] = offset,
    };
  }

  public async Task MarkSeenAsync(string userId, string upToId)
  {
    var where = new object[] { new { field = "userId", @operator = "=", value = userId } };
    var existing = await database.FindMany(SeenStatusTable, ResourceJsonHelper.ToElement(new
    {
      where,
      limit = 1,
    }));
    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    if (existing.Count > 0)
    {
      await database.UpdateMany(SeenStatusTable, ResourceJsonHelper.ToElement(where), new JsonObject
      {
        ["lastSeenActivityId"] = upToId,
        ["updatedAt"] = now,
      });
    }
    else
    {
      await database.Create(SeenStatusTable, new JsonObject
      {
        ["userId"] = userId,
        ["lastSeenActivityId"] = upToId,
        ["updatedAt"] = now,
      });
    }
  }

  public async Task<long> GetUnseenCountAsync(string userId)
  {
    var seenStatuses = await database.FindMany(SeenStatusTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      limit = 1,
    }));
    if (seenStatuses.Count == 0)
      return await database.Count(ActivitiesTable, ResourceJsonHelper.ToElement(Array.Empty<object>()));

    var lastSeenId = seenStatuses[0]?["lastSeenActivityId"]?.ToString();
    var lastSeen = string.IsNullOrEmpty(lastSeenId) ? null : await database.FindById(ActivitiesTable, lastSeenId);
    if (lastSeen is null)
      return await database.Count(ActivitiesTable, ResourceJsonHelper.ToElement(Array.Empty<object>()));

    var createdAt = lastSeen["createdAt"]?.ToString() ?? "";
    return await database.Count(ActivitiesTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "createdAt", @operator = ">", value = createdAt },
    }));
  }
}

// =========================================================================
// @molecule/api-resource-address
// =========================================================================

public sealed class AddressResourceService(DatabaseApi database)
{
  public const string Table = "addresses";
  static readonly Regex CountryIsoRegex = new(@"^[A-Za-z]{2}$", RegexOptions.CultureInvariant);

  public static bool IsValidCountryIso(string? iso) =>
    !string.IsNullOrEmpty(iso) && iso.Length == 2 && CountryIsoRegex.IsMatch(iso);

  public static bool ValidateCreateAddress(JsonObject? input)
  {
    if (input is null) return false;
    static bool NonEmpty(JsonObject o, string key, int max)
    {
      var s = o[key]?.ToString();
      return !string.IsNullOrEmpty(s) && s.Length <= max;
    }
    if (!NonEmpty(input, "recipientName", 255)) return false;
    if (!NonEmpty(input, "line1", 255)) return false;
    if (!NonEmpty(input, "city", 255)) return false;
    if (!NonEmpty(input, "postalCode", 32)) return false;
    if (!IsValidCountryIso(input["countryIso"]?.ToString())) return false;
    if (input.ContainsKey("label") && input["label"] is not null && !NonEmpty(input, "label", 100)) return false;
    if (input.ContainsKey("line2") && input["line2"] is not null && !NonEmpty(input, "line2", 255)) return false;
    if (input.ContainsKey("region") && input["region"] is not null && !NonEmpty(input, "region", 255)) return false;
    if (input.ContainsKey("phone") && input["phone"] is not null && !NonEmpty(input, "phone", 64)) return false;
    return true;
  }

  static JsonObject NormalizeForWrite(JsonObject input)
  {
    var outObj = input.DeepClone().AsObject();
    if (outObj.ContainsKey("label") && outObj["label"] is null) outObj["label"] = null;
    if (outObj.ContainsKey("line2") && outObj["line2"] is null) outObj["line2"] = null;
    if (outObj.ContainsKey("region") && outObj["region"] is null) outObj["region"] = null;
    if (outObj.ContainsKey("phone") && outObj["phone"] is null) outObj["phone"] = null;
    if (outObj["countryIso"] is JsonValue cv && cv.TryGetValue<string>(out var iso))
      outObj["countryIso"] = iso.ToUpperInvariant();
    if (outObj.ContainsKey("isDefaultShipping") && outObj["isDefaultShipping"] is null)
      outObj["isDefaultShipping"] = false;
    if (outObj.ContainsKey("isDefaultBilling") && outObj["isDefaultBilling"] is null)
      outObj["isDefaultBilling"] = false;
    return outObj;
  }

  async Task ClearDefaultAsync(string userId, string kind, string? exceptAddressId = null)
  {
    var field = kind == "shipping" ? "isDefaultShipping" : "isDefaultBilling";
    var where = new List<object>
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field, @operator = "=", value = true },
    };
    if (!string.IsNullOrEmpty(exceptAddressId))
      where.Add(new { field = "id", @operator = "!=", value = exceptAddressId });
    await database.UpdateMany(Table, ResourceJsonHelper.ToElement(where), new JsonObject { [field] = false });
  }

  public async Task<JsonObject> CreateAddressAsync(JsonObject input)
  {
    var normalized = NormalizeForWrite(input);
    var userId = normalized["userId"]!.ToString();
    if (normalized["isDefaultShipping"]?.GetValue<bool>() == true)
      await ClearDefaultAsync(userId, "shipping");
    if (normalized["isDefaultBilling"]?.GetValue<bool>() == true)
      await ClearDefaultAsync(userId, "billing");
    var result = await database.Create(Table, normalized);
    return result.Data ?? throw new InvalidOperationException("Database create returned no data");
  }

  public Task<JsonArray> ListAddressesAsync(string userId) =>
    database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      orderBy = new[]
      {
        new { field = "isDefaultShipping", direction = "desc" },
        new { field = "isDefaultBilling", direction = "desc" },
        new { field = "createdAt", direction = "desc" },
      },
    }));

  public async Task<JsonObject?> GetAddressAsync(string userId, string addressId)
  {
    var address = await database.FindById(Table, addressId);
    if (address is null || address["userId"]?.ToString() != userId) return null;
    return address;
  }

  public async Task<JsonObject?> UpdateAddressAsync(string userId, string addressId, JsonObject patch)
  {
    var existing = await GetAddressAsync(userId, addressId);
    if (existing is null) return null;
    if (patch["isDefaultShipping"] is JsonValue sv && sv.TryGetValue<bool>(out var ship) && ship)
      await ClearDefaultAsync(userId, "shipping", addressId);
    if (patch["isDefaultBilling"] is JsonValue bv && bv.TryGetValue<bool>(out var bill) && bill)
      await ClearDefaultAsync(userId, "billing", addressId);
    var result = await database.UpdateById(Table, addressId, NormalizeForWrite(patch));
    return result.Data;
  }

  public async Task<bool> DeleteAddressAsync(string userId, string addressId)
  {
    var existing = await GetAddressAsync(userId, addressId);
    if (existing is null) return false;
    var result = await database.DeleteById(Table, addressId);
    return result.Affected > 0;
  }

  public async Task<bool> SetDefaultAsync(string userId, string addressId, string kind)
  {
    var existing = await GetAddressAsync(userId, addressId);
    if (existing is null) return false;
    await ClearDefaultAsync(userId, kind, addressId);
    var field = kind == "shipping" ? "isDefaultShipping" : "isDefaultBilling";
    await database.UpdateById(Table, addressId, new JsonObject { [field] = true });
    return true;
  }

  public Task<long> CountAddressesAsync(string userId) =>
    database.Count(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "userId", @operator = "=", value = userId },
    }));

  public Task<JsonObject?> GetDefaultAddressAsync(string userId, string kind)
  {
    var field = kind == "shipping" ? "isDefaultShipping" : "isDefaultBilling";
    return database.FindOne(Table, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field, @operator = "=", value = true },
    }));
  }
}

// =========================================================================
// @molecule/api-resource-ai-conversation
// =========================================================================

public sealed record ConversationChatResult(int Status, string? ErrorKey, JsonArray SseEvents, JsonObject? Conversation);

public sealed class AiConversationResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "conversations";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  static JsonNode? TryDecodeJson(JsonNode? value)
  {
    if (value is JsonValue jv && jv.TryGetValue<string>(out var raw))
    {
      try { return JsonNode.Parse(raw); }
      catch { return null; }
    }
    return value?.DeepClone();
  }

  public static JsonObject DecodeConversation(JsonObject row)
  {
    var copy = row.DeepClone().AsObject();
    var msgs = TryDecodeJson(row["messages"]);
    var ctx = TryDecodeJson(row["aiContext"]);
    copy["messages"] = msgs is JsonArray arr ? arr : new JsonArray();
    copy["aiContext"] = ctx is JsonObject obj ? obj : new JsonObject();
    return copy;
  }

  public static JsonObject AttachmentToBlock(string mediaType, string data, string? filename = null)
  {
    if (mediaType.StartsWith("image/", StringComparison.Ordinal))
      return new JsonObject { ["type"] = "image", ["mediaType"] = mediaType, ["data"] = data };
    if (mediaType == "application/pdf")
    {
      var doc = new JsonObject { ["type"] = "document", ["mediaType"] = mediaType, ["data"] = data };
      if (filename is not null) doc["filename"] = filename;
      return doc;
    }
    if (mediaType.StartsWith("audio/", StringComparison.Ordinal))
      return new JsonObject { ["type"] = "audio", ["mediaType"] = mediaType, ["data"] = data };
    if (mediaType.StartsWith("video/", StringComparison.Ordinal))
      return new JsonObject { ["type"] = "video", ["mediaType"] = mediaType, ["data"] = data };
    return new JsonObject { ["type"] = "text", ["text"] = $"[Unsupported attachment: {filename ?? mediaType}]" };
  }

  public async Task<JsonObject?> FindConversationAsync(string projectId)
  {
    var rows = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "projectId", @operator = "=", value = projectId } },
      orderBy = new[]
      {
        new { field = "createdAt", direction = "asc" },
        new { field = "id", direction = "asc" },
      },
      limit = 1,
    }));
    return rows.Count > 0 && rows[0] is JsonObject row ? DecodeConversation(row) : null;
  }

  public async Task<JsonObject?> FindConversationByIdAsync(string projectId, string id)
  {
    var row = await database.FindOne(Table, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = id },
      new { field = "projectId", @operator = "=", value = projectId },
    }));
    return row is not null ? DecodeConversation(row) : null;
  }

  public async Task<ConversationChatResult> ChatAsync(
    string projectId,
    JsonObject? input,
    Func<JsonObject, IAsyncEnumerable<JsonObject>>? aiChat = null)
  {
    var message = input?["message"] is JsonValue mv && mv.TryGetValue<string>(out var msgStr) ? msgStr : null;
    if (string.IsNullOrEmpty(message))
      return new(400, "conversation.error.messageRequired", new JsonArray(), null);
    if (input!.ContainsKey("model") && input["model"] is not null && input["model"] is not JsonValue)
      return new(400, "conversation.error.messageRequired", new JsonArray(), null);
    if (input.ContainsKey("model") && input["model"] is JsonValue modv && !modv.TryGetValue<string>(out _))
      return new(400, "conversation.error.messageRequired", new JsonArray(), null);

    JsonArray? attachments = null;
    if (input.ContainsKey("attachments") && input["attachments"] is not null)
    {
      if (input["attachments"] is not JsonArray arr)
        return new(400, "conversation.error.messageRequired", new JsonArray(), null);
      foreach (var item in arr)
      {
        if (item is not JsonObject att
          || att["mediaType"] is not JsonValue mtv || !mtv.TryGetValue<string>(out _)
          || att["data"] is not JsonValue dv || !dv.TryGetValue<string>(out _)
          || (att.ContainsKey("filename") && att["filename"] is not null && (att["filename"] is not JsonValue fv || !fv.TryGetValue<string>(out _))))
        {
          return new(400, "conversation.error.messageRequired", new JsonArray(), null);
        }
      }
      attachments = arr;
    }

    var now = ResourceJsonHelper.IsoUtc(time.GetUtcNow());
    var userMsg = new JsonObject
    {
      ["role"] = "user",
      ["content"] = message,
      ["timestamp"] = now,
    };

    var current = await FindConversationAsync(projectId);
    JsonObject conversation;
    if (current is null)
    {
      var msgs = new JsonArray { userMsg.DeepClone() };
      var created = await database.Create(Table, new JsonObject
      {
        ["projectId"] = projectId,
        ["messages"] = msgs.ToJsonString(),
        ["aiContext"] = "{}",
      });
      conversation = DecodeConversation(created.Data!);
    }
    else
    {
      var msgs = (current["messages"] as JsonArray)?.DeepClone().AsArray() ?? new JsonArray();
      msgs.Add(userMsg.DeepClone());
      await database.UpdateById(Table, current["id"]!.ToString(), new JsonObject
      {
        ["messages"] = msgs.ToJsonString(),
        ["updatedAt"] = now,
      });
      conversation = current.DeepClone().AsObject();
      conversation["messages"] = msgs;
    }

    var sse = new JsonArray
    {
      new JsonObject { ["type"] = "conversation", ["id"] = conversation["id"]?.ToString() },
    };

    if (aiChat is null)
    {
      sse.Add(new JsonObject
      {
        ["type"] = "error",
        ["message"] = "AI provider not configured",
        ["errorKey"] = "conversation.error.aiNotConfigured",
      });
      sse.Add(new JsonObject { ["type"] = "done" });
      return new(200, null, sse, conversation);
    }

    var aiMessages = new JsonArray();
    foreach (var m in (conversation["messages"] as JsonArray) ?? new JsonArray())
    {
      if (m is JsonObject mo)
      {
        aiMessages.Add(new JsonObject
        {
          ["role"] = mo["role"]?.ToString(),
          ["content"] = mo["content"]?.DeepClone(),
        });
      }
    }

    if (attachments is { Count: > 0 } && aiMessages.Count > 0 && aiMessages[^1] is JsonObject lastMsg)
    {
      var blocks = new JsonArray();
      if (lastMsg["content"] is JsonValue lcv && lcv.TryGetValue<string>(out var txt) && !string.IsNullOrEmpty(txt))
        blocks.Add(new JsonObject { ["type"] = "text", ["text"] = txt });
      foreach (var att in attachments.OfType<JsonObject>())
      {
        blocks.Add(AttachmentToBlock(
          att["mediaType"]!.ToString(),
          att["data"]!.ToString(),
          att["filename"]?.ToString()));
      }
      lastMsg["content"] = blocks;
    }

    var chatParams = new JsonObject { ["messages"] = aiMessages, ["stream"] = true };
    if (conversation["aiContext"]?["system"] is JsonValue sysv && sysv.TryGetValue<string>(out var sys))
      chatParams["system"] = sys;
    if (input["model"] is JsonValue mv2 && mv2.TryGetValue<string>(out var model) && !string.IsNullOrEmpty(model))
      chatParams["model"] = model;

    var assistantText = new StringBuilder();
    var toolCalls = new JsonArray();
    try
    {
      await foreach (var ev in aiChat(chatParams))
      {
        var type = ev["type"]?.ToString();
        if (type == "text")
        {
          assistantText.Append(ev["content"]?.ToString() ?? "");
          sse.Add(ev.DeepClone());
        }
        else if (type == "tool_use")
        {
          toolCalls.Add(new JsonObject
          {
            ["id"] = ev["id"]?.ToString(),
            ["name"] = ev["name"]?.ToString(),
            ["input"] = ev["input"]?.DeepClone(),
          });
          sse.Add(ev.DeepClone());
        }
        else if (type is "done" or "error")
        {
          sse.Add(ev.DeepClone());
        }
      }
    }
    catch
    {
      sse.Add(new JsonObject
      {
        ["type"] = "error",
        ["message"] = "AI streaming error",
        ["errorKey"] = "conversation.error.streamError",
      });
    }

    if (assistantText.Length > 0 || toolCalls.Count > 0)
    {
      var assistantMsg = new JsonObject
      {
        ["role"] = "assistant",
        ["content"] = assistantText.ToString(),
        ["timestamp"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
      };
      if (toolCalls.Count > 0) assistantMsg["toolCalls"] = toolCalls;
      var latest = await FindConversationByIdAsync(projectId, conversation["id"]!.ToString()) ?? conversation;
      var nextMsgs = (latest["messages"] as JsonArray)?.DeepClone().AsArray() ?? new JsonArray();
      nextMsgs.Add(assistantMsg);
      await database.UpdateById(Table, latest["id"]!.ToString(), new JsonObject
      {
        ["messages"] = nextMsgs.ToJsonString(),
        ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()),
      });
      conversation = latest.DeepClone().AsObject();
      conversation["messages"] = nextMsgs;
    }

    sse.Add(new JsonObject { ["type"] = "done" });
    return new(200, null, sse, conversation);
  }

  public async Task<(int Status, string? ErrorKey, JsonObject? Data)> UpdateContextAsync(string projectId, JsonNode? aiContext, bool provided)
  {
    if (provided && aiContext is not JsonObject)
      return (400, "conversation.error.invalidContext", null);
    var current = await FindConversationAsync(projectId);
    if (current is null) return (404, "conversation.error.notFound", null);
    var patch = new JsonObject { ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    if (provided && aiContext is JsonObject obj) patch["aiContext"] = obj.ToJsonString();
    var updated = await database.UpdateById(Table, current["id"]!.ToString(), patch);
    return updated.Data is null
      ? (404, "conversation.error.notFound", null)
      : (200, null, DecodeConversation(updated.Data));
  }

  public async Task<bool> DeleteConversationAsync(string projectId)
  {
    var current = await FindConversationAsync(projectId);
    if (current is null) return false;
    await database.DeleteById(Table, current["id"]!.ToString());
    return true;
  }
}

// =========================================================================
// @molecule/api-resource-payment-method
// =========================================================================

public sealed class PaymentMethodResourceError(int statusCode, string key, string message) : Exception(message)
{
  public int StatusCode { get; } = statusCode;
  public string ErrorKey { get; } = $"paymentMethod.error.{key}";
}

public interface IPaymentMethodRailProvider
{
  Task<JsonObject> CreateSetupIntentAsync(string? customerId, string idempotencyKey, JsonObject metadata);
  Task<JsonObject?> GetPaymentMethodAsync(string providerPaymentMethodId);
  Task<bool> DetachPaymentMethodAsync(string providerPaymentMethodId);
}

public sealed class PaymentMethodResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string ProviderName = "stripe";
  public const string TableName = "payment_methods";
  public const string CustomersTable = "payment_method_customers";

  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static JsonObject ToPaymentMethod(JsonObject row) => new()
  {
    ["id"] = row["id"]?.ToString(),
    ["userId"] = row["userId"]?.ToString(),
    ["provider"] = row["provider"]?.ToString(),
    ["providerCustomerId"] = row["providerCustomerId"]?.ToString(),
    ["providerPaymentMethodId"] = row["providerPaymentMethodId"]?.ToString(),
    ["last4"] = row["last4"]?.ToString(),
    ["brand"] = row["brand"]?.ToString(),
    ["expMonth"] = ResourceJsonHelper.ReadInt(row["expMonth"]),
    ["expYear"] = ResourceJsonHelper.ReadInt(row["expYear"]),
    ["isDefault"] = row["isDefault"] is JsonValue jv && jv.TryGetValue<bool>(out var b) && b,
    ["createdAt"] = row["createdAt"]?.ToString(),
  };

  Task<JsonObject?> FindStoredCustomerAsync(string userId) =>
    database.FindOne(CustomersTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field = "provider", @operator = "=", value = ProviderName },
    }));

  async Task<string?> FindExistingCustomerIdAsync(string userId)
  {
    var rows = await database.FindMany(TableName, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "userId", @operator = "=", value = userId },
        new { field = "provider", @operator = "=", value = ProviderName },
      },
      limit = 1,
    }));
    var cid = rows.Count > 0 ? rows[0]?["providerCustomerId"]?.ToString() : null;
    return string.IsNullOrEmpty(cid) ? null : cid;
  }

  public async Task<JsonObject> CreateSetupIntentAsync(string userId, IPaymentMethodRailProvider? provider)
  {
    if (provider is null)
      throw new PaymentMethodResourceError(503, "setupIntentFailed", "A payment method setup provider is not configured.");

    var stored = await FindStoredCustomerAsync(userId);
    var customerId = stored?["customerId"]?.ToString() ?? await FindExistingCustomerIdAsync(userId);
    var bucket = time.GetUtcNow().ToUnixTimeMilliseconds() / 300000L;
    var keyBytes = SHA256.HashData(Encoding.UTF8.GetBytes($"payment-method-intent:{userId}:{bucket}"));
    var idempotencyKey = Convert.ToHexStringLower(keyBytes);

    var intent = await provider.CreateSetupIntentAsync(customerId, idempotencyKey, new JsonObject { ["userId"] = userId });
    var intentId = intent["id"]?.ToString();
    var clientSecret = intent["clientSecret"]?.ToString();
    var intentCustomerId = intent["customerId"]?.ToString();
    if (string.IsNullOrEmpty(intentCustomerId)
      || (!string.IsNullOrEmpty(customerId) && customerId != intentCustomerId)
      || string.IsNullOrEmpty(clientSecret)
      || string.IsNullOrEmpty(intentId))
    {
      throw new PaymentMethodResourceError(502, "setupIntentFailed", "The payment provider returned an invalid setup intent.");
    }

    if (stored is null)
    {
      var created = await database.Create(CustomersTable, new JsonObject
      {
        ["userId"] = userId,
        ["provider"] = ProviderName,
        ["customerId"] = intentCustomerId,
      });
      if (created.Data?["customerId"]?.ToString() != intentCustomerId)
        throw new PaymentMethodResourceError(409, "setupIntentFailed", "The payment provider customer has changed.");
    }

    return new JsonObject
    {
      ["id"] = intentId,
      ["clientSecret"] = clientSecret,
      ["customerId"] = intentCustomerId,
      ["provider"] = ProviderName,
    };
  }

  public async Task<JsonObject> AttachPaymentMethodAsync(string userId, string providerPaymentMethodId, IPaymentMethodRailProvider? provider)
  {
    if (provider is null)
      throw new PaymentMethodResourceError(503, "attachFailed", "A payment method provider is not configured.");

    var stored = await FindStoredCustomerAsync(userId);
    var customerId = stored?["customerId"]?.ToString() ?? await FindExistingCustomerIdAsync(userId);
    var pm = await provider.GetPaymentMethodAsync(providerPaymentMethodId);
    if (string.IsNullOrEmpty(customerId)
      || pm is null
      || pm["id"]?.ToString() != providerPaymentMethodId
      || pm["customerId"]?.ToString() != customerId)
    {
      throw new PaymentMethodResourceError(404, "notFound", "Payment method not found.");
    }

    var existing = await database.FindOne(TableName, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "providerPaymentMethodId", @operator = "=", value = providerPaymentMethodId },
    }));
    if (existing is not null)
    {
      if (existing["userId"]?.ToString() != userId)
        throw new PaymentMethodResourceError(404, "notFound", "Payment method not found.");
      return ToPaymentMethod(existing);
    }

    var existingForUser = await database.FindMany(TableName, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "userId", @operator = "=", value = userId },
        new { field = "provider", @operator = "=", value = ProviderName },
      },
      limit = 1,
    }));

    var created = await database.Create(TableName, new JsonObject
    {
      ["id"] = Guid.NewGuid().ToString("D"),
      ["userId"] = userId,
      ["provider"] = ProviderName,
      ["providerCustomerId"] = customerId,
      ["providerPaymentMethodId"] = pm["id"]!.ToString(),
      ["last4"] = pm["last4"]?.ToString() ?? "",
      ["brand"] = pm["brand"]?.ToString() ?? "",
      ["expMonth"] = ResourceJsonHelper.ReadInt(pm["expMonth"]),
      ["expYear"] = ResourceJsonHelper.ReadInt(pm["expYear"]),
      ["isDefault"] = existingForUser.Count == 0,
    });
    if (created.Data is null) throw new InvalidOperationException("Failed to persist payment method");
    return ToPaymentMethod(created.Data);
  }

  public async Task<JsonArray> ListPaymentMethodsAsync(string userId)
  {
    var rows = await database.FindMany(TableName, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      orderBy = new[]
      {
        new { field = "createdAt", direction = "desc" },
        new { field = "id", direction = "desc" },
      },
    }));
    var result = new JsonArray();
    foreach (var row in rows.OfType<JsonObject>()) result.Add(ToPaymentMethod(row));
    return result;
  }

  public async Task<JsonObject?> GetPaymentMethodAsync(string id, string userId)
  {
    var row = await database.FindOne(TableName, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = id },
      new { field = "userId", @operator = "=", value = userId },
    }));
    if (row is null || row["userId"]?.ToString() != userId) return null;
    return ToPaymentMethod(row);
  }

  public async Task<JsonObject?> SetDefaultPaymentMethodAsync(string userId, string id)
  {
    var target = await GetPaymentMethodAsync(id, userId);
    if (target is null || target["isDefault"]?.GetValue<bool>() == true) return target;
    await database.UpdateMany(TableName, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field = "isDefault", @operator = "=", value = true },
    }), new JsonObject { ["isDefault"] = false });
    await database.UpdateMany(TableName, ResourceJsonHelper.ToElement(new object[]
    {
      new { field = "userId", @operator = "=", value = userId },
      new { field = "id", @operator = "=", value = id },
    }), new JsonObject { ["isDefault"] = true });
    return await GetPaymentMethodAsync(id, userId);
  }

  public async Task<bool> DeletePaymentMethodAsync(string id, string userId, IPaymentMethodRailProvider? provider = null)
  {
    var row = await GetPaymentMethodAsync(id, userId);
    if (row is null) return false;
    if (provider is not null)
    {
      try { await provider.DetachPaymentMethodAsync(row["providerPaymentMethodId"]!.ToString()); }
      catch { /* provider failure does not block local deletion */ }
    }
    await database.DeleteById(TableName, row["id"]!.ToString());
    return true;
  }
}

// =========================================================================
// @molecule/api-resource-review
// =========================================================================

public sealed class ReviewResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "reviews";
  public const string HelpfulTable = "review_helpful";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static bool ValidateCreateReview(JsonObject? input)
  {
    if (input is null) return false;
    if (input["rating"] is not JsonValue rv || !rv.TryGetValue<double>(out var r) || r != Math.Truncate(r) || r < 1 || r > 5)
      return false;
    var title = input["title"]?.ToString();
    var body = input["body"]?.ToString();
    return !string.IsNullOrEmpty(title) && title.Length <= 200 && !string.IsNullOrEmpty(body) && body.Length <= 10_000;
  }

  public async Task<JsonObject> CreateReviewAsync(string resourceType, string resourceId, string userId, int rating, string title, string body)
  {
    var result = await database.Create(Table, new JsonObject
    {
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["userId"] = userId,
      ["rating"] = rating,
      ["title"] = title,
      ["body"] = body,
      ["helpful"] = 0,
    });
    return result.Data!;
  }

  public async Task<JsonObject> GetReviewsByResourceAsync(
    string resourceType,
    string resourceId,
    string sortBy = "createdAt",
    string sortDirection = "desc",
    int limit = 20,
    int offset = 0)
  {
    var where = new object[]
    {
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    };
    var data = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where,
      orderBy = new[] { new { field = sortBy, direction = sortDirection } },
      limit,
      offset,
    }));
    var total = await database.Count(Table, ResourceJsonHelper.ToElement(where));
    return new JsonObject
    {
      ["data"] = data,
      ["total"] = total,
      ["limit"] = limit,
      ["offset"] = offset,
    };
  }

  public Task<JsonObject?> GetReviewByIdAsync(string reviewId) => database.FindById(Table, reviewId);

  public async Task<JsonObject?> UpdateReviewAsync(string reviewId, string userId, int? rating = null, string? title = null, string? body = null)
  {
    var existing = await database.FindById(Table, reviewId);
    if (existing is null || existing["userId"]?.ToString() != userId) return null;
    var updates = new JsonObject { ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    if (rating.HasValue) updates["rating"] = rating.Value;
    if (title is not null) updates["title"] = title;
    if (body is not null) updates["body"] = body;
    var result = await database.UpdateById(Table, reviewId, updates);
    return result.Data;
  }

  public async Task<bool> DeleteReviewAsync(string reviewId, string userId)
  {
    var existing = await database.FindById(Table, reviewId);
    if (existing is null || existing["userId"]?.ToString() != userId) return false;
    await database.DeleteById(Table, reviewId);
    return true;
  }

  public async Task<JsonObject> GetAverageRatingAsync(string resourceType, string resourceId)
  {
    var reviews = await database.FindMany(Table, ResourceJsonHelper.ToElement(new
    {
      where = new[]
      {
        new { field = "resourceType", @operator = "=", value = resourceType },
        new { field = "resourceId", @operator = "=", value = resourceId },
      },
    }));

    var dist = new int[6];
    if (reviews.Count == 0)
    {
      return new JsonObject
      {
        ["average"] = 0,
        ["count"] = 0,
        ["distribution"] = new JsonObject { ["1"] = 0, ["2"] = 0, ["3"] = 0, ["4"] = 0, ["5"] = 0 },
      };
    }

    double sum = 0;
    foreach (var row in reviews.OfType<JsonObject>())
    {
      var rating = ResourceJsonHelper.ReadInt(row["rating"]);
      sum += rating;
      if (rating is >= 1 and <= 5) dist[rating]++;
    }

    var avg = Math.Floor((sum / reviews.Count) * 10.0 + 0.5) / 10.0;
    return new JsonObject
    {
      ["average"] = avg,
      ["count"] = reviews.Count,
      ["distribution"] = new JsonObject
      {
        ["1"] = dist[1],
        ["2"] = dist[2],
        ["3"] = dist[3],
        ["4"] = dist[4],
        ["5"] = dist[5],
      },
    };
  }

  public async Task MarkHelpfulAsync(string reviewId, string userId)
  {
    var review = await database.FindById(Table, reviewId);
    if (review is null) return;
    var existing = await database.FindOne(HelpfulTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "reviewId", @operator = "=", value = reviewId },
      new { field = "userId", @operator = "=", value = userId },
    }));
    if (existing is not null) return;
    await database.Create(HelpfulTable, new JsonObject { ["reviewId"] = reviewId, ["userId"] = userId });
    var helpful = ResourceJsonHelper.ReadInt(review["helpful"]);
    await database.UpdateById(Table, reviewId, new JsonObject { ["helpful"] = helpful + 1 });
  }
}

// =========================================================================
// @molecule/api-resource-product
// =========================================================================

public sealed record ResourceHttpResult(int Status, string? ErrorKey = null, JsonNode? Body = null);

public sealed class ProductResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "products";
  public const string VariantsTable = "product_variants";
  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static JsonObject? NormalizePrice(JsonObject? row)
  {
    if (row is null) return null;
    var copy = row.DeepClone().AsObject();
    if (copy["price"] is JsonValue pv && pv.TryGetValue<string>(out var ps) && double.TryParse(ps, CultureInfo.InvariantCulture, out var num))
      copy["price"] = num == Math.Truncate(num) ? JsonValue.Create((long)num) : JsonValue.Create(num);
    return copy;
  }

  static bool IsValidPrice(JsonNode? node, out long price)
  {
    price = 0;
    if (node is not JsonValue jv) return false;
    if (jv.TryGetValue<int>(out var i)) { price = i; return i >= 0; }
    if (jv.TryGetValue<long>(out var l)) { price = l; return l >= 0; }
    if (jv.TryGetValue<double>(out var d) && double.IsFinite(d) && d == Math.Truncate(d) && d >= 0 && d <= 9_007_199_254_740_991)
    {
      price = (long)d;
      return true;
    }
    return false;
  }

  static bool IsValidInventory(JsonNode? node)
  {
    if (node is null) return true;
    if (node is not JsonValue jv) return false;
    if (jv.TryGetValue<int>(out var i)) return i >= 0;
    if (jv.TryGetValue<long>(out var l)) return l is >= 0 and <= 2_147_483_647;
    if (jv.TryGetValue<double>(out var d)) return double.IsFinite(d) && d == Math.Truncate(d) && d is >= 0 and <= 2_147_483_647;
    return false;
  }

  public async Task<ResourceHttpResult> CreateProductAsync(string? userId, bool isAdmin, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!isAdmin) return new(403, "product.error.forbidden");
    var body = input ?? new JsonObject();
    var name = body["name"] is JsonValue nv && nv.TryGetValue<string>(out var ns) ? ns : null;
    if (string.IsNullOrWhiteSpace(name)) return new(400, "product.error.nameRequired");
    if (!IsValidPrice(body["price"], out var price)) return new(400, "product.error.invalidPrice");
    if (body.ContainsKey("inventory") && !IsValidInventory(body["inventory"]))
      return new(400, "resource.error.badRequest");

    var baseSlug = Slugs.Slugify(name, new(MaxLength: 255));
    if (string.IsNullOrEmpty(baseSlug)) return new(400, "product.error.invalidName");
    var slug = await Slugs.UniqueSlugInTable(Table, "slug", name, async (t, c, s) =>
    {
      var found = await database.FindOne(t, ResourceJsonHelper.ToElement(new[]
      {
        new { field = c, @operator = "=", value = s },
      }));
      return found is null ? null : new Slugs.Row(found["id"]?.ToString());
    }, new(MaxLength: 255));

    var created = await database.Create(Table, new JsonObject
    {
      ["name"] = name.Trim(),
      ["slug"] = slug,
      ["description"] = body["description"]?.DeepClone(),
      ["price"] = price,
      ["currency"] = body["currency"]?.ToString() ?? "USD",
      ["status"] = body["status"]?.ToString() ?? "draft",
      ["imageUrl"] = body["imageUrl"]?.DeepClone(),
      ["sku"] = body["sku"]?.DeepClone(),
      ["inventory"] = body["inventory"]?.DeepClone(),
    });
    return new(201, null, NormalizePrice(created.Data));
  }

  public async Task<ResourceHttpResult> UpdateProductAsync(string? userId, bool isAdmin, string id, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!isAdmin) return new(403, "product.error.forbidden");
    var body = input ?? new JsonObject();
    if (body.ContainsKey("name") && (body["name"] is not JsonValue nv || !nv.TryGetValue<string>(out var ns) || string.IsNullOrWhiteSpace(ns)))
      return new(400, "product.error.nameRequired");
    if (body.ContainsKey("price") && !IsValidPrice(body["price"], out _))
      return new(400, "product.error.invalidPrice");
    if (body.ContainsKey("inventory") && !IsValidInventory(body["inventory"]))
      return new(400, "resource.error.badRequest");

    var existing = await database.FindById(Table, id);
    if (existing is null || existing["deletedAt"] is not null) return new(404, "product.error.notFound");

    var patch = new JsonObject { ["updatedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) };
    foreach (var key in new[] { "name", "description", "price", "currency", "status", "imageUrl", "sku", "inventory" })
      if (body.ContainsKey(key)) patch[key] = body[key]?.DeepClone();

    var updated = await database.UpdateById(Table, id, patch);
    return new(200, null, NormalizePrice(updated.Data));
  }

  public async Task<ResourceHttpResult> DeleteProductAsync(string? userId, bool isAdmin, string id)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!isAdmin) return new(403, "product.error.forbidden");
    var existing = await database.FindById(Table, id);
    if (existing is null || existing["deletedAt"] is not null) return new(404, "product.error.notFound");
    await database.UpdateById(Table, id, new JsonObject { ["deletedAt"] = ResourceJsonHelper.IsoUtc(time.GetUtcNow()) });
    return new(204);
  }

  public async Task<ResourceHttpResult> CreateVariantAsync(string? userId, bool isAdmin, string productId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!isAdmin) return new(403, "product.error.forbidden");
    var product = await database.FindById(Table, productId);
    if (product is null || product["deletedAt"] is not null) return new(404, "product.error.notFound");
    var body = input ?? new JsonObject();
    var name = body["name"]?.ToString();
    if (string.IsNullOrWhiteSpace(name)) return new(400, "product.error.variantNameRequired");

    var created = await database.Create(VariantsTable, new JsonObject
    {
      ["productId"] = productId,
      ["name"] = name.Trim(),
      ["sku"] = body["sku"]?.DeepClone(),
      ["price"] = body["price"]?.DeepClone(),
      ["inventory"] = body["inventory"]?.DeepClone(),
    });
    return new(201, null, NormalizePrice(created.Data));
  }

  public async Task<JsonArray> ListVariantsAsync(string productId)
  {
    var rows = await database.FindMany(VariantsTable, ResourceJsonHelper.ToElement(new
    {
      where = new[] { new { field = "productId", @operator = "=", value = productId } },
    }));
    var outArr = new JsonArray();
    foreach (var r in rows.OfType<JsonObject>()) outArr.Add(NormalizePrice(r));
    return outArr;
  }
}

// =========================================================================
// @molecule/api-resource-room-type
// =========================================================================

public sealed class RoomTypeResourceService(DatabaseApi database)
{
  public const string Table = "room_types";

  public static JsonArray ParseStringArray(string? raw)
  {
    if (string.IsNullOrEmpty(raw)) return new JsonArray();
    try
    {
      if (JsonNode.Parse(raw) is JsonArray arr)
      {
        var outArr = new JsonArray();
        foreach (var item in arr)
          if (item is JsonValue jv && jv.TryGetValue<string>(out var s)) outArr.Add(s);
        return outArr;
      }
    }
    catch { }
    return new JsonArray();
  }

  public static JsonObject? ParseMetadata(string? raw)
  {
    if (string.IsNullOrEmpty(raw)) return null;
    try { return JsonNode.Parse(raw) as JsonObject; }
    catch { return null; }
  }

  public static JsonObject ToRoomType(JsonObject row)
  {
    var res = new JsonObject
    {
      ["id"] = row["id"]?.ToString(),
      ["propertyId"] = row["propertyId"]?.ToString(),
      ["name"] = row["name"]?.ToString(),
      ["capacity"] = ResourceJsonHelper.ReadInt(row["capacity"]),
      ["baseRateCents"] = ResourceJsonHelper.ReadLong(row["baseRateCents"]),
      ["currency"] = row["currency"]?.ToString(),
      ["amenities"] = ParseStringArray(row["amenities"]?.ToString()),
      ["photos"] = ParseStringArray(row["photos"]?.ToString()),
      ["totalUnits"] = ResourceJsonHelper.ReadInt(row["totalUnits"]),
      ["active"] = row["active"] is JsonValue av && av.TryGetValue<bool>(out var ab) && ab,
      ["createdAt"] = row["createdAt"]?.ToString(),
      ["updatedAt"] = row["updatedAt"]?.ToString(),
    };
    var desc = row["description"]?.ToString();
    if (!string.IsNullOrEmpty(desc)) res["description"] = desc;
    var meta = ParseMetadata(row["metadata"]?.ToString());
    if (meta is not null) res["metadata"] = meta;
    return res;
  }

  public static string? ValidateCreateInput(JsonObject input)
  {
    static bool IsNonEmptyString(JsonNode? n) =>
      n is JsonValue jv && jv.TryGetValue<string>(out var s) && s.Length > 0;
    static bool TryInt(JsonNode? n, out long v)
    {
      v = 0;
      if (n is not JsonValue jv) return false;
      if (jv.TryGetValue<int>(out var i)) { v = i; return true; }
      if (jv.TryGetValue<long>(out var l)) { v = l; return true; }
      if (jv.TryGetValue<double>(out var d) && double.IsFinite(d) && d == Math.Truncate(d)) { v = (long)d; return true; }
      return false;
    }

    if (!IsNonEmptyString(input["propertyId"]) || !IsNonEmptyString(input["name"]) || !IsNonEmptyString(input["currency"]))
      return "roomType.error.fieldsRequired";
    if (!TryInt(input["capacity"], out var cap) || cap < 1)
      return "roomType.error.invalidCapacity";
    if (!TryInt(input["baseRateCents"], out var rate) || rate < 0 || rate > 9_007_199_254_740_991)
      return "roomType.error.invalidRate";
    if (!TryInt(input["totalUnits"], out var units) || units < 0)
      return "roomType.error.invalidTotalUnits";
    return null;
  }

  public async Task<ResourceHttpResult> CreateRoomTypeAsync(string? userId, bool isAdmin, JsonObject input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "roomType.error.unauthorized");
    if (!isAdmin) return new(403, "roomType.error.forbidden");
    var errKey = ValidateCreateInput(input);
    if (errKey is not null) return new(400, errKey);

    var created = await database.Create(Table, new JsonObject
    {
      ["propertyId"] = input["propertyId"]!.ToString(),
      ["name"] = input["name"]!.ToString(),
      ["description"] = input["description"]?.DeepClone(),
      ["capacity"] = ResourceJsonHelper.ReadInt(input["capacity"]),
      ["baseRateCents"] = ResourceJsonHelper.ReadLong(input["baseRateCents"]),
      ["currency"] = input["currency"]!.ToString(),
      ["amenities"] = (input["amenities"] as JsonArray ?? new JsonArray()).ToJsonString(),
      ["photos"] = (input["photos"] as JsonArray ?? new JsonArray()).ToJsonString(),
      ["totalUnits"] = ResourceJsonHelper.ReadInt(input["totalUnits"]),
      ["active"] = input["active"] is JsonValue av && av.TryGetValue<bool>(out var b) ? b : true,
      ["metadata"] = input["metadata"] is JsonObject mo ? mo.ToJsonString() : null,
    });
    return new(201, null, ToRoomType(created.Data!));
  }

  public async Task<ResourceHttpResult> UpdateRoomTypeAsync(string? userId, bool isAdmin, string id, JsonObject input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "roomType.error.unauthorized");
    if (!isAdmin) return new(403, "roomType.error.forbidden");
    static bool TryFiniteNum(JsonNode? n, out double v)
    {
      v = 0;
      if (n is not JsonValue jv) return false;
      if (jv.TryGetValue<int>(out var i)) { v = i; return true; }
      if (jv.TryGetValue<long>(out var l)) { v = l; return true; }
      if (jv.TryGetValue<double>(out var d)) { v = d; return double.IsFinite(d); }
      return false;
    }
    if (input["capacity"] is not null && (!TryFiniteNum(input["capacity"], out var cap) || cap < 1))
      return new(400, "roomType.error.invalidCapacity");
    if (input["baseRateCents"] is not null && (!TryFiniteNum(input["baseRateCents"], out var rate) || rate < 0))
      return new(400, "roomType.error.invalidRate");
    if (input["totalUnits"] is not null && (!TryFiniteNum(input["totalUnits"], out var units) || units < 0))
      return new(400, "roomType.error.invalidTotalUnits");

    var existing = await database.FindById(Table, id);
    if (existing is null) return new(404, "roomType.error.notFound");

    var patch = new JsonObject();
    foreach (var k in new[] { "name", "description", "capacity", "baseRateCents", "currency", "totalUnits", "active" })
      if (input.ContainsKey(k)) patch[k] = input[k]?.DeepClone();
    if (input.ContainsKey("amenities")) patch["amenities"] = (input["amenities"] as JsonArray ?? new JsonArray()).ToJsonString();
    if (input.ContainsKey("photos")) patch["photos"] = (input["photos"] as JsonArray ?? new JsonArray()).ToJsonString();
    if (input.ContainsKey("metadata")) patch["metadata"] = input["metadata"] is JsonObject m ? m.ToJsonString() : null;

    var updated = await database.UpdateById(Table, id, patch);
    var merged = updated.Data ?? existing.DeepClone().AsObject();
    return new(200, null, ToRoomType(merged));
  }
}

// =========================================================================
// @molecule/api-resource-tag
// =========================================================================

public sealed record TagOwnershipContext(string ResourceType, string ResourceId, string UserId);

public sealed class TagOwnershipRegistry
{
  readonly ConcurrentDictionary<string, Func<TagOwnershipContext, ValueTask<bool>>> resolvers = new(StringComparer.Ordinal);

  public void Register(string resourceType, Func<TagOwnershipContext, ValueTask<bool>> resolver) =>
    resolvers[resourceType] = resolver;

  public Func<TagOwnershipContext, ValueTask<bool>>? Get(string resourceType) =>
    resolvers.TryGetValue(resourceType, out var r) ? r : null;

  public bool Unregister(string resourceType) => resolvers.TryRemove(resourceType, out _);

  public void Clear() => resolvers.Clear();

  public async Task<bool> IsAuthorizedAsync(TagOwnershipContext context)
  {
    if (!resolvers.TryGetValue(context.ResourceType, out var resolver)) return false;
    try { return await resolver(context); }
    catch { return false; }
  }
}

public sealed class TagResourceService(DatabaseApi database, TagOwnershipRegistry? registry = null)
{
  public const string TagsTable = "tags";
  public const string ResourceTagsTable = "resource_tags";
  public TagOwnershipRegistry Ownership { get; } = registry ?? new TagOwnershipRegistry();

  public async Task<ResourceHttpResult> CreateTagAsync(string? userId, bool isAdmin, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!isAdmin) return new(403, "tag.error.forbidden");
    var name = input?["name"]?.ToString();
    if (string.IsNullOrWhiteSpace(name)) return new(400, "tag.error.nameRequired");

    var baseSlug = Slugs.Slugify(name, new(MaxLength: 255));
    if (string.IsNullOrEmpty(baseSlug)) return new(400, "tag.error.invalidName");
    var slug = await Slugs.UniqueSlugInTable(TagsTable, "slug", name, async (t, c, s) =>
    {
      var found = await database.FindOne(t, ResourceJsonHelper.ToElement(new[]
      {
        new { field = c, @operator = "=", value = s },
      }));
      return found is null ? null : new Slugs.Row(found["id"]?.ToString());
    }, new(MaxLength: 255));

    var created = await database.Create(TagsTable, new JsonObject
    {
      ["name"] = name.Trim(),
      ["slug"] = slug,
      ["color"] = input?["color"]?.DeepClone(),
      ["description"] = input?["description"]?.DeepClone(),
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> AddTagAsync(string? userId, string resourceType, string resourceId, string? tagId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!await Ownership.IsAuthorizedAsync(new(resourceType, resourceId, userId)))
      return new(404, "tag.error.notFound");
    if (string.IsNullOrEmpty(tagId)) return new(400, "tag.error.tagIdRequired");

    var tag = await database.FindById(TagsTable, tagId);
    if (tag is null) return new(404, "tag.error.notFound");

    var existing = await database.FindOne(ResourceTagsTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "tagId", @operator = "=", value = tagId },
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    }));
    if (existing is not null) return new(200, null, existing);

    var created = await database.Create(ResourceTagsTable, new JsonObject
    {
      ["tagId"] = tagId,
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> RemoveTagAsync(string? userId, string resourceType, string resourceId, string tagId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!await Ownership.IsAuthorizedAsync(new(resourceType, resourceId, userId)))
      return new(404, "tag.error.notFound");

    var result = await database.DeleteMany(ResourceTagsTable, ResourceJsonHelper.ToElement(new[]
    {
      new { field = "tagId", @operator = "=", value = tagId },
      new { field = "resourceType", @operator = "=", value = resourceType },
      new { field = "resourceId", @operator = "=", value = resourceId },
    }));
    if (result.Affected == 0) return new(404, "tag.error.associationNotFound");
    return new(204);
  }

  public async Task<JsonArray> PopularTagsAsync(int limit = 20)
  {
    var clamped = Math.Clamp(limit <= 0 ? 20 : limit, 1, 100);
    var tags = await database.FindMany(TagsTable, ResourceJsonHelper.ToElement(new { }));
    var links = await database.FindMany(ResourceTagsTable, ResourceJsonHelper.ToElement(new { }));
    var counts = new Dictionary<string, int>(StringComparer.Ordinal);
    foreach (var link in links.OfType<JsonObject>())
    {
      var tid = link["tagId"]?.ToString();
      if (!string.IsNullOrEmpty(tid)) counts[tid] = counts.GetValueOrDefault(tid) + 1;
    }

    var sorted = tags.OfType<JsonObject>()
      .Select(t => new
      {
        Id = t["id"]?.ToString() ?? "",
        Name = t["name"]?.ToString() ?? "",
        Slug = t["slug"]?.ToString() ?? "",
        Color = t["color"]?.DeepClone(),
        Count = counts.GetValueOrDefault(t["id"]?.ToString() ?? ""),
      })
      .OrderByDescending(x => x.Count)
      .ThenBy(x => x.Name, StringComparer.Ordinal)
      .Take(clamped);

    var outArr = new JsonArray();
    foreach (var item in sorted)
    {
      outArr.Add(new JsonObject
      {
        ["id"] = item.Id,
        ["name"] = item.Name,
        ["slug"] = item.Slug,
        ["color"] = item.Color,
        ["count"] = item.Count,
      });
    }
    return outArr;
  }
}
