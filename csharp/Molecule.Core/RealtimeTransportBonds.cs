using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace Molecule.Core;

#region SSE Realtime Provider (@molecule/api-realtime-sse)

public sealed record SseRealtimeConfig(
  string Path = "/sse",
  int KeepAliveIntervalMs = 30_000,
  IReadOnlyDictionary<string, string>? Headers = null,
  string? CorsOrigin = null,
  int MaxBodyBytes = 1_048_576);

public sealed class SseRealtimeProvider : IRealtime, IGuardedJoins, IAsyncDisposable
{
  private sealed class RoomState(string id, string name, RoomOptions options)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public RoomOptions Options { get; } = options;
    public OrderedDictionary<string, PresenceInfo> Members { get; } = [];

    public Room Snapshot() => new(Id, Name, Members.Keys.ToArray(), Options.Metadata?.DeepClone().AsObject());
  }

  private sealed class ClientState(string clientId, JsonObject auth, JsonObject headers)
  {
    public string ClientId { get; } = clientId;
    public JsonObject Auth { get; } = auth;
    public JsonObject Headers { get; } = headers;
    public HashSet<string> ProtocolRooms { get; } = new(StringComparer.Ordinal);
    public Channel<string> Frames { get; } = Channel.CreateUnbounded<string>(new UnboundedChannelOptions { SingleReader = true });
    public CancellationTokenSource Shutdown { get; } = new();
    public volatile bool Ended;

    public void EnqueueFrame(string frame)
    {
      if (!Ended) Frames.Writer.TryWrite(frame);
    }

    public void Close()
    {
      Ended = true;
      Frames.Writer.TryComplete();
      try { Shutdown.Cancel(); } catch (ObjectDisposedException) { }
    }
  }

  private readonly SseRealtimeConfig config;
  private readonly string corsOrigin;
  private readonly TimeProvider clock;
  private readonly ILogSink logger;
  private readonly Lock gate = new();
  private readonly OrderedDictionary<string, RoomState> rooms = [];
  private readonly OrderedDictionary<string, OrderedDictionary<string, PresenceInfo>> protocolRooms = [];
  private readonly Dictionary<string, ClientState> clients = new(StringComparer.Ordinal);
  private readonly List<MessageHandler> messageHandlers = [];
  private readonly List<ConnectionHandler> connectionHandlers = [];
  private readonly List<DisconnectionHandler> disconnectionHandlers = [];
  private readonly List<JoinGuard> joinGuards = [];
  private int roomCounter;
  private bool closed;

  public string Path => config.Path;
  public string ResolvedCorsOrigin => corsOrigin;

  public SseRealtimeProvider(
    SseRealtimeConfig? config = null,
    TimeProvider? clock = null,
    ILogSink? logger = null,
    Func<string, string?>? environment = null)
  {
    this.config = config ?? new SseRealtimeConfig();
    this.clock = clock ?? TimeProvider.System;
    this.logger = logger ?? new ConsoleLogger();
    corsOrigin = this.config.CorsOrigin ?? ResolveDefaultCorsOrigin(environment ?? Environment.GetEnvironmentVariable, this.logger);
  }

  private static string ResolveDefaultCorsOrigin(Func<string, string?> env, ILogSink log)
  {
    if (string.Equals(env("NODE_ENV"), "production", StringComparison.Ordinal))
    {
      var appOrigin = env("APP_ORIGIN") ?? env("SITE_ORIGIN");
      if (!string.IsNullOrEmpty(appOrigin)) return appOrigin;
      log.Write(
        Severity.Warn,
        "Realtime SSE corsOrigin defaulted to \"*\" in production because neither corsOrigin, " +
        "APP_ORIGIN, nor SITE_ORIGIN is set — the realtime stream and message endpoints are " +
        "reachable cross-origin. Set corsOrigin explicitly, or APP_ORIGIN/SITE_ORIGIN, to close this.");
    }
    return "*";
  }

  public void MapEndpoints(IEndpointRouteBuilder endpoints)
  {
    endpoints.Map(config.Path, HandleRequestAsync);
  }

  private void ApplyCorsHeaders(HttpResponse response)
  {
    response.Headers["Access-Control-Allow-Origin"] = corsOrigin;
    if (corsOrigin != "*")
      response.Headers["Access-Control-Allow-Credentials"] = "true";
  }

  private static string FormatSse(string eventName, object? data)
  {
    if (string.IsNullOrEmpty(eventName) || eventName.Contains('\r') || eventName.Contains('\n'))
      throw new ArgumentException("Invalid SSE event name");
    var json = JsonSerializer.Serialize(data, WireFormat.Compact);
    return $"event: {eventName}\ndata: {json}\n\n";
  }

  private async Task RespondJsonAsync(HttpResponse response, int statusCode, object body)
  {
    if (response.HasStarted) return;
    response.StatusCode = statusCode;
    response.ContentType = "application/json";
    ApplyCorsHeaders(response);
    await response.WriteAsync(JsonSerializer.Serialize(body, WireFormat.Compact));
  }

  private static bool SameCredential(string expected, string actual)
  {
    var a = Encoding.UTF8.GetBytes(expected);
    var b = Encoding.UTF8.GetBytes(actual);
    return a.Length == b.Length && CryptographicOperations.FixedTimeEquals(a, b);
  }

  private static bool SameHandshake(ClientState client, HttpRequest request)
  {
    foreach (var key in new[] { "authorization", "cookie" })
    {
      if (client.Headers[key]?.GetValueKind() == JsonValueKind.String)
      {
        var expected = client.Headers[key]!.GetValue<string>();
        var actual = request.Headers.TryGetValue(key, out var vals) ? string.Join(", ", vals.ToArray()) : "";
        if (!SameCredential(expected, actual)) return false;
      }
    }

    if (client.Auth["token"]?.GetValueKind() == JsonValueKind.String)
    {
      var expectedToken = client.Auth["token"]!.GetValue<string>();
      var queryToken = request.Query["token"].FirstOrDefault();
      var authHeader = request.Headers.Authorization.FirstOrDefault() ?? "";
      var bearerToken = authHeader.StartsWith("Bearer ", StringComparison.Ordinal) ? authHeader[7..] : authHeader;
      var actual = !string.IsNullOrEmpty(queryToken) ? queryToken : bearerToken;
      return SameCredential(expectedToken, actual);
    }

    return true;
  }

  private static string? ExtractRoom(JsonNode? payload) =>
    payload is JsonObject obj && obj["room"]?.GetValueKind() == JsonValueKind.String && obj["room"]!.GetValue<string>() is { Length: > 0 } room
      ? room
      : null;

  private static List<string> ParseRequestedRooms(IQueryCollection query)
  {
    var requested = new List<string>();
    foreach (var pair in query)
    {
      if (pair.Key is not ("room" or "rooms")) continue;
      foreach (var val in pair.Value)
      {
        if (val is null) continue;
        foreach (var part in val.Split(','))
        {
          var room = part.Trim();
          if (room.Length > 0 && !requested.Contains(room, StringComparer.Ordinal))
            requested.Add(room);
        }
      }
    }
    return requested;
  }

  private async Task<(bool Allowed, string? Reason)> EvaluateJoinGuardsAsync(JoinRequest request)
  {
    JoinGuard[] snapshot;
    lock (gate) snapshot = joinGuards.ToArray();

    foreach (var guard in snapshot)
    {
      try
      {
        if (!await guard(request))
          return (false, "denied");
      }
      catch (Exception ex)
      {
        logger.Write(Severity.Warn, $"Realtime join guard threw for room \"{request.Room}\" (client \"{request.ClientId}\") — denying join", new { error = ex.Message });
        return (false, "guard error");
      }
    }
    return (true, null);
  }

  private void SendProtocolPresenceLocked(string room)
  {
    if (!protocolRooms.TryGetValue(room, out var members)) return;
    var presence = members.Values.Select(p => new { clientId = p.ClientId }).ToArray();
    var frame = FormatSse("molecule:presence", new { room, presence });
    foreach (var cid in members.Keys)
    {
      if (clients.TryGetValue(cid, out var c)) c.EnqueueFrame(frame);
    }
  }

  private bool UntrackProtocolMemberLocked(ClientState client, string room)
  {
    var removed = false;
    if (protocolRooms.TryGetValue(room, out var members))
    {
      removed = members.Remove(client.ClientId);
      if (members.Count == 0) protocolRooms.Remove(room);
    }
    client.ProtocolRooms.Remove(room);
    return removed;
  }

  private async Task HandleProtocolJoinAsync(ClientState client, string room)
  {
    var verdict = await EvaluateJoinGuardsAsync(new JoinRequest(client.ClientId, room, client.Auth, client.Headers));
    if (client.Ended) return;

    if (!verdict.Allowed)
    {
      client.EnqueueFrame(FormatSse("molecule:join-denied", new { room, reason = verdict.Reason }));
      return;
    }

    lock (gate)
    {
      if (closed || client.Ended || !clients.ContainsKey(client.ClientId)) return;
      if (!protocolRooms.TryGetValue(room, out var members))
      {
        members = [];
        protocolRooms.Add(room, members);
      }
      var alreadyMember = members.ContainsKey(client.ClientId);
      if (!alreadyMember)
      {
        members.Add(client.ClientId, new PresenceInfo(client.ClientId, clock.GetUtcNow()));
        client.ProtocolRooms.Add(room);
      }
      client.EnqueueFrame(FormatSse("molecule:joined", new { room }));
      if (!alreadyMember) SendProtocolPresenceLocked(room);
    }
  }

  private void RemoveClient(string clientId, string reason)
  {
    DisconnectionHandler[] disconnectSnapshot;
    lock (gate)
    {
      foreach (var key in rooms.Keys.ToArray())
      {
        var state = rooms[key];
        if (state.Members.Remove(clientId) && state.Members.Count == 0 && !state.Options.Persistent)
          rooms.Remove(key);
      }

      if (clients.TryGetValue(clientId, out var client))
      {
        foreach (var room in client.ProtocolRooms.ToArray())
        {
          UntrackProtocolMemberLocked(client, room);
          SendProtocolPresenceLocked(room);
        }
        client.Close();
        clients.Remove(clientId);
      }

      disconnectSnapshot = disconnectionHandlers.ToArray();
    }

    foreach (var handler in disconnectSnapshot) handler(clientId, reason);
  }

  public async Task HandleRequestAsync(HttpContext http)
  {
    var req = http.Request;
    var res = http.Response;

    if (HttpMethods.IsOptions(req.Method))
    {
      res.StatusCode = StatusCodes.Status204NoContent;
      ApplyCorsHeaders(res);
      res.Headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
      res.Headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
      return;
    }

    if (HttpMethods.IsGet(req.Method))
    {
      await HandleSseStreamAsync(http);
      return;
    }

    if (HttpMethods.IsPost(req.Method))
    {
      await HandlePostMessageAsync(http);
      return;
    }

    res.StatusCode = StatusCodes.Status405MethodNotAllowed;
    ApplyCorsHeaders(res);
  }

  private async Task HandleSseStreamAsync(HttpContext http)
  {
    var req = http.Request;
    var res = http.Response;

    var auth = new JsonObject();
    foreach (var pair in req.Query)
    {
      if (pair.Key is "room" or "rooms") continue;
      auth[pair.Key] = pair.Value.LastOrDefault();
    }
    if (req.Headers.Authorization.FirstOrDefault() is { } authHeader)
      auth["authorization"] = authHeader;

    var headers = new JsonObject();
    foreach (var pair in req.Headers)
    {
      var key = pair.Key.ToLowerInvariant();
      headers[key] = pair.Value.Count == 1
        ? JsonValue.Create(pair.Value[0])
        : JsonSerializer.SerializeToNode(pair.Value.ToArray());
    }

    var clientId = Guid.NewGuid().ToString();
    var client = new ClientState(clientId, auth, headers);

    ConnectionHandler[] connSnapshot;
    lock (gate)
    {
      if (closed)
      {
        res.StatusCode = StatusCodes.Status503ServiceUnavailable;
        return;
      }
      clients[clientId] = client;
      connSnapshot = connectionHandlers.ToArray();
    }

    res.StatusCode = StatusCodes.Status200OK;
    res.ContentType = "text/event-stream";
    res.Headers["Cache-Control"] = "no-cache";
    res.Headers["Connection"] = "keep-alive";
    res.Headers["X-Accel-Buffering"] = "no";
    ApplyCorsHeaders(res);
    if (config.Headers != null)
    {
      foreach (var (k, v) in config.Headers) res.Headers[k] = v;
    }

    client.EnqueueFrame(FormatSse("connected", new { clientId }));

    var remoteAddr = http.Connection.RemoteIpAddress?.ToString();
    var connMeta = new JsonObject { ["remoteAddress"] = remoteAddr };
    foreach (var handler in connSnapshot) handler(clientId, connMeta);

    var requestedRooms = ParseRequestedRooms(req.Query);
    if (requestedRooms.Count > 0)
    {
      _ = Task.Run(async () =>
      {
        try
        {
          foreach (var room in requestedRooms)
            await HandleProtocolJoinAsync(client, room);
        }
        catch (Exception ex)
        {
          logger.Write(Severity.Error, "Realtime SSE join-at-subscribe failed", new { error = ex.Message });
        }
      });
    }

    using var linked = CancellationTokenSource.CreateLinkedTokenSource(http.RequestAborted, client.Shutdown.Token);
    var token = linked.Token;
    var keepAliveInterval = TimeSpan.FromMilliseconds(Math.Max(100, config.KeepAliveIntervalMs));
    using var keepAliveTimer = clock.CreateTimer(_ => client.EnqueueFrame(": keepalive\n\n"), null, keepAliveInterval, keepAliveInterval);

    try
    {
      await res.StartAsync(token);
      await foreach (var frame in client.Frames.Reader.ReadAllAsync(token))
      {
        var bytes = Encoding.UTF8.GetBytes(frame);
        await res.Body.WriteAsync(bytes, token);
        await res.Body.FlushAsync(token);
      }
    }
    catch (OperationCanceledException) { }
    catch (IOException) { }
    finally
    {
      RemoveClient(clientId, "connection closed");
      client.Shutdown.Dispose();
    }
  }

  private async Task HandlePostMessageAsync(HttpContext http)
  {
    var req = http.Request;
    var res = http.Response;

    string bodyText;
    try
    {
      using var ms = new MemoryStream();
      var buffer = new byte[8192];
      long total = 0;
      while (true)
      {
        var n = await req.Body.ReadAsync(buffer, http.RequestAborted);
        if (n == 0) break;
        total += n;
        if (total > config.MaxBodyBytes)
        {
          await RespondJsonAsync(res, StatusCodes.Status413PayloadTooLarge, new { error = "Message is too large" });
          return;
        }
        ms.Write(buffer, 0, n);
      }
      bodyText = Encoding.UTF8.GetString(ms.ToArray());
    }
    catch (Exception ex)
    {
      logger.Write(Severity.Debug, "Realtime SSE POST failed", new { errorType = ex.GetType().Name });
      await RespondJsonAsync(res, StatusCodes.Status500InternalServerError, new { error = "Internal error" });
      return;
    }

    JsonObject? parsed;
    try
    {
      parsed = JsonNode.Parse(bodyText) as JsonObject;
    }
    catch (JsonException)
    {
      await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Invalid JSON" });
      return;
    }

    if (parsed == null)
    {
      await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Missing clientId" });
      return;
    }

    if (parsed["clientId"]?.GetValueKind() != JsonValueKind.String || parsed["clientId"]!.GetValue<string>() is not { Length: > 0 } clientId)
    {
      await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Missing clientId" });
      return;
    }

    ClientState? client;
    lock (gate) clients.TryGetValue(clientId, out client);

    if (client == null || !SameHandshake(client, req))
    {
      await RespondJsonAsync(res, StatusCodes.Status404NotFound, new { error = "Unknown clientId" });
      return;
    }

    string eventName;
    if (!parsed.ContainsKey("event"))
    {
      eventName = "message";
    }
    else if (parsed["event"]?.GetValueKind() == JsonValueKind.String &&
             parsed["event"]!.GetValue<string>() is { Length: > 0 } ev &&
             !ev.Contains('\r') && !ev.Contains('\n'))
    {
      eventName = ev;
    }
    else
    {
      await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Invalid event" });
      return;
    }

    var data = parsed["data"];

    if (eventName.StartsWith("molecule:", StringComparison.Ordinal))
    {
      await HandleProtocolPostAsync(client, eventName, data, res);
      return;
    }

    var targetRoom = parsed["room"]?.GetValueKind() == JsonValueKind.String ? parsed["room"]!.GetValue<string>() : null;
    List<string> dispatchRooms = [];
    MessageHandler[] handlersSnapshot;
    lock (gate)
    {
      foreach (var (roomId, state) in rooms)
      {
        if (!string.IsNullOrEmpty(targetRoom) && targetRoom != roomId) continue;
        if (state.Members.ContainsKey(clientId)) dispatchRooms.Add(roomId);
      }
      foreach (var room in client.ProtocolRooms)
      {
        if (!string.IsNullOrEmpty(targetRoom) && targetRoom != room) continue;
        dispatchRooms.Add(room);
      }
      handlersSnapshot = messageHandlers.ToArray();
    }

    foreach (var roomId in dispatchRooms)
    {
      foreach (var handler in handlersSnapshot)
        handler(roomId, clientId, eventName, data?.DeepClone());
    }

    await RespondJsonAsync(res, StatusCodes.Status200OK, new { ok = true });
  }

  private async Task HandleProtocolPostAsync(ClientState client, string eventName, JsonNode? data, HttpResponse res)
  {
    if (eventName == "molecule:join")
    {
      var room = ExtractRoom(data);
      if (room == null)
      {
        await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Invalid join payload" });
        return;
      }
      await RespondJsonAsync(res, StatusCodes.Status202Accepted, new { ok = true });
      _ = Task.Run(async () =>
      {
        try { await HandleProtocolJoinAsync(client, room); }
        catch (Exception ex)
        {
          logger.Write(Severity.Error, "Realtime SSE molecule:join handling failed — denying join", new { error = ex.Message });
          client.EnqueueFrame(FormatSse("molecule:join-denied", new { room, reason = "internal error" }));
        }
      });
      return;
    }

    if (eventName == "molecule:leave")
    {
      var room = ExtractRoom(data);
      if (room == null)
      {
        await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Invalid leave payload" });
        return;
      }
      lock (gate)
      {
        var changed = UntrackProtocolMemberLocked(client, room);
        client.EnqueueFrame(FormatSse("molecule:left", new { room }));
        if (changed) SendProtocolPresenceLocked(room);
      }
      await RespondJsonAsync(res, StatusCodes.Status202Accepted, new { ok = true });
      return;
    }

    if (eventName == "molecule:room-send")
    {
      if (data is not JsonObject payload ||
          payload["room"]?.GetValueKind() != JsonValueKind.String ||
          payload["room"]!.GetValue<string>() is not { Length: > 0 } room ||
          payload["event"]?.GetValueKind() != JsonValueKind.String ||
          payload["event"]!.GetValue<string>() is not { Length: > 0 } innerEvent)
      {
        await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = "Invalid room-send payload" });
        return;
      }

      MessageHandler[] handlersSnapshot;
      bool isMember;
      lock (gate)
      {
        isMember = client.ProtocolRooms.Contains(room);
        handlersSnapshot = isMember ? messageHandlers.ToArray() : [];
      }

      if (!isMember)
      {
        await RespondJsonAsync(res, StatusCodes.Status403Forbidden, new { error = $"Not joined to room \"{room}\"" });
        return;
      }

      var innerData = payload["data"];
      foreach (var handler in handlersSnapshot)
        handler(room, client.ClientId, innerEvent, innerData?.DeepClone());

      await RespondJsonAsync(res, StatusCodes.Status200OK, new { ok = true });
      return;
    }

    await RespondJsonAsync(res, StatusCodes.Status400BadRequest, new { error = $"Unknown reserved event \"{eventName}\"" });
  }

  public Task<Room> CreateRoom(string name, RoomOptions? options = null)
  {
    lock (gate)
    {
      var id = $"room_{++roomCounter}";
      var state = new RoomState(id, name, options ?? new RoomOptions());
      rooms.Add(id, state);
      return Task.FromResult(state.Snapshot());
    }
  }

  public Task JoinRoom(string roomId, string clientId)
  {
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
      if (state.Options.MaxClients is int max && max > 0 && state.Members.Count >= max)
        throw new InvalidOperationException($"Room \"{roomId}\" is full (max {max})");
      if (state.Members.ContainsKey(clientId)) return Task.CompletedTask;
      state.Members.Add(clientId, new PresenceInfo(clientId, clock.GetUtcNow()));
    }
    return Task.CompletedTask;
  }

  public Task LeaveRoom(string roomId, string clientId)
  {
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
      if (state.Members.Remove(clientId) && state.Members.Count == 0 && !state.Options.Persistent)
        rooms.Remove(roomId);
    }
    return Task.CompletedTask;
  }

  public Task Broadcast(string roomId, string name, JsonNode? data)
  {
    var frame = FormatSse(name, data);
    lock (gate)
    {
      if (rooms.TryGetValue(roomId, out var state))
      {
        foreach (var cid in state.Members.Keys)
          if (clients.TryGetValue(cid, out var c)) c.EnqueueFrame(frame);
        return Task.CompletedTask;
      }
      if (protocolRooms.TryGetValue(roomId, out var members))
      {
        foreach (var cid in members.Keys)
          if (clients.TryGetValue(cid, out var c)) c.EnqueueFrame(frame);
        return Task.CompletedTask;
      }
      throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
    }
  }

  public Task SendTo(string clientId, string name, JsonNode? data)
  {
    var frame = FormatSse(name, data);
    lock (gate)
    {
      if (!clients.TryGetValue(clientId, out var client))
        throw new InvalidOperationException($"Client \"{clientId}\" is not connected");
      client.EnqueueFrame(frame);
    }
    return Task.CompletedTask;
  }

  public void OnMessage(MessageHandler handler) { lock (gate) messageHandlers.Add(handler); }
  public void OnConnection(ConnectionHandler handler) { lock (gate) connectionHandlers.Add(handler); }
  public void OnDisconnection(DisconnectionHandler handler) { lock (gate) disconnectionHandlers.Add(handler); }
  public void OnJoinRequest(JoinGuard guard) { lock (gate) joinGuards.Add(guard); }

  public Task<PresenceInfo[]> GetPresence(string roomId)
  {
    lock (gate)
    {
      if (rooms.TryGetValue(roomId, out var state)) return Task.FromResult(state.Members.Values.ToArray());
      if (protocolRooms.TryGetValue(roomId, out var members)) return Task.FromResult(members.Values.ToArray());
      throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
    }
  }

  public Task<Room[]> GetRooms()
  {
    lock (gate)
    {
      var managed = rooms.Values.Select(s => s.Snapshot());
      var proto = protocolRooms.Select(kv => new Room(kv.Key, kv.Key, kv.Value.Keys.ToArray()));
      return Task.FromResult(managed.Concat(proto).ToArray());
    }
  }

  public Task Close()
  {
    ClientState[] active;
    lock (gate)
    {
      if (closed) return Task.CompletedTask;
      closed = true;
      active = clients.Values.ToArray();
      clients.Clear();
      rooms.Clear();
      protocolRooms.Clear();
      messageHandlers.Clear();
      connectionHandlers.Clear();
      disconnectionHandlers.Clear();
      joinGuards.Clear();
    }
    foreach (var client in active) client.Close();
    return Task.CompletedTask;
  }

  public ValueTask DisposeAsync() => new(Close());
}

