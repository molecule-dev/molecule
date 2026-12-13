using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using Molecule.Api;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class RealtimeRoomsTests
{
  private sealed class LocalRealtime : IRealtime
  {
    private readonly List<MessageHandler> handlers = [];
    public Task<Room> CreateRoom(string name, RoomOptions? options = null) => Task.FromResult(new Room(name, name, []));
    public Task JoinRoom(string roomId, string clientId) => Task.CompletedTask;
    public Task LeaveRoom(string roomId, string clientId) => Task.CompletedTask;
    public Task Broadcast(string roomId, string name, JsonNode? data)
    {
      foreach (var fn in handlers) fn(roomId, "server", name, data);
      return Task.CompletedTask;
    }
    public Task SendTo(string clientId, string name, JsonNode? data) => Task.CompletedTask;
    public void OnMessage(MessageHandler handler) => handlers.Add(handler);
    public void OnConnection(ConnectionHandler handler) { }
    public void OnDisconnection(DisconnectionHandler handler) { }
    public Task<PresenceInfo[]> GetPresence(string roomId) => Task.FromResult(Array.Empty<PresenceInfo>());
    public Task<Room[]> GetRooms() => Task.FromResult(Array.Empty<Room>());
    public Task Close() => Task.CompletedTask;
  }

  [Fact]
  public async Task RoomLifecycleAuthorisationAndPubSubMatchPublishedRealtimeRooms()
  {
    var expected = (await Published.RunJson("realtime-rooms.mjs", "{}")).AsObject();

    var dbPath = Path.Combine(Path.GetTempPath(), $"mol-rooms-{Guid.NewGuid():N}.db");
    await using var pool = new SqlPool(SqlDialect.Sqlite, $"Data Source={dbPath}", new DatabaseApi(new Bonds([])));
    await pool.Query("""
      CREATE TABLE realtime_rooms (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        capacity INTEGER,
        join_code TEXT,
        is_public INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      """);
    await pool.Query("""
      CREATE TABLE realtime_room_members (
        room_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (room_id, user_id)
      );
      """);
    var store = new SqlStore(pool, SqlDialect.Sqlite);
    var rooms = new RealtimeRoomsService(store, new LocalRealtime());

    Assert.Equal(expected["channel"]!.GetValue<string>(), RealtimeRoomsService.ChannelFor("room-1"));

    var room = await rooms.CreateRoom(new CreateRoomOptions("quiz-session", "host-1", Capacity: 2, JoinCode: "SECRET", Id: "room-1"));
    Assert.Equal(expected["room"]!["id"]!.GetValue<string>(), room.Id);
    Assert.Equal(expected["room"]!["kind"]!.GetValue<string>(), room.Kind);
    Assert.Equal(expected["room"]!["ownerId"]!.GetValue<string>(), room.OwnerId);
    Assert.Equal(expected["room"]!["capacity"]!.GetValue<int>(), room.Capacity);
    Assert.Equal(expected["room"]!["joinCode"]!.GetValue<string>(), room.JoinCode);
    Assert.Equal(expected["room"]!["isPublic"]!.GetValue<bool>(), room.IsPublic);

    var badCode = await Assert.ThrowsAsync<InvalidJoinCodeException>(() => rooms.JoinRoom("room-1", "guest-1", "WRONG"));
    Assert.Equal(expected["badCode"]!.GetValue<string>(), badCode.Message);

    var g1 = await rooms.JoinRoom("room-1", "guest-1", "SECRET");
    var g1Again = await rooms.JoinRoom("room-1", "guest-1", "SECRET");
    Assert.Equal(expected["g1Role"]!.GetValue<string>(), g1.Role);
    Assert.True(expected["g1Idempotent"]!.GetValue<bool>());
    Assert.Equal(g1.UserId, g1Again.UserId);
    Assert.Equal(g1.Role, g1Again.Role);

    var fullErr = await Assert.ThrowsAsync<RoomCapacityExceededException>(() => rooms.JoinRoom("room-1", "guest-2", "SECRET"));
    Assert.Equal(expected["fullErr"]!.GetValue<string>(), fullErr.Message);

    var guestAsHost = await Assert.ThrowsAsync<UnauthorizedRoomActionException>(() => rooms.AssertCanAct("room-1", "guest-1", "host"));
    Assert.Equal(expected["guestAsHostErr"]!.GetValue<string>(), guestAsHost.Message);

    var outsider = await Assert.ThrowsAsync<UnauthorizedRoomActionException>(() => rooms.AssertCanAct("room-1", "stranger"));
    Assert.Equal(expected["outsiderErr"]!.GetValue<string>(), outsider.Message);

    var hostCheck = await rooms.AssertCanAct("room-1", "host-1", "host");
    var guestCheck = await rooms.AssertCanAct("room-1", "guest-1", "guest");
    Assert.Equal(expected["hostRole"]!.GetValue<string>(), hostCheck.Role);
    Assert.Equal(expected["guestRole"]!.GetValue<string>(), guestCheck.Role);

    var membersBefore = await rooms.ListMembers("room-1");
    Assert.Equal(2, membersBefore.Length);
    Assert.Equal("host-1", membersBefore[0].UserId);
    Assert.Equal("guest-1", membersBefore[1].UserId);

    List<RoomEvent> received = [];
    var unsub = rooms.Subscribe("room-1", evt =>
    {
      received.Add(evt);
      return Task.CompletedTask;
    });
    await rooms.Broadcast("room-1", new BroadcastOptions("question-asked", new JsonObject { ["q"] = 1 }, DateTimeOffset.Parse("2026-05-01T12:00:00Z")));
    unsub();
    unsub();
    await rooms.Broadcast("room-1", new BroadcastOptions("after-unsub", new JsonObject { ["q"] = 2 }, DateTimeOffset.Parse("2026-05-01T12:01:00Z")));

    Assert.Single(received);
    var expEvt = expected["received"]!.AsArray()[0]!.AsObject();
    Assert.Equal(expEvt["roomId"]!.GetValue<string>(), received[0].RoomId);
    Assert.Equal(expEvt["kind"]!.GetValue<string>(), received[0].Kind);
    Assert.Equal(expEvt["payload"]!["q"]!.GetValue<int>(), received[0].Payload!["q"]!.GetValue<int>());

    await rooms.LeaveRoom("room-1", "guest-1");
    var membersAfter = await rooms.ListMembers("room-1");
    Assert.Single(membersAfter);
    Assert.Equal("host-1", membersAfter[0].UserId);

    await rooms.CloseRoom("room-1");
    var missing = await Assert.ThrowsAsync<RoomNotFoundException>(() => rooms.JoinRoom("room-1", "guest-3", "SECRET"));
    Assert.Equal(expected["missingErr"]!.GetValue<string>(), missing.Message);
  }
}
