using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public sealed record PersistedRoom(
  string Id,
  string Kind,
  string OwnerId,
  int? Capacity,
  string? JoinCode,
  bool IsPublic,
  DateTimeOffset CreatedAt);

public sealed record RoomMember(
  string RoomId,
  string UserId,
  string Role,
  DateTimeOffset JoinedAt);

public sealed record RoomEvent(
  string RoomId,
  string Kind,
  JsonNode? Payload,
  DateTimeOffset SentAt);

public sealed record CreateRoomOptions(
  string Kind,
  string OwnerId,
  int? Capacity = null,
  string? JoinCode = null,
  bool? IsPublic = null,
  string? Id = null);

public sealed record BroadcastOptions(
  string Kind,
  JsonNode? Payload,
  DateTimeOffset? SentAt = null);

public delegate Task RoomEventHandler(RoomEvent evt);

public class RoomException(string message) : Exception(message);

public sealed class RoomNotFoundException(string roomId)
  : RoomException($"Room not found: {roomId}")
{
  public string RoomId { get; } = roomId;
}

public sealed class RoomCapacityExceededException(string roomId, int capacity)
  : RoomException($"Room {roomId} is at capacity ({capacity})")
{
  public string RoomId { get; } = roomId;
  public int Capacity { get; } = capacity;
}

public sealed class InvalidJoinCodeException(string roomId)
  : RoomException($"Invalid join code for room {roomId}")
{
  public string RoomId { get; } = roomId;
}

public sealed class UnauthorizedRoomActionException(string roomId, string userId, string? requiredRole = null)
  : RoomException(requiredRole != null
    ? $"User {userId} is not authorised as {requiredRole} on room {roomId}"
    : $"User {userId} is not a member of room {roomId}")
{
  public string RoomId { get; } = roomId;
  public string UserId { get; } = userId;
  public string? RequiredRole { get; } = requiredRole;
}

public sealed class RealtimeRoomsService
{
  private const string RoomsTable = "realtime_rooms";
  private const string MembersTable = "realtime_room_members";

  private readonly IDataStore db;
  private readonly IRealtime realtime;
  private readonly TimeProvider clock;
  private readonly object subGate = new();
  private readonly Dictionary<string, (string RoomId, HashSet<RoomEventHandler> Handlers)> channelSubs = new(StringComparer.Ordinal);

  public RealtimeRoomsService(IDataStore db, IRealtime realtime, TimeProvider? clock = null)
  {
    this.db = db;
    this.realtime = realtime;
    this.clock = clock ?? TimeProvider.System;
    this.realtime.OnMessage(DispatchTransportMessage);
  }

  public static string ChannelFor(string roomId) => $"realtime-rooms:{roomId}";