#endregion

#region Socket.IO Realtime Provider (@molecule/api-realtime-socketio)

public sealed record SocketIoRealtimeConfig(
  string Path = "/socket.io",
  string Namespace = "/",
  int PingIntervalMs = 25_000,
  int PingTimeoutMs = 20_000,
  int MaxHttpBufferSize = 1_048_576);

public sealed class SocketIoRealtimeProvider : IRealtime, IGuardedJoins, IAsyncDisposable
{
  private sealed class RoomState(string id, string name, RoomOptions options)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public RoomOptions Options { get; } = options;
    public OrderedDictionary<string, PresenceInfo> Members { get; } = [];

    public Room Snapshot() => new(Id, Name, Members.Keys.ToArray(), Options.Metadata?.DeepClone().AsObject());
  }

  private sealed class SocketPeer(string id, WebSocket socket, JsonObject auth, JsonObject headers, string namespacePrefix, Channel<byte[]> outbound)
  {
    public string Id { get; } = id;
    public WebSocket Socket { get; } = socket;
    public JsonObject Auth { get; } = auth;
    public JsonObject Headers { get; } = headers;
    public HashSet<string> ProtocolRooms { get; } = new(StringComparer.Ordinal);
    public Channel<byte[]> Outbound { get; } = outbound;

    public void SendRaw(string packet)
    {
      Outbound.Writer.TryWrite(Encoding.UTF8.GetBytes(packet));
    }

    public void Emit(string eventName, object? data)
    {
      var arr = new JsonArray
      {
        JsonValue.Create(eventName),
        data is JsonNode node ? node.DeepClone() : JsonSerializer.SerializeToNode(data, WireFormat.Compact),
      };
      SendRaw($"42{namespacePrefix}{arr.ToJsonString(WireFormat.Compact)}");
    }
  }

  private readonly SocketIoRealtimeConfig config;
  private readonly string namespaceName;
  private readonly string namespacePrefix;
  private readonly TimeProvider clock;
  private readonly ILogSink logger;
  private readonly Lock gate = new();
  private readonly OrderedDictionary<string, RoomState> rooms = [];
  private readonly OrderedDictionary<string, OrderedDictionary<string, PresenceInfo>> protocolRooms = [];
  private readonly Dictionary<string, SocketPeer> peers = new(StringComparer.Ordinal);
  private readonly List<MessageHandler> messageHandlers = [];
  private readonly List<ConnectionHandler> connectionHandlers = [];
  private readonly List<DisconnectionHandler> disconnectionHandlers = [];
  private readonly List<JoinGuard> joinGuards = [];
  private int roomCounter;
  private bool closed;

  public string Path => config.Path;
  public string Namespace => namespaceName;

  public SocketIoRealtimeProvider(
    SocketIoRealtimeConfig? config = null,
    TimeProvider? clock = null,
    ILogSink? logger = null)
  {
    this.config = config ?? new SocketIoRealtimeConfig();
    namespaceName = string.IsNullOrEmpty(this.config.Namespace) ? "/" : this.config.Namespace;
    namespacePrefix = namespaceName == "/" ? "" : namespaceName + ",";
    this.clock = clock ?? TimeProvider.System;
    this.logger = logger ?? new ConsoleLogger();
  }

  public void MapEndpoints(IEndpointRouteBuilder endpoints)
  {
    var trimmed = config.Path.TrimEnd('/');
    endpoints.Map(trimmed.Length == 0 ? "/" : trimmed, HandleRequestAsync);
  }

  private static string? ExtractRoom(JsonNode? payload) =>
    payload is JsonObject obj && obj["room"]?.GetValueKind() == JsonValueKind.String && obj["room"]!.GetValue<string>() is { Length: > 0 } room
      ? room
      : null;

  private async Task<(bool Allowed, string? Reason)> EvaluateJoinGuardsAsync(JoinRequest request)
  {
    JoinGuard[] snapshot;
    lock (gate) snapshot = joinGuards.ToArray();

    foreach (var guard in snapshot)
    {
      try
      {
        if (!await guard(request)) return (false, "denied");
      }
      catch (Exception ex)
      {
        logger.Write(Severity.Warn, $"Realtime join guard threw for room \"{request.Room}\" (client \"{request.ClientId}\") — denying join", new { error = ex.Message });
        return (false, "guard error");
      }
    }
    return (true, null);
  }

  private void EmitProtocolPresenceLocked(string room)
  {
    var presence = protocolRooms.TryGetValue(room, out var members)
      ? members.Values.Select(p => new { clientId = p.ClientId }).ToArray()
      : [];
    if (members is null) return;
    foreach (var cid in members.Keys)
      if (peers.TryGetValue(cid, out var peer)) peer.Emit("molecule:presence", new { room, presence });
  }

  private bool UntrackProtocolMemberLocked(SocketPeer peer, string room)
  {
    var removed = false;
    if (protocolRooms.TryGetValue(room, out var members))
    {
      removed = members.Remove(peer.Id);
      if (members.Count == 0) protocolRooms.Remove(room);
    }
    peer.ProtocolRooms.Remove(room);
    return removed;
  }

  private async Task HandleProtocolJoinAsync(SocketPeer peer, JsonNode? payload)
  {
    var room = ExtractRoom(payload);
    if (room == null)
    {
      peer.Emit("molecule:join-denied", new { room = "", reason = "invalid payload" });
      return;
    }

    var verdict = await EvaluateJoinGuardsAsync(new JoinRequest(peer.Id, room, peer.Auth, peer.Headers));
    if (!verdict.Allowed)
    {
      peer.Emit("molecule:join-denied", new { room, reason = verdict.Reason });
      return;
    }

    lock (gate)
    {
      if (closed || !peers.ContainsKey(peer.Id)) return;
      if (!protocolRooms.TryGetValue(room, out var members))
      {
        members = [];
        protocolRooms.Add(room, members);
      }
      var alreadyMember = members.ContainsKey(peer.Id);
      if (!alreadyMember)
      {
        members.Add(peer.Id, new PresenceInfo(peer.Id, clock.GetUtcNow()));
        peer.ProtocolRooms.Add(room);
      }
      peer.Emit("molecule:joined", new { room });
      if (!alreadyMember) EmitProtocolPresenceLocked(room);
    }
  }

  public async Task HandleRequestAsync(HttpContext http)
  {
    if (!http.WebSockets.IsWebSocketRequest)
    {
      // Engine.IO v4 polling handshake response
      var sid = Guid.NewGuid().ToString("N")[..20];
      var open = JsonSerializer.Serialize(new
      {
        sid,
        upgrades = new[] { "websocket" },
        pingInterval = config.PingIntervalMs,
        pingTimeout = config.PingTimeoutMs,
        maxPayload = config.MaxHttpBufferSize,
      }, WireFormat.Compact);
      http.Response.StatusCode = StatusCodes.Status200OK;
      http.Response.ContentType = "text/plain; charset=UTF-8";
      await http.Response.WriteAsync("0" + open);
      return;
    }

    var headers = new JsonObject();
    foreach (var pair in http.Request.Headers)
    {
      var key = pair.Key.ToLowerInvariant();
      headers[key] = pair.Value.Count == 1
        ? JsonValue.Create(pair.Value[0])
        : JsonSerializer.SerializeToNode(pair.Value.ToArray());
    }

    using var socket = await http.WebSockets.AcceptWebSocketAsync();
    using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(http.RequestAborted);
    var token = lifetime.Token;

    var engineSid = Guid.NewGuid().ToString("N")[..20];
    var openFrame = "0" + JsonSerializer.Serialize(new
    {
      sid = engineSid,
      upgrades = Array.Empty<string>(),
      pingInterval = config.PingIntervalMs,
      pingTimeout = config.PingTimeoutMs,
      maxPayload = config.MaxHttpBufferSize,
    }, WireFormat.Compact);

    var rawOut = Channel.CreateUnbounded<byte[]>(new UnboundedChannelOptions { SingleReader = true });
    rawOut.Writer.TryWrite(Encoding.UTF8.GetBytes(openFrame));

    SocketPeer? peer = null;

    async Task PumpAsync()
    {
      try
      {
        await foreach (var bytes in rawOut.Reader.ReadAllAsync(token))
          await socket.SendAsync(bytes, WebSocketMessageType.Text, true, token);
      }
      finally
      {
        await lifetime.CancelAsync();
      }
    }

    var pump = PumpAsync();
    var disconnectReason = "transport close";

    try
    {
      var buffer = new byte[8192];
      using var ms = new MemoryStream();
      while (!token.IsCancellationRequested)
      {
        var result = await socket.ReceiveAsync(buffer, token);
        if (result.MessageType == WebSocketMessageType.Close) break;
        if (ms.Length + result.Count > config.MaxHttpBufferSize)
        {
          await socket.CloseOutputAsync(WebSocketCloseStatus.MessageTooBig, null, token);
          break;
        }
        ms.Write(buffer, 0, result.Count);
        if (!result.EndOfMessage) continue;

        var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
        ms.SetLength(0);
        if (text.Length == 0) continue;

        var eioType = text[0];
        if (eioType == '2')
        {
          rawOut.Writer.TryWrite(Encoding.UTF8.GetBytes(text.Length > 1 ? "3" + text[1..] : "3"));
          continue;
        }
        if (eioType == '1')
        {
          disconnectReason = "client namespace disconnect";
          break;
        }
        if (eioType != '4' || text.Length < 2) continue;

        var sioType = text[1];
        var rest = text[2..];
        var pktNamespace = "/";
        if (rest.StartsWith('/'))
        {
          var comma = rest.IndexOf(',');
          if (comma >= 0)
          {
            pktNamespace = rest[..comma];
            rest = rest[(comma + 1)..];
          }
          else
          {
            pktNamespace = rest;
            rest = "";
          }
        }

        if (pktNamespace != namespaceName) continue;

        if (sioType == '0' && peer == null)
        {
          JsonObject auth = new();
          if (!string.IsNullOrWhiteSpace(rest))
          {
            try
            {
              if (JsonNode.Parse(rest) is JsonObject parsedAuth) auth = parsedAuth;
            }
            catch (JsonException) { }
          }

          var socketId = Guid.NewGuid().ToString("N")[..20];
          peer = new SocketPeer(socketId, socket, auth, headers, namespacePrefix, rawOut);

          ConnectionHandler[] connSnapshot;
          lock (gate)
          {
            if (closed) { socket.Abort(); return; }
            peers[socketId] = peer;
            connSnapshot = connectionHandlers.ToArray();
          }

          var connectAck = $"40{namespacePrefix}{{\"sid\":\"{socketId}\"}}";
          peer.SendRaw(connectAck);

          var meta = new JsonObject { ["remoteAddress"] = http.Connection.RemoteIpAddress?.ToString() };
          foreach (var handler in connSnapshot) handler(socketId, meta);
          continue;
        }

        if (sioType == '1' && peer != null)
        {
          disconnectReason = "client namespace disconnect";
          break;
        }

        if (sioType == '2' && peer != null)
        {
          // Skip optional numeric ack id
          var idx = 0;
          while (idx < rest.Length && char.IsAsciiDigit(rest[idx])) idx++;
          var jsonPart = rest[idx..];
          JsonArray? eventArr;
          try { eventArr = JsonNode.Parse(jsonPart) as JsonArray; }
          catch (JsonException) { continue; }
          if (eventArr == null || eventArr.Count == 0 || eventArr[0]?.GetValueKind() != JsonValueKind.String) continue;

          var eventName = eventArr[0]!.GetValue<string>();
          var eventData = eventArr.Count > 1 ? eventArr[1] : null;
          await DispatchEventAsync(peer, eventName, eventData);
        }
      }
    }
    catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
    finally
    {
      if (peer != null)
      {
        DisconnectionHandler[] disconnectSnapshot;
        lock (gate)
        {
          foreach (var state in rooms.Values) state.Members.Remove(peer.Id);
          foreach (var room in peer.ProtocolRooms.ToArray())
          {
            UntrackProtocolMemberLocked(peer, room);
            EmitProtocolPresenceLocked(room);
          }
          peers.Remove(peer.Id);
          disconnectSnapshot = disconnectionHandlers.ToArray();
        }
        peer.Outbound.Writer.TryComplete();
        foreach (var handler in disconnectSnapshot) handler(peer.Id, disconnectReason);
      }

      rawOut.Writer.TryComplete();
      try { await pump; } catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
      if (socket.State == WebSocketState.CloseReceived)
        await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
    }
  }

  private async Task DispatchEventAsync(SocketPeer peer, string eventName, JsonNode? data)
  {
    if (eventName == "molecule:join")
    {
      try { await HandleProtocolJoinAsync(peer, data); }
      catch (Exception ex)
      {
        logger.Write(Severity.Error, "Realtime molecule:join handling failed — denying join", new { error = ex.Message });
        peer.Emit("molecule:join-denied", new { room = ExtractRoom(data) ?? "", reason = "internal error" });
      }
      return;
    }

    if (eventName == "molecule:leave")
    {
      var room = ExtractRoom(data);
      if (room == null) return;
      lock (gate)
      {
        var changed = UntrackProtocolMemberLocked(peer, room);
        peer.Emit("molecule:left", new { room });
        if (changed) EmitProtocolPresenceLocked(room);
      }
      return;
    }

    if (eventName == "molecule:room-send")
    {
      if (data is not JsonObject payload ||
          payload["room"]?.GetValueKind() != JsonValueKind.String ||
          payload["room"]!.GetValue<string>() is not { Length: > 0 } room ||
          payload["event"]?.GetValueKind() != JsonValueKind.String ||
          payload["event"]!.GetValue<string>() is not { Length: > 0 } innerEvent)
      {
        return;
      }

      MessageHandler[] handlersSnapshot;
      lock (gate)
      {
        if (!peer.ProtocolRooms.Contains(room)) return;
        handlersSnapshot = messageHandlers.ToArray();
      }
      var innerData = payload["data"];
      foreach (var handler in handlersSnapshot) handler(room, peer.Id, innerEvent, innerData?.DeepClone());
      return;
    }

    if (eventName.StartsWith("molecule:", StringComparison.Ordinal)) return;

    List<string> targets = [];
    MessageHandler[] snapshot;
    lock (gate)
    {
      foreach (var (roomId, state) in rooms)
        if (state.Members.ContainsKey(peer.Id)) targets.Add(roomId);
      foreach (var room in peer.ProtocolRooms) targets.Add(room);
      snapshot = messageHandlers.ToArray();
    }

    foreach (var roomId in targets)
    {
      foreach (var handler in snapshot) handler(roomId, peer.Id, eventName, data?.DeepClone());
    }
  }

  public Task<Room> CreateRoom(string name, RoomOptions? options = null)
  {
    lock (gate)
    {
      var id = $"room_{++roomCounter}";
      var state = new RoomState(id, name, options ?? new RoomOptions());
      rooms.Add(id, state);
      return Task.FromResult(state.Snapshot());
    }
  }

  public Task JoinRoom(string roomId, string clientId)
  {
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
      if (state.Members.ContainsKey(clientId)) return Task.CompletedTask;
      if (state.Options.MaxClients is int max && max > 0 && state.Members.Count >= max)
        throw new InvalidOperationException($"Room \"{roomId}\" is full (max {max})");
      state.Members.Add(clientId, new PresenceInfo(clientId, clock.GetUtcNow()));
    }
    return Task.CompletedTask;
  }

  public Task LeaveRoom(string roomId, string clientId)
  {
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
      if (state.Members.Remove(clientId) && state.Members.Count == 0 && !state.Options.Persistent)
        rooms.Remove(roomId);
    }
    return Task.CompletedTask;
  }

  public Task Broadcast(string roomId, string name, JsonNode? data)
  {
    lock (gate)
    {
      var recipients = new HashSet<string>(StringComparer.Ordinal);
      if (rooms.TryGetValue(roomId, out var state))
        foreach (var cid in state.Members.Keys) recipients.Add(cid);
      if (protocolRooms.TryGetValue(roomId, out var members))
        foreach (var cid in members.Keys) recipients.Add(cid);

      foreach (var cid in recipients)
        if (peers.TryGetValue(cid, out var peer)) peer.Emit(name, data);
    }
    return Task.CompletedTask;
  }

  public Task SendTo(string clientId, string name, JsonNode? data)
  {
    lock (gate)
    {
      if (!peers.TryGetValue(clientId, out var peer))
        throw new InvalidOperationException($"Client \"{clientId}\" is not connected");
      peer.Emit(name, data);
    }
    return Task.CompletedTask;
  }

  public void OnMessage(MessageHandler handler) { lock (gate) messageHandlers.Add(handler); }
  public void OnConnection(ConnectionHandler handler) { lock (gate) connectionHandlers.Add(handler); }
  public void OnDisconnection(DisconnectionHandler handler) { lock (gate) disconnectionHandlers.Add(handler); }
  public void OnJoinRequest(JoinGuard guard) { lock (gate) joinGuards.Add(guard); }

  public Task<PresenceInfo[]> GetPresence(string roomId)
  {
    lock (gate)
    {
      if (rooms.TryGetValue(roomId, out var state)) return Task.FromResult(state.Members.Values.ToArray());
      if (protocolRooms.TryGetValue(roomId, out var members)) return Task.FromResult(members.Values.ToArray());
      throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
    }
  }

  public Task<Room[]> GetRooms()
  {
    lock (gate)
    {
      var managed = rooms.Values.Select(s => s.Snapshot());
      var proto = protocolRooms.Select(kv => new Room(kv.Key, kv.Key, kv.Value.Keys.ToArray()));
      return Task.FromResult(managed.Concat(proto).ToArray());
    }
  }

  public Task Close()
  {
    SocketPeer[] active;
    lock (gate)
    {
      if (closed) return Task.CompletedTask;
      closed = true;
      active = peers.Values.ToArray();
      peers.Clear();
      rooms.Clear();
      protocolRooms.Clear();
      messageHandlers.Clear();
      connectionHandlers.Clear();
      disconnectionHandlers.Clear();
      joinGuards.Clear();
    }
    foreach (var peer in active)
    {
      peer.Outbound.Writer.TryComplete();
      peer.Socket.Abort();
    }
    return Task.CompletedTask;
  }

  public ValueTask DisposeAsync() => new(Close());
}

