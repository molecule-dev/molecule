using Microsoft.Extensions.Logging;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
namespace Molecule.Core;

public sealed record RoomOptions(int? MaxClients = null, JsonObject? Metadata = null, bool Persistent = false);
public sealed record Room(string Id, string Name, string[] Clients, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonObject? Metadata = null);
public sealed record PresenceInfo(string ClientId, DateTimeOffset JoinedAt, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonObject? Metadata = null);
public sealed record JoinRequest(string ClientId, string Room, JsonObject Auth, JsonObject? Headers = null);
public delegate void ConnectionHandler(string clientId, JsonObject? metadata);
public delegate void DisconnectionHandler(string clientId, string reason);
public delegate void MessageHandler(string roomId, string clientId, string name, JsonNode? data);
public delegate Task<bool> JoinGuard(JoinRequest request);
public interface IGuardedJoins { void OnJoinRequest(JoinGuard guard); }
public interface IRealtime
{
  Task<Room> CreateRoom(string name, RoomOptions? options = null);
  Task JoinRoom(string roomId, string clientId);
  Task LeaveRoom(string roomId, string clientId);
  Task Broadcast(string roomId, string name, JsonNode? data);
  Task SendTo(string clientId, string name, JsonNode? data);
  void OnMessage(MessageHandler handler);
  void OnConnection(ConnectionHandler handler);
  void OnDisconnection(DisconnectionHandler handler);
  Task<PresenceInfo[]> GetPresence(string roomId);
  Task<Room[]> GetRooms();
  Task Close();
}
public sealed class Realtime(Bonds registry, ILogger<Realtime>? log = null) : IRealtime, IGuardedJoins
{
  readonly ProviderAccess<IRealtime> access = new(registry, "realtime", "Realtime provider not configured. Bond one first using bond('realtime', provider).");
  readonly Lock gate = new();
  readonly Queue<Action<IRealtime>>[] pending = [new(), new(), new(), new()];
  public void SetProvider(IRealtime provider)
  {
    lock (gate)
    {
      access.SetProvider(provider);
      foreach (var queue in pending) while (queue.TryDequeue(out var register)) register(provider);
    }
  }
  public IRealtime GetProvider() => access.RequireProvider();
  public bool HasProvider() => access.HasProvider();
  void Register(int index, Action<IRealtime> register)
  {
    lock (gate)
    {
      if (HasProvider()) register(GetProvider());
      else pending[index].Enqueue(register);
    }
  }
  public void OnConnection(ConnectionHandler handler) => Register(0, p => p.OnConnection(handler));
  public void OnDisconnection(DisconnectionHandler handler) => Register(1, p => p.OnDisconnection(handler));
  public void OnMessage(MessageHandler handler) => Register(2, p => p.OnMessage(handler));
  public void OnJoinRequest(JoinGuard guard) => Register(3, p =>
  {
    if (p is IGuardedJoins transport) transport.OnJoinRequest(guard);
    else log?.LogWarning("Realtime provider does not implement onJoinRequest — a registered join guard cannot be enforced. If the transport supports client-initiated room joins they will be default-allowed.");
  });
  public Task<Room> CreateRoom(string name, RoomOptions? options = null) => GetProvider().CreateRoom(name, options);
  public Task JoinRoom(string roomId, string clientId) => GetProvider().JoinRoom(roomId, clientId);
  public Task LeaveRoom(string roomId, string clientId) => GetProvider().LeaveRoom(roomId, clientId);
  public Task Broadcast(string roomId, string name, JsonNode? data) => GetProvider().Broadcast(roomId, name, data);
  public Task SendTo(string clientId, string name, JsonNode? data) => GetProvider().SendTo(clientId, name, data);
  public Task<PresenceInfo[]> GetPresence(string roomId) => GetProvider().GetPresence(roomId);
  public Task<Room[]> GetRooms() => GetProvider().GetRooms();
  public Task Close() => GetProvider().Close();
}
