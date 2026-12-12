using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Molecule.Tests;

public class ResourceTests
{
  [Fact]
  public async Task CommentsAndPresenceUseAuthenticatedSessions()
  {
    var file = Path.Combine(Path.GetTempPath(), $"{Guid.NewGuid()}.db");
    try
    {
      await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder
          .UseSetting("injected:0", "@molecule/api-resource-comment")
          .UseSetting("injected:1", "@molecule/api-realtime-ws")
          .UseSetting("MOLECULE_REALTIME_PUBLIC_ROOMS", "1")
          .UseSetting("DatabaseProvider", "sqlite")
          .UseSetting("ConnectionStrings:Database", $"Data Source={file};Pooling=False"));
      using var client = application.CreateClient();
      const string target = "/api/project/test/comments";
      Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync(target, new { body = "hello" })).StatusCode);
      var signup = await client.PostAsJsonAsync("/api/users", new { email = "user@example.test", password = Guid.NewGuid().ToString() });
      var token = (await signup.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("accessToken").GetString();
      var created = await client.PostAsJsonAsync(target, new { body = "hello" });
      Assert.Equal(HttpStatusCode.Created, created.StatusCode);
      Assert.Equal("99", created.Headers.GetValues("RateLimit-Remaining").Single());
      var path = "/api/comments/" + (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
      Assert.Equal(HttpStatusCode.OK, (await client.PutAsJsonAsync(path, new { body = "changed" })).StatusCode);
      Assert.Equal("changed", (await client.GetFromJsonAsync<JsonElement>(path)).GetProperty("body").GetString());
      Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync(path)).StatusCode);
      Assert.Equal(0, (await client.GetFromJsonAsync<JsonElement>(target + "/count")).GetProperty("count").GetInt32());
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
      var ws = application.Server.CreateWebSocketClient();
      ws.ConfigureRequest = request => request.Headers.Authorization = "Bearer " + token;
      async Task<WebSocket> Join()
      {
        var socket = await ws.ConnectAsync(new Uri("ws://localhost/api/realtime"), timeout.Token);
        await socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(new { @event = "molecule:join", data = new { room = "demo" } }), WebSocketMessageType.Text, true, timeout.Token);
        return socket;
      }
      using var one = await Join();
      using var two = await Join();
      foreach (var socket in new[] { one, two })
      {
        var bytes = new byte[4096];
        var joined = false;
        while (true)
        {
          var frame = await socket.ReceiveAsync(bytes, timeout.Token);
          using var data = JsonDocument.Parse(bytes.AsMemory(0, frame.Count));
          var name = data.RootElement.GetProperty("event").GetString();
          if (name == "molecule:joined") joined = true;
          if (name == "molecule:presence" && data.RootElement.GetProperty("data").GetProperty("presence").GetArrayLength() == 2) break;
        }
        Assert.True(joined);
      }
    }
    finally { File.Delete(file); }
  }
}