#endregion

#region Yjs CRDT Realtime Provider (@molecule/api-realtime-yjs)

public sealed record YjsOutboundMessage(string RoomId, string? ClientId, string Event, object? Data);

public sealed record YjsInboundMessage(string RoomId, string ClientId, string Event, object? Data);

public interface IYjsTransport
{
  void Send(YjsOutboundMessage message);
}

public sealed record YjsRealtimeConfig(
  IYjsTransport? Transport = null,
  Func<string>? GenerateClientId = null,
  Func<string>? GenerateRoomId = null);

public sealed class YjsAwareness
{
  private sealed record MetaEntry(uint Clock, long LastUpdated);

  private readonly Lock gate = new();
  private readonly Dictionary<ulong, JsonObject> states = [];
  private readonly Dictionary<ulong, MetaEntry> meta = [];
  private readonly TimeProvider clock;

  public ulong ClientId { get; }

  public YjsAwareness(ulong clientId, TimeProvider? clock = null)
  {
    ClientId = clientId;
    this.clock = clock ?? TimeProvider.System;
    // Mirror y-protocols/awareness: local awareness initializes with empty local state.
    states[clientId] = new JsonObject();
    meta[clientId] = new MetaEntry(0, this.clock.GetUtcNow().ToUnixTimeMilliseconds());
  }

