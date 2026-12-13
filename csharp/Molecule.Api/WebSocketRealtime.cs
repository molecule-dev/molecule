using Molecule.Core;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
namespace Molecule.Api;

public interface IRealtimeTransport : IRealtime
{
  Task Accept(HttpContext http, int? maxFrameBytes = null);
}
public sealed class WebSocketRealtime(TimeProvider? time = null, int maxFrameBytes = 1048576) : IRealtimeTransport, IGuardedJoins, IAsyncDisposable
{
  public int MaxFrameBytes => maxFrameBytes;
  sealed class Peer(WebSocket socket, JsonObject auth, JsonObject headers)
  {
    public readonly string Id = Guid.NewGuid().ToString();
    public readonly JsonObject Auth = auth;
    public readonly JsonObject Headers = headers;
    public readonly WebSocket Socket = socket;
    public readonly HashSet<string> Joined = [];
    public readonly Channel<byte[]> Frames = Channel.CreateUnbounded<byte[]>(new UnboundedChannelOptions { SingleReader = true });
    public void Send(string name, object? data)
    {
      Frames.Writer.TryWrite(JsonSerializer.SerializeToUtf8Bytes(new { @event = name, data }));
    }
  }
  sealed class State(string id, string name, RoomOptions options)
  {
    public RoomOptions Options => options;
    public readonly OrderedDictionary<string, PresenceInfo> Members = [];
    public Room Snapshot() => new(id, name, Members.Keys.ToArray(), options.Metadata?.DeepClone().AsObject());
  }
  readonly Lock gate = new();
  readonly OrderedDictionary<string, State> rooms = [], protocol = [];
  readonly Dictionary<string, Peer> clients = [];
  readonly List<JoinGuard> guards = [];
  event MessageHandler? messages;
  event ConnectionHandler? connected;
  event DisconnectionHandler? disconnected;
  int counter;
  bool closed;
  DateTimeOffset Now => (time ?? TimeProvider.System).GetUtcNow();
  public void OnMessage(MessageHandler handler) => messages += handler;
  public void OnConnection(ConnectionHandler handler) => connected += handler;
  public void OnDisconnection(DisconnectionHandler handler) => disconnected += handler;
  public void OnJoinRequest(JoinGuard guard) { lock (gate) guards.Add(guard); }
  public Task<Room> CreateRoom(string name, RoomOptions? options = null)
  {
    lock (gate)
    {
      var id = "room_" + (++counter);
      var state = rooms[id] = new State(id, name, options ?? new());
      return Task.FromResult(state.Snapshot());
    }
  }
  State Require(string id, bool managed = false) => rooms.GetValueOrDefault(id) ?? (managed ? null : protocol.GetValueOrDefault(id)) ?? throw new InvalidOperationException($"Room \"{id}\" does not exist");
  public Task JoinRoom(string roomId, string clientId)
  {
    lock (gate)
    {
      var state = Require(roomId, true);
      if (state.Options.MaxClients is int max && max != 0 && state.Members.Count >= max) throw new InvalidOperationException($"Room \"{roomId}\" is full (max {max})");
      state.Members.TryAdd(clientId, new(clientId, Now));
    }
    return Task.CompletedTask;
  }
  public Task LeaveRoom(string roomId, string clientId)
  {
    lock (gate)
    {
      var state = Require(roomId, true);
      if (state.Members.Remove(clientId) && state.Members.Count == 0 && !state.Options.Persistent) rooms.Remove(roomId);
    }
    return Task.CompletedTask;
  }
  public Task Broadcast(string roomId, string name, JsonNode? data)
  {
    lock (gate) foreach (var id in Require(roomId).Members.Keys) clients.GetValueOrDefault(id)?.Send(name, data);
    return Task.CompletedTask;
  }
  public Task SendTo(string clientId, string name, JsonNode? data)
  {
    lock (gate)
    {
      if (!clients.TryGetValue(clientId, out var peer)) throw new InvalidOperationException($"Client \"{clientId}\" is not connected");
      peer.Send(name, data);
    }
    return Task.CompletedTask;
  }
  public Task<PresenceInfo[]> GetPresence(string roomId)
  {
    lock (gate) return Task.FromResult(Require(roomId).Members.Values.ToArray());
  }
  public Task<Room[]> GetRooms()
  {
    lock (gate) return Task.FromResult(rooms.Values.Concat(protocol.Values).Select(r => r.Snapshot()).ToArray());
  }
  public Task Close()
  {
    Peer[] active;
    lock (gate)
    {
      if (closed) return Task.CompletedTask;
      closed = true; active = clients.Values.ToArray(); clients.Clear(); rooms.Clear(); protocol.Clear(); guards.Clear();
      messages = null; connected = null; disconnected = null;
    }
    foreach (var peer in active) peer.Socket.Abort();
    return Task.CompletedTask;
  }
  public ValueTask DisposeAsync() => new(Close());
  void Notify(string room, State state)
  {
    var presence = state.Members.Keys.Select(clientId => new { clientId }).ToArray();
    foreach (var id in state.Members.Keys) clients.GetValueOrDefault(id)?.Send("molecule:presence", new { room, presence });
  }
  void Leave(Peer peer, string room, bool acknowledge)
  {
    peer.Joined.Remove(room);
    if (acknowledge) peer.Send("molecule:left", new { room });
    if (!protocol.TryGetValue(room, out var state) || !state.Members.Remove(peer.Id)) return;
    if (state.Members.Count == 0) protocol.Remove(room);
    else Notify(room, state);
  }
  async Task Join(Peer peer, string room)
  {
    JoinGuard[] checks;
    lock (gate) checks = guards.ToArray();
    var request = new JoinRequest(peer.Id, room, peer.Auth, peer.Headers);
    foreach (var guard in checks)
    {
      bool allowed;
      try { allowed = await guard(request); }
      catch (Exception) { peer.Send("molecule:join-denied", new { room, reason = "guard error" }); return; }
      if (!allowed) { peer.Send("molecule:join-denied", new { room, reason = "denied" }); return; }
    }
    lock (gate)
    {
      if (closed || !clients.ContainsKey(peer.Id)) return;
      if (!protocol.TryGetValue(room, out var state)) protocol.Add(room, state = new(room, room, new()));
      peer.Send("molecule:joined", new { room });
      if (peer.Joined.Add(room)) { state.Members.Add(peer.Id, new(peer.Id, Now)); Notify(room, state); }
    }
  }
  static string? Field(JsonObject? data, string key) => data?[key]?.GetValueKind() == JsonValueKind.String ? data[key]!.GetValue<string>() : null;
  async Task Dispatch(Peer peer, JsonObject frame)
  {
    var name = frame.ContainsKey("event") ? Field(frame, "event") : "message";
    if (string.IsNullOrEmpty(name) || frame["room"] is { } target && target.GetValueKind() != JsonValueKind.String) return;
    var data = frame["data"] as JsonObject;
    var room = Field(data, "room");
    switch (name)
    {
      case "molecule:join":
        if (string.IsNullOrEmpty(room)) peer.Send("molecule:join-denied", new { room = "", reason = "invalid payload" });
        else await Join(peer, room);
        return;
      case "molecule:leave":
        if (!string.IsNullOrEmpty(room)) lock (gate) Leave(peer, room, true);
        return;
      case "molecule:room-send":
        if (!string.IsNullOrEmpty(room) && Field(data, "event") is { Length: > 0 } action)
        {
          bool member;
          lock (gate) member = peer.Joined.Contains(room);
          if (member) messages?.Invoke(room, peer.Id, action, data!["data"]);
        }
        return;
    }
    if (name.StartsWith("molecule:", StringComparison.Ordinal)) return;
    var filter = Field(frame, "room");
    string[] targets;
    lock (gate) targets = rooms.Where(pair => pair.Value.Members.ContainsKey(peer.Id)).Select(p => p.Key).Concat(peer.Joined).ToArray();
    foreach (var key in targets) if (string.IsNullOrEmpty(filter) || key == filter) messages?.Invoke(key, peer.Id, name, frame["data"]);
  }
  public async Task Accept(HttpContext http, int? maxFrameBytes = null)
  {
    var limit = maxFrameBytes ?? MaxFrameBytes;
    var auth = new JsonObject();
    foreach (var pair in http.Request.Query) auth[pair.Key] = pair.Value.LastOrDefault();
    var headers = new JsonObject();
    foreach (var pair in http.Request.Headers) headers[pair.Key.ToLowerInvariant()] = pair.Value.Count == 1 ? JsonValue.Create(pair.Value[0]) : JsonSerializer.SerializeToNode(pair.Value.ToArray());
    using var socket = await http.WebSockets.AcceptWebSocketAsync();
    var peer = new Peer(socket, auth, headers);
    using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(http.RequestAborted);
    var token = lifetime.Token;
    lock (gate)
    {
      if (closed) { socket.Abort(); return; }
      clients.Add(peer.Id, peer);
    }
    async Task SendFrames()
    {
      try
      {
        await foreach (var frame in peer.Frames.Reader.ReadAllAsync(token)) await socket.SendAsync(frame, WebSocketMessageType.Text, true, token);
      }
      finally { await lifetime.CancelAsync(); }
    }
    var sender = SendFrames();
    try
    {
      connected?.Invoke(peer.Id, new JsonObject { ["remoteAddress"] = http.Connection.RemoteIpAddress?.ToString() });
      var buffer = new byte[8192];
      using var payload = new MemoryStream();
      while (!token.IsCancellationRequested)
      {
        var message = await socket.ReceiveAsync(buffer, token);
        if (message.MessageType == WebSocketMessageType.Close) break;
        if (payload.Length + message.Count > limit)
        {
          await socket.CloseOutputAsync(WebSocketCloseStatus.MessageTooBig, null, token); break;
        }
        payload.Write(buffer, 0, message.Count);
        if (!message.EndOfMessage) continue;
        JsonObject? frame;
        try { frame = JsonNode.Parse(payload.GetBuffer().AsSpan(0, (int)payload.Length)) as JsonObject; }
        catch (JsonException) { frame = null; }
        payload.SetLength(0);
        if (frame != null) await Dispatch(peer, frame);
      }
    }
    catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
    finally
    {
      lock (gate)
      {
        foreach (var state in rooms.Values) state.Members.Remove(peer.Id);
        foreach (var room in peer.Joined.ToArray()) Leave(peer, room, false);
        clients.Remove(peer.Id);
      }
      peer.Frames.Writer.TryComplete();
      try { await sender; } catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
      disconnected?.Invoke(peer.Id, "close:" + (int)(socket.CloseStatus ?? (WebSocketCloseStatus)1006));
      if (socket.State == WebSocketState.CloseReceived) await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
    }
  }
}
