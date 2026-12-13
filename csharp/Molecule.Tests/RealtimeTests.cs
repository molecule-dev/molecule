using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Molecule.Api;
using Molecule.Core;
using System.Net.WebSockets;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class RealtimeTests
{
  public class Registrations : DispatchProxy
  {
    public readonly JsonArray Trace = [];
    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
      Trace.Add(JsonNamingPolicy.CamelCase.ConvertName(method!.Name));
      return null;
    }
  }
  [Fact]
  public async Task PublishedRoomAndProtocolContracts()
  {
    var api = new Realtime(new Bonds([]));
    var life = new JsonArray(api.HasProvider(), Assert.Throws<InvalidOperationException>(api.GetProvider).Message);
    for (var i = 0; i < 2; i++)
    {
      api.OnMessage((_, _, _, _) => { });
      api.OnJoinRequest(_ => Task.FromResult(true));
      api.OnDisconnection((_, _) => { });
      api.OnConnection((_, _) => { });
    }
    var registrations = DispatchProxy.Create<IGuardedProvider, Registrations>();
    api.SetProvider(registrations);
    api.OnJoinRequest(_ => Task.FromResult(false));
    api.OnMessage((_, _, _, _) => { });
    api.OnConnection((_, _) => { });
    api.OnDisconnection((_, _) => { });
    await using var provider = new WebSocketRealtime();
    api.SetProvider(provider);
    life.Add(api.HasProvider()); life.Add(api.GetProvider() == provider);
    api.OnJoinRequest(req => req.Room == "error" ? throw new InvalidOperationException() : Task.FromResult(req.Room != "private" && req.Auth["ticket"]?.ToString() == "ok" && req.Headers?["x-test"]?.ToString() == "allow"));
    api.OnMessage((room, id, name, data) =>
    {
      var action = name == "direct" ? api.SendTo(id, name, data) : api.Broadcast(room, name, data);
      Assert.True(action.IsCompletedSuccessfully);
    });
    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    await using var app = builder.Build();
    app.UseWebSockets();
    app.MapGet("/socket", async (Microsoft.AspNetCore.Http.HttpContext http) => await provider.Accept(http));
    await app.StartAsync();
    var result = JsonNode.Parse(await Published.Run("realtime.mjs", app.Urls.Single().Replace("http://", "ws://") + "/socket"))!;
    await app.StopAsync();
    Assert.True(JsonNode.DeepEquals(result["life"], life));
    Assert.True(JsonNode.DeepEquals(result["callbacks"], ((Registrations)registrations).Trace));
    var expected = result["expected"]!.AsArray();
    Assert.Equal(19, expected.Count);
    Assert.True(JsonNode.DeepEquals(expected, result["actual"]), $"expected {expected}, got {result["actual"]}");
    var operations = result["operations"]!.AsArray();
    Assert.Equal(35, operations.Count);
    foreach (var entry in operations)
    {
      var args = entry!["args"]!.AsArray();
      string Id() => args[0]!.ToString();
      string Client() => args[1]!.ToString();
      object? value = null;
      try
      {
        switch (entry["op"]!.ToString())
        {
          case "createRoom": value = await api.CreateRoom(Id(), args[1]!.Deserialize<RoomOptions>(JsonSerializerOptions.Web)); break;
          case "joinRoom": await api.JoinRoom(Id(), Client()); break;
          case "leaveRoom": await api.LeaveRoom(Id(), Client()); break;
          case "getRooms": value = await api.GetRooms(); break;
          case "getPresence":
            var members = await api.GetPresence(Id());
            Assert.All(members, m => Assert.NotEqual(default, m.JoinedAt));
            value = members.Select(m => m.ClientId).ToArray(); break;
          case "sendTo": await api.SendTo(Id(), Client(), args[2]); break;
          case "broadcast": await api.Broadcast(Id(), Client(), args[2]); break;
          default: throw new NotSupportedException();
        }
        Assert.Null(entry["error"]);
        var actual = JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);
        Assert.True(JsonNode.DeepEquals(entry["result"], actual), $"expected {entry}, got {actual}");
      }
      catch (InvalidOperationException ex) { Assert.Equal(entry["error"]?.ToString(), ex.Message); }
    }
    await api.Close(); await api.Close();
    Assert.Empty(await api.GetRooms());
  }

  private static async Task SendJsonAsync(ClientWebSocket ws, object payload)
  {
    var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonSerializerOptions.Web);
    await ws.SendAsync(bytes, WebSocketMessageType.Text, true, CancellationToken.None);
  }

  private static async Task<JsonObject> ReceiveJsonAsync(ClientWebSocket ws)
  {
    using var ms = new MemoryStream();
    var buf = new byte[4096];
    while (true)
    {
      var res = await ws.ReceiveAsync(buf, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
      ms.Write(buf, 0, res.Count);
      if (res.EndOfMessage) return JsonNode.Parse(ms.ToArray())!.AsObject();
    }
  }

  [Fact]
  public async Task PublishedLifecycleEdgeCasesAndBursts()
  {
    var expected = JsonNode.Parse(await Published.Run("realtime.mjs", JsonSerializer.Serialize(new { mode = "extended" })))!;

    await using var provider = new WebSocketRealtime(maxFrameBytes: 256);
    Assert.Equal(256, provider.MaxFrameBytes);
    var connections = new JsonArray();
    var receivedMessages = new JsonArray();
    var firstClient = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
    var disconnectChannel = System.Threading.Channels.Channel.CreateUnbounded<string>();

    provider.OnConnection((clientId, meta) =>
    {
      connections.Add(new JsonObject { ["hasRemoteAddress"] = !string.IsNullOrEmpty(meta?["remoteAddress"]?.ToString()) });
      firstClient.TrySetResult(clientId);
    });
    provider.OnDisconnection((_, reason) => disconnectChannel.Writer.TryWrite(reason));
    provider.OnMessage((roomId, senderId, name, data) =>
    {
      receivedMessages.Add(new JsonObject { ["roomId"] = roomId, ["name"] = name, ["data"] = data?.DeepClone() });
      if (name == "chat") _ = provider.Broadcast(roomId, "chat", data);
    });

    var managed = await provider.CreateRoom("managed", new RoomOptions(Persistent: true));

    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    await using var app = builder.Build();
    app.UseWebSockets();
    app.MapGet("/socket", async (Microsoft.AspNetCore.Http.HttpContext http) => await provider.Accept(http));
    await app.StartAsync();
    var uri = new Uri(app.Urls.Single().Replace("http://", "ws://") + "/socket");

    try
    {
      using var c1 = new ClientWebSocket();
      await c1.ConnectAsync(uri, CancellationToken.None);
      var c1Id = await firstClient.Task.WaitAsync(TimeSpan.FromSeconds(5));
      await provider.JoinRoom(managed.Id, c1Id);

      await SendJsonAsync(c1, new { @event = "molecule:join", data = new { room = "proto" } });
      var joinedFrame = await ReceiveJsonAsync(c1);
      var presenceFrame = await ReceiveJsonAsync(c1);
      var protoPresence = (await provider.GetPresence("proto")).Length;
      var combinedRooms = (await provider.GetRooms()).Select(r => new { id = r.Id, name = r.Name, count = r.Clients.Length }).ToArray();

      await SendJsonAsync(c1, new { @event = "molecule:leave", data = new { room = "never-joined" } });
      var idempotentLeft = await ReceiveJsonAsync(c1);

      await SendJsonAsync(c1, new { @event = "molecule:future", data = new { room = "proto" } });
      await SendJsonAsync(c1, new { @event = "chat", room = 123, data = "ignored" });
      await SendJsonAsync(c1, new { data = "omitted-event" });
      await SendJsonAsync(c1, new { @event = "chat", room = managed.Id, data = "managed-only" });
      var chatReply = await ReceiveJsonAsync(c1);

      // Burst >64 frames must never drop the peer!
      for (int i = 0; i < 80; i++) await provider.Broadcast(managed.Id, "burst", JsonValue.Create(i));
      var burstValues = new int[80];
      for (int i = 0; i < 80; i++) burstValues[i] = (await ReceiveJsonAsync(c1))["data"]!.GetValue<int>();

      await c1.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
      var d1 = await disconnectChannel.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));

      // Frame exceeding maxFrameBytes (256) closes with code 1009 (MessageTooBig).
      using var c2 = new ClientWebSocket();
      await c2.ConnectAsync(uri, CancellationToken.None);
      await SendJsonAsync(c2, new { @event = "big", data = new string('x', 400) });
      var buf = new byte[128];
      var closeResult = await c2.ReceiveAsync(buf, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
      var clientCloseCode = (int)(closeResult.CloseStatus ?? 0);
      var d2 = await disconnectChannel.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));

      var actual = JsonSerializer.SerializeToNode(new
      {
        connections,
        joinedEvent = joinedFrame["event"]!.ToString(),
        presenceRoom = presenceFrame["data"]!["room"]!.ToString(),
        protoPresence,
        combinedRooms,
        idempotentLeft,
        receivedMessages,
        chatReply,
        burstCount = burstValues.Length,
        burstOk = burstValues.Select((v, i) => v == i).All(ok => ok),
        d1,
        d2,
        clientCloseCode
      }, JsonSerializerOptions.Web);
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
    finally { await app.StopAsync(); }
  }
  public interface IGuardedProvider : IRealtime, IGuardedJoins { }
}