  public IReadOnlyDictionary<ulong, JsonObject> GetStates()
  {
    lock (gate)
    {
      var copy = new Dictionary<ulong, JsonObject>(states.Count);
      foreach (var (k, v) in states) copy[k] = v.DeepClone().AsObject();
      return copy;
    }
  }

  public (ulong[] Added, ulong[] Updated, ulong[] Removed) ApplyUpdate(byte[] update)
  {
    var reader = new Lib0Reader(update);
    var count = reader.ReadVarUint();
    var added = new List<ulong>();
    var updated = new List<ulong>();
    var removed = new List<ulong>();
    var timestamp = clock.GetUtcNow().ToUnixTimeMilliseconds();

    lock (gate)
    {
      for (ulong i = 0; i < count; i++)
      {
        var cid = reader.ReadVarUint();
        var clk = (uint)reader.ReadVarUint();
        var stateJson = reader.ReadVarString();
        var parsed = JsonNode.Parse(stateJson);
        var stateObj = parsed as JsonObject;

        var hasMeta = meta.TryGetValue(cid, out var prevMeta);
        var currClock = hasMeta ? prevMeta!.Clock : 0u;
        var hasState = states.ContainsKey(cid);

        if (!hasMeta || currClock < clk || (currClock == clk && stateObj is null && hasState))
        {
          if (stateObj is null)
          {
            if (cid == ClientId && states.ContainsKey(ClientId))
              clk++;
            else
              states.Remove(cid);
          }
          else
          {
            states[cid] = stateObj;
          }

          meta[cid] = new MetaEntry(clk, timestamp);

          if (!hasMeta && stateObj is not null) added.Add(cid);
          else if (hasMeta && stateObj is null) removed.Add(cid);
          else if (stateObj is not null) updated.Add(cid);
        }
      }
    }

    return (added.ToArray(), updated.ToArray(), removed.ToArray());
  }