  private static DateTimeOffset ParseDate(JsonNode? node) =>
    node?.GetValueKind() == JsonValueKind.String
      ? DateTimeOffset.Parse(node.GetValue<string>(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal)
      : DateTimeOffset.UtcNow;

  private static bool ParseBool(JsonNode? node) => node?.GetValueKind() switch
  {
    JsonValueKind.True => true,
    JsonValueKind.False => false,
    JsonValueKind.Number => node.GetValue<int>() != 0,
    JsonValueKind.String => node.GetValue<string>() is "1" or "true" or "TRUE",
    _ => false
  };

  private static PersistedRoom ToRoom(JsonObject row) => new(
    Id: row["id"]!.GetValue<string>(),
    Kind: row["kind"]!.GetValue<string>(),
    OwnerId: row["owner_id"]!.GetValue<string>(),
    Capacity: row["capacity"]?.GetValueKind() == JsonValueKind.Number ? row["capacity"]!.GetValue<int>() : null,
    JoinCode: row["join_code"]?.GetValueKind() == JsonValueKind.String ? row["join_code"]!.GetValue<string>() : null,
    IsPublic: ParseBool(row["is_public"]),
    CreatedAt: ParseDate(row["created_at"]));

  private static RoomMember ToMember(JsonObject row) => new(
    RoomId: row["room_id"]!.GetValue<string>(),
    UserId: row["user_id"]!.GetValue<string>(),
    Role: row["role"]!.GetValue<string>(),
    JoinedAt: ParseDate(row["joined_at"]));

  private async Task<PersistedRoom> LoadRoom(string roomId)
  {
    var where = JsonSerializer.SerializeToElement(new[]
    {
      new { field = "id", @operator = "=", value = roomId }
    });
    var row = await db.FindOne(RoomsTable, where) as JsonObject;
    return row is null ? throw new RoomNotFoundException(roomId) : ToRoom(row);
  }

  public async Task<PersistedRoom> CreateRoom(CreateRoomOptions options)
  {
    if (options.Capacity is { } cap && cap < 1)
      throw new ArgumentException($"Room capacity must be >= 1, got {cap}");

    var now = clock.GetUtcNow();
    var isPublic = !string.IsNullOrEmpty(options.JoinCode) ? false : (options.IsPublic ?? true);
    var insert = new JsonObject
    {
      ["kind"] = options.Kind,
      ["owner_id"] = options.OwnerId,
      ["capacity"] = options.Capacity,
      ["join_code"] = options.JoinCode,
      ["is_public"] = isPublic,
      ["created_at"] = WireFormat.Iso(now)
    };
    if (!string.IsNullOrEmpty(options.Id)) insert["id"] = options.Id;

    var result = await db.Create(RoomsTable, insert);
    JsonObject? row = result.Data as JsonObject;
    if (row is null)
    {
      if (!string.IsNullOrEmpty(options.Id))
      {
        row = await db.FindOne(RoomsTable, JsonSerializer.SerializeToElement(new[]
        {
          new { field = "id", @operator = "=", value = options.Id }
        })) as JsonObject
          ?? throw new InvalidOperationException($"createRoom: insert succeeded but row {options.Id} not found");
      }
      else
      {
        throw new InvalidOperationException("createRoom: DataStore did not return inserted row and no `id` was supplied");
      }
    }

    var roomId = row["id"]!.GetValue<string>();
    await db.Create(MembersTable, new JsonObject
    {
      ["room_id"] = roomId,
      ["user_id"] = options.OwnerId,
      ["role"] = "host",
      ["joined_at"] = WireFormat.Iso(now)
    });

    return ToRoom(row);
  }

  public async Task CloseRoom(string roomId)
  {
    await db.DeleteMany(MembersTable, JsonSerializer.SerializeToElement(new[]
    {
      new { field = "room_id", @operator = "=", value = roomId }
    }));
    await db.DeleteMany(RoomsTable, JsonSerializer.SerializeToElement(new[]
    {
      new { field = "id", @operator = "=", value = roomId }
    }));
  }

  public async Task<RoomMember> JoinRoom(string roomId, string userId, string? joinCode = null)
  {
    var room = await LoadRoom(roomId);
    if (!string.IsNullOrEmpty(room.JoinCode) && room.JoinCode != joinCode)
      throw new InvalidJoinCodeException(roomId);

    var existing = await db.FindOne(MembersTable, JsonSerializer.SerializeToElement(new[]
    {
      new { field = "room_id", @operator = "=", value = roomId },
      new { field = "user_id", @operator = "=", value = userId }
    })) as JsonObject;
    if (existing != null) return ToMember(existing);

    if (room.Capacity is { } cap)
    {
      var current = await db.Count(MembersTable, JsonSerializer.SerializeToElement(new[]
      {
        new { field = "room_id", @operator = "=", value = roomId }
      }));
      if (current >= cap) throw new RoomCapacityExceededException(roomId, cap);
    }

    var joinedAt = clock.GetUtcNow();
    await db.Create(MembersTable, new JsonObject
    {
      ["room_id"] = roomId,
      ["user_id"] = userId,
      ["role"] = "guest",
      ["joined_at"] = WireFormat.Iso(joinedAt)
    });
    return new RoomMember(roomId, userId, "guest", joinedAt);
  }

  public Task LeaveRoom(string roomId, string userId) =>
    db.DeleteMany(MembersTable, JsonSerializer.SerializeToElement(new[]
    {
      new { field = "room_id", @operator = "=", value = roomId },
      new { field = "user_id", @operator = "=", value = userId }
    }));

  public async Task<RoomMember[]> ListMembers(string roomId)
  {
    var rows = await db.FindMany(MembersTable, JsonSerializer.SerializeToElement(new
    {
      where = new[] { new { field = "room_id", @operator = "=", value = roomId } },
      orderBy = new[] { new { field = "joined_at", direction = "asc" } }
    }));
    return rows.OfType<JsonObject>().Select(ToMember).ToArray();
  }

  public async Task<RoomMember> AssertCanAct(string roomId, string userId, string? requiredRole = null)
  {
    var row = await db.FindOne(MembersTable, JsonSerializer.SerializeToElement(new[]
    {
      new { field = "room_id", @operator = "=", value = roomId },
      new { field = "user_id", @operator = "=", value = userId }
    })) as JsonObject;
    if (row is null) throw new UnauthorizedRoomActionException(roomId, userId, requiredRole);
    var member = ToMember(row);
    if (requiredRole == "host" && member.Role != "host")
      throw new UnauthorizedRoomActionException(roomId, userId, "host");
    return member;
  }

  public async Task<RoomEvent> Broadcast(string roomId, BroadcastOptions evt)
  {
    var sentAt = evt.SentAt ?? clock.GetUtcNow();
    var roomEvent = new RoomEvent(roomId, evt.Kind, evt.Payload?.DeepClone(), sentAt);
    await realtime.Broadcast(ChannelFor(roomId), evt.Kind, new JsonObject
    {
      ["roomId"] = roomId,
      ["payload"] = evt.Payload?.DeepClone(),
      ["sentAt"] = WireFormat.Iso(sentAt)
    });
    return roomEvent;
  }

  private void DispatchTransportMessage(string channel, string clientId, string kind, JsonNode? data)
  {
    RoomEventHandler[] snapshot;
    string roomId;
    lock (subGate)
    {
      if (!channelSubs.TryGetValue(channel, out var entry) || entry.Handlers.Count == 0) return;
      roomId = entry.RoomId;
      snapshot = [.. entry.Handlers];
    }

    JsonNode? payload = data is JsonObject obj && obj.ContainsKey("payload") ? obj["payload"]?.DeepClone() : data?.DeepClone();
    var sentAt = data is JsonObject sObj && sObj["sentAt"]?.GetValueKind() == JsonValueKind.String
      ? DateTimeOffset.Parse(sObj["sentAt"]!.GetValue<string>(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal)
      : clock.GetUtcNow();

    var evt = new RoomEvent(roomId, kind, payload, sentAt);
    foreach (var handler in snapshot) _ = handler(evt);
  }

  public Action Subscribe(string roomId, RoomEventHandler handler)
  {
    var channel = ChannelFor(roomId);
    lock (subGate)
    {
      if (!channelSubs.TryGetValue(channel, out var entry))
      {
        entry = (roomId, []);
        channelSubs[channel] = entry;
      }
      entry.Handlers.Add(handler);
    }

    var active = true;
    return () =>
    {
      lock (subGate)
      {
        if (!active) return;
        active = false;
        if (!channelSubs.TryGetValue(channel, out var current)) return;
        current.Handlers.Remove(handler);
        if (current.Handlers.Count == 0) channelSubs.Remove(channel);
      }
    };
  }
}
