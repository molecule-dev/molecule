using Molecule.Core;
namespace Molecule.Api;

public static class Rooms
{
  public static void MapRooms(this WebApplication app)
  {
    var allowPublic = app.Configuration["MOLECULE_REALTIME_PUBLIC_ROOMS"] == "1";
    var api = app.Services.GetRequiredService<Realtime>();
    var provider = api.GetProvider() as IRealtimeTransport ?? throw new InvalidOperationException("The realtime provider must support HTTP upgrades.");
    api.OnJoinRequest(async request => allowPublic && request.Room.Length <= 128 && (await api.GetRooms()).Count(room => room.Clients.Contains(request.ClientId)) < 32);
    app.UseWebSockets();
    app.MapGet("/api/realtime", async (HttpContext http, Sessions sessions) =>
    {
      if (!http.WebSockets.IsWebSocketRequest) { http.Response.StatusCode = 400; return; }
      if (http.Request.Headers.Origin.Count > 0 && http.Request.Headers.Origin != app.Configuration["MOLECULE_REALTIME_ORIGIN"]) { http.Response.StatusCode = 403; return; }
      if (await sessions.Resolve(http) == null) { http.Response.StatusCode = 401; return; }
      await provider.Accept(http);
    });
  }
}