  public byte[] EncodeUpdate(IEnumerable<ulong> clientIds)
  {
    var ids = clientIds.ToArray();
    var writer = new Lib0Writer();
    writer.WriteVarUint((ulong)ids.Length);

    lock (gate)
    {
      foreach (var cid in ids)
      {
        var clk = meta.TryGetValue(cid, out var m) ? m.Clock : 0u;
        var json = states.TryGetValue(cid, out var state) ? state.ToJsonString(WireFormat.Compact) : "null";
        writer.WriteVarUint(cid);
        writer.WriteVarUint(clk);
        writer.WriteVarString(json);
      }
    }

    return writer.ToArray();
  }

  public ulong[] RemoveStates(IEnumerable<ulong> clientIds)
  {
    var removed = new List<ulong>();
    var timestamp = clock.GetUtcNow().ToUnixTimeMilliseconds();
    lock (gate)
    {
      foreach (var cid in clientIds)
      {
        if (states.Remove(cid))
        {
          var nextClock = meta.TryGetValue(cid, out var prev) ? prev.Clock + 1 : 1u;
          meta[cid] = new MetaEntry(nextClock, timestamp);
          removed.Add(cid);
        }
      }
    }
    return removed.ToArray();
  }
}

public sealed class YjsDoc
{
  private readonly Lock gate = new();
  private byte[] state = [0, 0];

  public ulong ClientId { get; }

  public YjsDoc(ulong? clientId = null)
  {
    ClientId = clientId ?? (ulong)RandomNumberGenerator.GetInt32(1, int.MaxValue);
  }

