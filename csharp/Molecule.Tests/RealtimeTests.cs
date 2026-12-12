using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Molecule.Api;
using Molecule.Core;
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
  public interface IGuardedProvider : IRealtime, IGuardedJoins { }
}
