using System.Net.WebSockets;
using System.Text.Json;
using System.Threading.Channels;

namespace Molecule.Api;

public static class Rooms
{
  private sealed class Peer(Guid userId)
  {
    public Guid Id { get; } = Guid.NewGuid();
    public Guid UserId { get; } = userId;
    public Channel<byte[]> Frames { get; } = Channel.CreateBounded<byte[]>(64);
    public void Send(string name, object data)
    {
      if (!Frames.Writer.TryWrite(JsonSerializer.SerializeToUtf8Bytes(new { @event = name, data })))
        Frames.Writer.TryComplete();
    }
  }

  public static void MapRooms(this WebApplication app)
  {
    var rooms = new Dictionary<string, HashSet<Peer>>();
    var gate = new Lock();
    var allowPublic = app.Configuration["MOLECULE_REALTIME_PUBLIC_ROOMS"] == "1";
    app.UseWebSockets();
    app.MapGet("/api/realtime", async (HttpContext http, Sessions sessions) =>
    {
      if (!http.WebSockets.IsWebSocketRequest) { http.Response.StatusCode = 400; return; }
      if (http.Request.Headers.Origin.Count > 0 && http.Request.Headers.Origin != app.Configuration["MOLECULE_REALTIME_ORIGIN"])
      {
        http.Response.StatusCode = 403;
        return;
      }
      var session = await sessions.Resolve(http);
      if (session == null) { http.Response.StatusCode = 401; return; }
      var peer = new Peer(session.User.Id);
      using var socket = await http.WebSockets.AcceptWebSocketAsync();
      using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(http.RequestAborted);
      var token = lifetime.Token;
      var joined = new HashSet<string>();
      void Notify(string room, HashSet<Peer> members)
      {
        var presence = members.Select(p => new { id = p.Id, userId = p.UserId }).ToArray();
        foreach (var member in members) member.Send("molecule:presence", new { room, presence });
      }
      async Task SendFrames()
      {
        try
        {
          await foreach (var frame in peer.Frames.Reader.ReadAllAsync(token))
            await socket.SendAsync(frame, WebSocketMessageType.Text, true, token);
        }
        finally { await lifetime.CancelAsync(); }
      }
      var sender = SendFrames();
      try
      {
        var buffer = new byte[4096];
        while (!token.IsCancellationRequested)
        {
          var message = await socket.ReceiveAsync(buffer, token);
          if (message.MessageType != WebSocketMessageType.Text || !message.EndOfMessage) break;
          using var json = JsonDocument.Parse(buffer.AsMemory(0, message.Count));
          var root = json.RootElement;
          if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("event", out var action) || action.ValueKind != JsonValueKind.String || !action.ValueEquals("molecule:join") ||
              !root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object ||
              !data.TryGetProperty("room", out var name) || name.ValueKind != JsonValueKind.String || name.GetString() is not { Length: > 0 and <= 128 } room) break;
          if (!allowPublic || joined.Count >= 32) { peer.Send("molecule:join-denied", new { room }); continue; }
          lock (gate)
          {
            if (!rooms.TryGetValue(room, out var members)) rooms[room] = members = [];
            members.Add(peer);
            joined.Add(room);
            peer.Send("molecule:joined", new { room });
            Notify(room, members);
          }
        }
      }
      catch (Exception e) when (e is WebSocketException or JsonException or OperationCanceledException) { }
      finally
      {
        lock (gate)
        {
          foreach (var room in joined)
          {
            var members = rooms[room];
            members.Remove(peer);
            if (members.Count == 0) rooms.Remove(room);
            else Notify(room, members);
          }
        }
        peer.Frames.Writer.TryComplete();
        try { await sender; } catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
        if (socket.State == WebSocketState.CloseReceived)
          await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
      }
    });
  }
}