  public void ApplyUpdate(byte[] update)
  {
    ArgumentNullException.ThrowIfNull(update);
    lock (gate)
    {
      state = YjsUpdateCodec.MergeUpdates([state, update]);
    }
  }

  public byte[] EncodeStateAsUpdate()
  {
    lock (gate) return [.. state];
  }

  public byte[] EncodeStateVector()
  {
    lock (gate) return YjsUpdateCodec.EncodeStateVector(state);
  }
}

internal sealed class Lib0Reader(byte[] data)
{
  private int pos;
  public int Position => pos;
  public int Length => data.Length;

  public byte ReadByte()
  {
    if (pos >= data.Length) throw new InvalidDataException("Unexpected end of Yjs binary stream.");
    return data[pos++];
  }

  public ulong ReadVarUint()
  {
    ulong result = 0;
    int shift = 0;
    while (true)
    {
      var b = ReadByte();
      result |= (ulong)(b & 0x7F) << shift;
      if ((b & 0x80) == 0) return result;
      shift += 7;
      if (shift > 56) throw new InvalidDataException("Yjs varuint overflow.");
    }
  }

  public void SkipVarInt()
  {
    int count = 0;
    while (true)
    {
      var b = ReadByte();
      if ((b & 0x80) == 0) return;
      if (++count > 10) throw new InvalidDataException("Yjs varint overflow.");
    }
  }

  public byte[] ReadVarBytes()
  {
    var len = checked((int)ReadVarUint());
    if (pos + len > data.Length) throw new InvalidDataException("Unexpected end of Yjs byte slice.");
    var slice = new byte[len];
    Buffer.BlockCopy(data, pos, slice, 0, len);
    pos += len;
    return slice;
  }

  public string ReadVarString() => Encoding.UTF8.GetString(ReadVarBytes());

  public void SkipBytes(int count)
  {
    if (count < 0 || pos + count > data.Length) throw new InvalidDataException("Unexpected end of Yjs stream.");
    pos += count;
  }

  public void SkipAny()
  {
    var tag = ReadByte();
    switch (tag)
    {
      case 127: // undefined
      case 126: // null
      case 121: // false
      case 120: // true
        return;
      case 125: // varint
        SkipVarInt();
        return;
      case 124: // float32
        SkipBytes(4);
        return;
      case 123: // float64
      case 122: // bigint64
        SkipBytes(8);
        return;
      case 119: // string
      case 116: // Uint8Array
        SkipBytes(checked((int)ReadVarUint()));
        return;
      case 118: // object<string, any>
        {
          var count = ReadVarUint();
          for (ulong i = 0; i < count; i++)
          {
            SkipBytes(checked((int)ReadVarUint()));
            SkipAny();
          }
          return;
        }
      case 117: // array<any>
        {
          var count = ReadVarUint();
          for (ulong i = 0; i < count; i++) SkipAny();
          return;
        }
      default:
        throw new InvalidDataException($"Unknown lib0 Any tag: {tag}");
    }
  }

  public byte[] Slice(int start, int end)
  {
    var len = end - start;
    var slice = new byte[len];
    Buffer.BlockCopy(data, start, slice, 0, len);
    return slice;
  }
}

internal sealed class Lib0Writer
{
  private readonly MemoryStream ms = new();

  public void WriteByte(byte b) => ms.WriteByte(b);

  public void WriteRaw(byte[] bytes) => ms.Write(bytes, 0, bytes.Length);

  public void WriteVarUint(ulong value)
  {
    while (value > 0x7F)
    {
      ms.WriteByte((byte)((value & 0x7F) | 0x80));
      value >>= 7;
    }
    ms.WriteByte((byte)value);
  }

  public void WriteVarBytes(byte[] bytes)
  {
    WriteVarUint((ulong)bytes.Length);
    ms.Write(bytes, 0, bytes.Length);
  }

  public void WriteVarString(string text) => WriteVarBytes(Encoding.UTF8.GetBytes(text));

  public byte[] ToArray() => ms.ToArray();
}

internal static class YjsUpdateCodec
{
  private sealed record ParsedStruct(ulong Client, ulong Clock, ulong Length, byte Info, byte[] RawBytes);

  private sealed record ParsedUpdate(List<ParsedStruct> Structs, Dictionary<ulong, List<(ulong Clock, ulong Length)>> Deletes);

  private static ParsedUpdate DecodeUpdate(byte[] bytes)
  {
    var structs = new List<ParsedStruct>();
    var deletes = new Dictionary<ulong, List<(ulong Clock, ulong Length)>>();
    if (bytes.Length == 0) return new ParsedUpdate(structs, deletes);

    var r = new Lib0Reader(bytes);
    var numClients = r.ReadVarUint();
    for (ulong c = 0; c < numClients; c++)
    {
      var numStructs = r.ReadVarUint();
      var client = r.ReadVarUint();
      var clock = r.ReadVarUint();

      for (ulong s = 0; s < numStructs; s++)
      {
        var start = r.Position;
        var info = r.ReadByte();
        var tag = info & 0x1F;
        if (info == 10)
        {
          // Skip struct
          var skipLen = r.ReadVarUint();
          clock += skipLen;
          continue;
        }
        if (tag == 0)
        {
          // GC struct
          var gcLen = r.ReadVarUint();
          var raw = r.Slice(start, r.Position);
          structs.Add(new ParsedStruct(client, clock, gcLen, info, raw));
          clock += gcLen;
          continue;
        }

        // Item struct
        var hasOrigin = (info & 0x80) != 0;
        var hasRightOrigin = (info & 0x40) != 0;
        var cantCopyParent = (info & 0xC0) == 0;

        if (hasOrigin) { r.ReadVarUint(); r.ReadVarUint(); }
        if (hasRightOrigin) { r.ReadVarUint(); r.ReadVarUint(); }
        if (cantCopyParent)
        {
          var isKey = r.ReadVarUint() == 1;
          if (isKey) _ = r.ReadVarString();
          else { r.ReadVarUint(); r.ReadVarUint(); }
          if ((info & 0x20) != 0) _ = r.ReadVarString();
        }

        ulong itemLen = tag switch
        {
          1 => r.ReadVarUint(), // ContentDeleted
          2 => ReadJsonContentLen(r), // ContentJSON
          3 => ReadBinaryContentLen(r), // ContentBinary
          4 => (ulong)r.ReadVarString().Length, // ContentString (UTF-16 code units)
          5 => ReadEmbedContentLen(r), // ContentEmbed
          6 => ReadFormatContentLen(r), // ContentFormat
          7 => ReadTypeContentLen(r), // ContentType
          8 => ReadAnyContentLen(r), // ContentAny
          9 => ReadDocContentLen(r), // ContentDoc
          _ => throw new InvalidDataException($"Unknown Yjs item content tag: {tag}"),
        };

        var itemRaw = r.Slice(start, r.Position);
        structs.Add(new ParsedStruct(client, clock, itemLen, info, itemRaw));
        clock += itemLen;
      }
    }

    if (r.Position < r.Length)
    {
      var numDsClients = r.ReadVarUint();
      for (ulong i = 0; i < numDsClients; i++)
      {
        var client = r.ReadVarUint();
        var numDeletes = r.ReadVarUint();
        if (numDeletes > 0)
        {
          if (!deletes.TryGetValue(client, out var list))
          {
            list = [];
            deletes[client] = list;
          }
          for (ulong d = 0; d < numDeletes; d++)
            list.Add((r.ReadVarUint(), r.ReadVarUint()));
        }
      }
    }

    return new ParsedUpdate(structs, deletes);
  }

  private static ulong ReadJsonContentLen(Lib0Reader r)
  {
    var len = r.ReadVarUint();
    for (ulong i = 0; i < len; i++) _ = r.ReadVarString();
    return len;
  }

  private static ulong ReadBinaryContentLen(Lib0Reader r) { _ = r.ReadVarBytes(); return 1; }
  private static ulong ReadEmbedContentLen(Lib0Reader r) { _ = r.ReadVarString(); return 1; }
  private static ulong ReadFormatContentLen(Lib0Reader r) { _ = r.ReadVarString(); _ = r.ReadVarString(); return 1; }

  private static ulong ReadTypeContentLen(Lib0Reader r)
  {
    var typeRef = r.ReadVarUint();
    if (typeRef is 3 or 5) _ = r.ReadVarString();
    return 1;
  }

  private static ulong ReadAnyContentLen(Lib0Reader r)
  {
    var len = r.ReadVarUint();
    for (ulong i = 0; i < len; i++) r.SkipAny();
    return len;
  }

  private static ulong ReadDocContentLen(Lib0Reader r)
  {
    _ = r.ReadVarString();
    r.SkipAny();
    return 1;
  }

  private static ParsedStruct SliceRight(ParsedStruct s, ulong diff)
  {
    var tag = s.Info & 0x1F;
    var newClock = s.Clock + diff;
    var newLen = s.Length - diff;

    if (tag == 0)
    {
      var w = new Lib0Writer();
      w.WriteByte(0);
      w.WriteVarUint(newLen);
      return new ParsedStruct(s.Client, newClock, newLen, 0, w.ToArray());
    }

    var r = new Lib0Reader(s.RawBytes);
    var info = r.ReadByte();
    var hasOrigin = (info & 0x80) != 0;
    var hasRightOrigin = (info & 0x40) != 0;
    var cantCopyParent = (info & 0xC0) == 0;

    if (hasOrigin) { r.ReadVarUint(); r.ReadVarUint(); }
    (ulong Client, ulong Clock)? rightOrigin = hasRightOrigin ? (r.ReadVarUint(), r.ReadVarUint()) : null;
    if (cantCopyParent)
    {
      var isKey = r.ReadVarUint() == 1;
      if (isKey) _ = r.ReadVarString();
      else { r.ReadVarUint(); r.ReadVarUint(); }
      if ((info & 0x20) != 0) _ = r.ReadVarString();
    }

    var wItem = new Lib0Writer();
    byte newInfo = (byte)((info & 0x1F) | 0x80 | (hasRightOrigin ? 0x40 : 0));
    wItem.WriteByte(newInfo);
    // Left origin of sliced right item is (client, clock + diff - 1)
    wItem.WriteVarUint(s.Client);
    wItem.WriteVarUint(newClock - 1);
    if (rightOrigin is { } ro)
    {
      wItem.WriteVarUint(ro.Client);
      wItem.WriteVarUint(ro.Clock);
    }

    switch (tag)
    {
      case 1: // ContentDeleted
        _ = r.ReadVarUint();
        wItem.WriteVarUint(newLen);
        break;
      case 4: // ContentString
        var str = r.ReadVarString();
        wItem.WriteVarString(str[(int)diff..]);
        break;
      case 2: // ContentJSON
        {
          var count = r.ReadVarUint();
          wItem.WriteVarUint(newLen);
          for (ulong i = 0; i < count; i++)
          {
            var entry = r.ReadVarString();
            if (i >= diff) wItem.WriteVarString(entry);
          }
          break;
        }
      case 8: // ContentAny
        {
          var count = r.ReadVarUint();
          wItem.WriteVarUint(newLen);
          for (ulong i = 0; i < count; i++)
          {
            var aStart = r.Position;
            r.SkipAny();
            if (i >= diff) wItem.WriteRaw(r.Slice(aStart, r.Position));
          }
          break;
        }
      default:
        throw new InvalidDataException($"Cannot slice Yjs struct of content tag {tag}");
    }

    return new ParsedStruct(s.Client, newClock, newLen, newInfo, wItem.ToArray());
  }

  public static byte[] MergeUpdates(IReadOnlyList<byte[]> updates)
  {
    var byClient = new Dictionary<ulong, List<ParsedStruct>>();
    var deletesByClient = new Dictionary<ulong, List<(ulong Clock, ulong Length)>>();

    foreach (var raw in updates)
    {
      var parsed = DecodeUpdate(raw);
      foreach (var s in parsed.Structs)
      {
        if (!byClient.TryGetValue(s.Client, out var list))
        {
          list = [];
          byClient[s.Client] = list;
        }
        list.Add(s);
      }
      foreach (var (client, dList) in parsed.Deletes)
      {
        if (!deletesByClient.TryGetValue(client, out var merged))
        {
          merged = [];
          deletesByClient[client] = merged;
        }
        merged.AddRange(dList);
      }
    }

    var clientBlocks = new List<(ulong Client, ulong StartClock, List<byte[]> Structs)>();
    foreach (var client in byClient.Keys.OrderByDescending(k => k))
    {
      var items = byClient[client];
      items.Sort((a, b) => a.Clock.CompareTo(b.Clock));

      var emitted = new List<byte[]>();
      ulong startClock = 0;
      ulong cursor = 0;

      foreach (var rawItem in items)
      {
        var item = rawItem;
        if (emitted.Count == 0)
        {
          startClock = item.Clock;
          emitted.Add(item.RawBytes);
          cursor = item.Clock + item.Length;
          continue;
        }

        if (item.Clock + item.Length <= cursor) continue;

        if (item.Clock > cursor)
        {
          var skip = new Lib0Writer();
          skip.WriteByte(10);
          skip.WriteVarUint(item.Clock - cursor);
          emitted.Add(skip.ToArray());
          emitted.Add(item.RawBytes);
          cursor = item.Clock + item.Length;
        }
        else if (item.Clock < cursor)
        {
          var sliced = SliceRight(item, cursor - item.Clock);
          emitted.Add(sliced.RawBytes);
          cursor = sliced.Clock + sliced.Length;
        }
        else
        {
          emitted.Add(item.RawBytes);
          cursor = item.Clock + item.Length;
        }
      }

      if (emitted.Count > 0)
        clientBlocks.Add((client, startClock, emitted));
    }

    var w = new Lib0Writer();
    w.WriteVarUint((ulong)clientBlocks.Count);
    foreach (var (client, startClock, emitted) in clientBlocks)
    {
      w.WriteVarUint((ulong)emitted.Count);
      w.WriteVarUint(client);
      w.WriteVarUint(startClock);
      foreach (var raw in emitted) w.WriteRaw(raw);
    }

    // Coalesce and write DeleteSet
    var mergedDeletes = new List<(ulong Client, List<(ulong Clock, ulong Length)> Ranges)>();
    foreach (var client in deletesByClient.Keys.OrderByDescending(k => k))
    {
      var ranges = deletesByClient[client];
      ranges.Sort((a, b) => a.Clock.CompareTo(b.Clock));
      var coalesced = new List<(ulong Clock, ulong Length)>();
      foreach (var range in ranges)
      {
        if (coalesced.Count == 0)
        {
          coalesced.Add(range);
        }
        else
        {
          var last = coalesced[^1];
          if (range.Clock <= last.Clock + last.Length)
          {
            var newEnd = Math.Max(last.Clock + last.Length, range.Clock + range.Length);
            coalesced[^1] = (last.Clock, newEnd - last.Clock);
          }
          else
          {
            coalesced.Add(range);
          }
        }
      }
      if (coalesced.Count > 0) mergedDeletes.Add((client, coalesced));
    }

    w.WriteVarUint((ulong)mergedDeletes.Count);
    foreach (var (client, ranges) in mergedDeletes)
    {
      w.WriteVarUint(client);
      w.WriteVarUint((ulong)ranges.Count);
      foreach (var (clk, len) in ranges)
      {
        w.WriteVarUint(clk);
        w.WriteVarUint(len);
      }
    }

    return w.ToArray();
  }

  public static byte[] EncodeStateVector(byte[] update)
  {
    var parsed = DecodeUpdate(update);
    var states = new List<(ulong Client, ulong Clock)>();
    foreach (var group in parsed.Structs.GroupBy(s => s.Client).OrderByDescending(g => g.Key))
    {
      ulong clock = 0;
      foreach (var s in group.OrderBy(x => x.Clock))
      {
        if (s.Clock > clock) break;
        if (s.Clock + s.Length > clock) clock = s.Clock + s.Length;
      }
      if (clock > 0) states.Add((group.Key, clock));
    }

    var w = new Lib0Writer();
    w.WriteVarUint((ulong)states.Count);
    foreach (var (client, clock) in states)
    {
      w.WriteVarUint(client);
      w.WriteVarUint(clock);
    }
    return w.ToArray();
  }
}

public sealed class YjsRealtimeProvider : IRealtime, IAsyncDisposable
{
  public const string UpdateEvent = "yjs:update";
  public const string AwarenessEvent = "yjs:awareness";

  private sealed class RoomState(string id, string name, RoomOptions options, YjsDoc doc, YjsAwareness awareness)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public RoomOptions Options { get; } = options;
    public YjsDoc Doc { get; } = doc;
    public YjsAwareness Awareness { get; } = awareness;
    public OrderedDictionary<string, PresenceInfo> Presence { get; } = [];
    public Dictionary<string, HashSet<ulong>> IntroducedAwarenessIds { get; } = new(StringComparer.Ordinal);

    public Room Snapshot() => new(Id, Name, Presence.Keys.ToArray(), Options.Metadata?.DeepClone().AsObject());
  }

  private readonly YjsRealtimeConfig config;
  private readonly Func<string> generateRoomId;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private readonly OrderedDictionary<string, RoomState> rooms = [];
  private readonly OrderedDictionary<string, JsonObject?> clients = [];
  private readonly List<MessageHandler> messageHandlers = [];
  private readonly List<ConnectionHandler> connectionHandlers = [];
  private readonly List<DisconnectionHandler> disconnectionHandlers = [];
  private readonly List<YjsOutboundMessage> outboundQueue = [];
  private int roomCounter;

  public YjsRealtimeProvider(YjsRealtimeConfig? config = null, TimeProvider? clock = null)
  {
    this.config = config ?? new YjsRealtimeConfig();
    this.clock = clock ?? TimeProvider.System;
    generateRoomId = this.config.GenerateRoomId ?? (() => $"room_{Interlocked.Increment(ref roomCounter)}");
  }

  public static uint ClientIdToAwarenessId(string clientId)
  {
    uint hash = 2166136261u;
    foreach (char c in clientId)
    {
      hash ^= c;
      hash = unchecked(hash * 16777619u);
    }
    return hash;
  }

  private static byte[] EnsureBinary(object? data, string eventName)
  {
    if (data is byte[] bytes) return bytes;
    throw new ArgumentException($"Event \"{eventName}\" requires Uint8Array data");
  }

  private void Deliver(YjsOutboundMessage message)
  {
    if (config.Transport != null)
      config.Transport.Send(message);
    else
      lock (gate) outboundQueue.Add(message);
  }

  private void BroadcastExcept(string roomId, string? excludeClientId, string eventName, object? data)
  {
    string[] targets;
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state)) return;
      targets = state.Presence.Keys.Where(cid => cid != excludeClientId).ToArray();
    }
    foreach (var cid in targets)
      Deliver(new YjsOutboundMessage(roomId, cid, eventName, data));
  }

  public Task<Room> CreateRoom(string name, RoomOptions? options = null)
  {
    var id = generateRoomId();
    var opts = options ?? new RoomOptions();
    var doc = new YjsDoc();
    var awareness = new YjsAwareness(doc.ClientId, clock);
    var state = new RoomState(id, name, opts, doc, awareness);
    lock (gate) rooms.Add(id, state);
    return Task.FromResult(state.Snapshot());
  }

  public Task JoinRoom(string roomId, string clientId)
  {
    ConnectionHandler[]? connHandlers = null;
    byte[] docSnapshot;
    byte[]? awarenessSnapshot = null;

    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
      if (state.Options.MaxClients is int max && max > 0 && state.Presence.Count >= max)
        throw new InvalidOperationException($"Room \"{roomId}\" is full (max {max})");
      if (state.Presence.ContainsKey(clientId))
        return Task.CompletedTask;

      if (!clients.ContainsKey(clientId))
      {
        clients.Add(clientId, null);
        connHandlers = connectionHandlers.ToArray();
      }

      state.Presence.Add(clientId, new PresenceInfo(clientId, clock.GetUtcNow()));
      docSnapshot = state.Doc.EncodeStateAsUpdate();

      var peerIds = state.Awareness.GetStates().Keys.Where(id => id != state.Awareness.ClientId).ToArray();
      if (peerIds.Length > 0)
        awarenessSnapshot = state.Awareness.EncodeUpdate(peerIds);
    }

    if (connHandlers != null)
      foreach (var handler in connHandlers) handler(clientId, null);

    Deliver(new YjsOutboundMessage(roomId, clientId, UpdateEvent, docSnapshot));
    if (awarenessSnapshot != null)
      Deliver(new YjsOutboundMessage(roomId, clientId, AwarenessEvent, awarenessSnapshot));

    return Task.CompletedTask;
  }

  public Task LeaveRoom(string roomId, string clientId)
  {
    byte[]? removalUpdate = null;

    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");
      if (!state.Presence.Remove(clientId))
        return Task.CompletedTask;

      var idsToRemove = new HashSet<ulong>();
      if (state.IntroducedAwarenessIds.TryGetValue(clientId, out var tracked))
        foreach (var id in tracked) idsToRemove.Add(id);
      idsToRemove.Add(ClientIdToAwarenessId(clientId));

      var liveStates = state.Awareness.GetStates();
      var liveIds = idsToRemove.Where(id => liveStates.ContainsKey(id)).ToArray();
      if (liveIds.Length > 0)
      {
        state.Awareness.RemoveStates(liveIds);
        removalUpdate = state.Awareness.EncodeUpdate(liveIds);
      }
      state.IntroducedAwarenessIds.Remove(clientId);

      if (state.Presence.Count == 0 && !state.Options.Persistent)
        rooms.Remove(roomId);
    }

    if (removalUpdate != null)
      BroadcastExcept(roomId, clientId, AwarenessEvent, removalUpdate);

    return Task.CompletedTask;
  }

  public Task Broadcast(string roomId, string name, JsonNode? data) =>
    BroadcastObject(roomId, name, data);

  public Task BroadcastBinary(string roomId, string name, byte[] data) =>
    BroadcastObject(roomId, name, data);

  public Task BroadcastObject(string roomId, string name, object? data)
  {
    string[] members;
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");

      if (name == UpdateEvent)
      {
        var bytes = EnsureBinary(data, UpdateEvent);
        state.Doc.ApplyUpdate(bytes);
      }
      else if (name == AwarenessEvent)
      {
        var bytes = EnsureBinary(data, AwarenessEvent);
        state.Awareness.ApplyUpdate(bytes);
      }

      members = state.Presence.Keys.ToArray();
    }

    foreach (var cid in members)
      Deliver(new YjsOutboundMessage(roomId, cid, name, data));

    return Task.CompletedTask;
  }

  public Task SendTo(string clientId, string name, JsonNode? data) =>
    SendObjectTo(clientId, name, data);

  public Task SendObjectTo(string clientId, string name, object? data)
  {
    string roomId = "";
    lock (gate)
    {
      if (!clients.ContainsKey(clientId))
        throw new InvalidOperationException($"Client \"{clientId}\" is not connected");
      foreach (var (id, state) in rooms)
      {
        if (state.Presence.ContainsKey(clientId))
        {
          roomId = id;
          break;
        }
      }
    }
    Deliver(new YjsOutboundMessage(roomId, clientId, name, data));
    return Task.CompletedTask;
  }

  public void OnMessage(MessageHandler handler) { lock (gate) messageHandlers.Add(handler); }
  public void OnConnection(ConnectionHandler handler) { lock (gate) connectionHandlers.Add(handler); }
  public void OnDisconnection(DisconnectionHandler handler) { lock (gate) disconnectionHandlers.Add(handler); }

  public Task<PresenceInfo[]> GetPresence(string roomId)
  {
    lock (gate)
    {
      if (!rooms.TryGetValue(roomId, out var state))
        throw new InvalidOperationException($"Room \"{roomId}\" does not exist");

      var awarenessStates = state.Awareness.GetStates();
      var result = new List<PresenceInfo>(state.Presence.Count);
      foreach (var (cid, info) in state.Presence)
      {
        JsonObject? awarenessState = null;
        if (state.IntroducedAwarenessIds.TryGetValue(cid, out var introduced))
        {
          foreach (var aid in introduced)
          {
            if (awarenessStates.TryGetValue(aid, out var found))
            {
              awarenessState = found;
              break;
            }
          }
        }
        if (awarenessState is null)
          awarenessStates.TryGetValue(ClientIdToAwarenessId(cid), out awarenessState);

        JsonObject? meta = info.Metadata?.DeepClone().AsObject();
        if (awarenessState != null)
        {
          meta ??= new JsonObject();
          meta["awareness"] = awarenessState.DeepClone();
        }
        result.Add(new PresenceInfo(info.ClientId, info.JoinedAt, meta));
      }
      return Task.FromResult(result.ToArray());
    }
  }

  public Task<Room[]> GetRooms()
  {
    lock (gate) return Task.FromResult(rooms.Values.Select(s => s.Snapshot()).ToArray());
  }

  public void ApplyInbound(YjsInboundMessage message)
  {
    ConnectionHandler[]? connHandlers = null;
    MessageHandler[]? msgHandlers = null;
    byte[]? relayBytes = null;
    string? relayEvent = null;

    lock (gate)
    {
      if (!rooms.TryGetValue(message.RoomId, out var state)) return;

      if (!clients.ContainsKey(message.ClientId))
      {
        clients.Add(message.ClientId, null);
        connHandlers = connectionHandlers.ToArray();
      }

      if (message.Event == UpdateEvent)
      {
        var bytes = EnsureBinary(message.Data, UpdateEvent);
        state.Doc.ApplyUpdate(bytes);
        relayBytes = bytes;
        relayEvent = UpdateEvent;
      }
      else if (message.Event == AwarenessEvent)
      {
        var bytes = EnsureBinary(message.Data, AwarenessEvent);
        var (added, updated, _) = state.Awareness.ApplyUpdate(bytes);
        if (added.Length > 0 || updated.Length > 0)
        {
          if (!state.IntroducedAwarenessIds.TryGetValue(message.ClientId, out var set))
          {
            set = [];
            state.IntroducedAwarenessIds[message.ClientId] = set;
          }
          foreach (var id in added) set.Add(id);
          foreach (var id in updated) set.Add(id);
        }
        relayBytes = bytes;
        relayEvent = AwarenessEvent;
      }
      else
      {
        msgHandlers = messageHandlers.ToArray();
      }
    }

    if (connHandlers != null)
      foreach (var handler in connHandlers) handler(message.ClientId, null);

    if (relayEvent != null)
    {
      BroadcastExcept(message.RoomId, message.ClientId, relayEvent, relayBytes);
      return;
    }

    if (msgHandlers != null)
    {
      var node = message.Data is JsonNode n ? n.DeepClone() : JsonSerializer.SerializeToNode(message.Data, WireFormat.Compact);
      foreach (var handler in msgHandlers)
        handler(message.RoomId, message.ClientId, message.Event, node);
    }
  }

  public YjsDoc? GetDoc(string roomId)
  {
    lock (gate) return rooms.GetValueOrDefault(roomId)?.Doc;
  }

  public YjsAwareness? GetAwareness(string roomId)
  {
    lock (gate) return rooms.GetValueOrDefault(roomId)?.Awareness;
  }

  public YjsOutboundMessage[] Pending()
  {
    lock (gate)
    {
      var drained = outboundQueue.ToArray();
      outboundQueue.Clear();
      return drained;
    }
  }

  public Task Close()
  {
    string[] remainingClients;
    DisconnectionHandler[] disconnectSnapshot;
    lock (gate)
    {
      rooms.Clear();
      remainingClients = clients.Keys.ToArray();
      clients.Clear();
      messageHandlers.Clear();
      disconnectSnapshot = disconnectionHandlers.ToArray();
      connectionHandlers.Clear();
      disconnectionHandlers.Clear();
      outboundQueue.Clear();
    }

    foreach (var cid in remainingClients)
      foreach (var handler in disconnectSnapshot) handler(cid, "close");

    return Task.CompletedTask;
  }

  public ValueTask DisposeAsync() => new(Close());
}

#endregion
