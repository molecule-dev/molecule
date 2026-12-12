using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public sealed class AccountDevice
{
  public Guid Id { get; set; }
  public Guid UserId { get; set; }
  public string Name { get; set; } = "Unknown";
  public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
  public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
  public string? PushPlatform { get; set; }
  public string? Subscription { get; set; }
  public bool? HasPushSubscription { get; set; }
  public static string Timestamp(DateTime stamp) => stamp.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'");
  public JsonObject Props()
  {
    var result = new JsonObject { ["id"] = Id, ["userId"] = UserId, ["name"] = Name, ["createdAt"] = Timestamp(CreatedAt), ["updatedAt"] = Timestamp(UpdatedAt) };
    if (PushPlatform != null) result["pushPlatform"] = PushPlatform;
    if (Subscription != null) result["pushSubscription"] = JsonNode.Parse(Subscription);
    if (HasPushSubscription.HasValue) result["hasPushSubscription"] = HasPushSubscription.Value;
    return result;
  }
}
public sealed partial class Store
{
  public DbSet<AccountDevice> Devices => Set<AccountDevice>();
  async Task EnsureDevices()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Devices" ("Id" TEXT PRIMARY KEY REFERENCES "Sessions"("Id") ON DELETE CASCADE,"UserId" TEXT NOT NULL,"Name" TEXT NOT NULL,"CreatedAt" TEXT NOT NULL,"UpdatedAt" TEXT NOT NULL,"PushPlatform" TEXT,"Subscription" TEXT,"HasPushSubscription" INTEGER);
      """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Devices" ("Id" uuid PRIMARY KEY REFERENCES "Sessions"("Id") ON DELETE CASCADE,"UserId" uuid NOT NULL,"Name" text NOT NULL,"CreatedAt" timestamp with time zone NOT NULL,"UpdatedAt" timestamp with time zone NOT NULL,"PushPlatform" text,"Subscription" text,"HasPushSubscription" boolean);
      """);
  }
}

public delegate Task<string?> PushPublicKey();
public static class Devices
{
  public static void MapDevices(this WebApplication app)
  {
    app.MapGet("/api/devices/push/public-key", PublicKey);
    var routes = app.MapGroup("");
    routes.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      http.Response.Headers.CacheControl = "no-store";
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session == null) return Results.Unauthorized();
      http.Items[typeof(Session)] = session;
      if (http.Request.RouteValues["id"] is string id)
      {
        var db = http.RequestServices.GetRequiredService<Store>();
        if (!Guid.TryParse(id, out var guid) || await db.Devices.SingleOrDefaultAsync(d => d.Id == guid && d.UserId == session.User.Id) is not { } device) return Results.StatusCode(403);
        http.Items[typeof(AccountDevice)] = device;
      }
      return await next(ctx);
    });
    routes.MapGet("/api/devices", Query);
    routes.MapGet("/api/devices/{id}", (HttpContext http) => Results.Ok(new { props = Current(http).Props() }));
    routes.MapPatch("/api/devices/{id}", Update);
    routes.MapDelete("/api/devices/{id}", Delete);
  }
  static AccountDevice Current(HttpContext http) => (AccountDevice)http.Items[typeof(AccountDevice)]!;
  static IResult Error(string key = "badRequest", int status = 400)
  {
    var errorKey = "device.error." + key;
    var error = Locales.Load("@molecule/api-locales-device")["en"].Messages.GetValueOrDefault(errorKey, key == "pushNotConfigured" ? "Push notifications are not configured on this server." : errorKey);
    return Results.Json(new { error, errorKey }, statusCode: status);
  }
  static async Task<IResult> PublicKey(Bonds bonds)
  {
    if (bonds.Get<PushPublicKey>("push-notifications") is not { } fetch) return Error("pushNotConfigured", 404);
    try { var publicKey = await fetch(); if (!string.IsNullOrEmpty(publicKey)) return Results.Ok(new { publicKey }); }
    catch (Exception) { return Error("pushNotConfigured", 503); }
    return Error("pushNotConfigured", 503);
  }
  static async Task<IResult> Query(HttpContext http, Store store)
  {
    var session = (Session)http.Items[typeof(Session)]!;
    var query = http.Request.Query;
    var n = Config.ParseNumber(query["limit"].FirstOrDefault());
    var limit = n is null or 0 ? 100 : (int)Math.Clamp(n.Value, 1, 500);
    var rows = store.Devices.AsNoTracking().Where(d => d.UserId == session.User.Id);
    foreach (var field in new[] { "createdAt", "updatedAt" })
      foreach (var direction in new[] { "before", "after" })
      {
        var raw = query[$"{direction}[{field}]"].FirstOrDefault();
        if (string.IsNullOrEmpty(raw)) continue;
        if (!DateTimeOffset.TryParse(raw, out var parsed)) return Error();
        var value = parsed.UtcDateTime;
        rows = field == "createdAt" ? (direction == "before" ? rows.Where(d => d.CreatedAt < value) : rows.Where(d => d.CreatedAt > value)) :
          (direction == "before" ? rows.Where(d => d.UpdatedAt < value) : rows.Where(d => d.UpdatedAt > value));
      }
    var asc = query["orderDirection"] == "asc";
    var ordered = query["orderBy"] == "createdAt" ? (asc ? rows.OrderBy(d => d.CreatedAt) : rows.OrderByDescending(d => d.CreatedAt)) :
      (asc ? rows.OrderBy(d => d.UpdatedAt) : rows.OrderByDescending(d => d.UpdatedAt));
    try
    {
      var devices = await ordered.Take(limit).ToListAsync();
      var list = devices.OrderByDescending(d => d.Id == session.Id).Select(d => { var props = d.Props(); if (d.Id == session.Id) props["isCurrent"] = true; return props; });
      return Results.Ok(list);
    }
    catch (Exception) { return Error(); }
  }
  static bool String(JsonElement value, string key, out string text)
  {
    text = "";
    if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty(key, out var v) || v.ValueKind != JsonValueKind.String) return false;
    text = v.GetString()!; return true;
  }
  static bool Subscription(JsonElement value, out JsonObject? output)
  {
    output = null;
    if (value.ValueKind == JsonValueKind.Null) return true;
    if (value.ValueKind != JsonValueKind.Object) return false;
    output = new();
    if (String(value, "registrationId", out var id))
    {
      output["registrationId"] = id;
      if (String(value, "registrationType", out var type) && type == "FCM") output["registrationType"] = type;
      return true;
    }
    if (value.TryGetProperty("endpoint", out _))
    {
      if (!String(value, "endpoint", out var endpoint)) return false;
      output["endpoint"] = endpoint;
    }
    if (value.TryGetProperty("keys", out var keys))
    {
      if (!String(keys, "auth", out var auth) || !String(keys, "p256dh", out var key)) return false;
      output["keys"] = new JsonObject { ["auth"] = auth, ["p256dh"] = key };
    }
    return true;
  }
  static async Task<IResult> Update(HttpContext http, Store store, JsonElement? input, Bonds bonds)
  {
    if (input is not { ValueKind: JsonValueKind.Object } body) return Error();
    var device = Current(http);
    var props = new JsonObject();
    if (body.TryGetProperty("name", out _))
    {
      if (!String(body, "name", out var name)) return Error();
      props["name"] = device.Name = name;
    }
    if (body.TryGetProperty("pushPlatform", out _))
    {
      if (!String(body, "pushPlatform", out var platform) || platform is not ("web" or "apn" or "fcm")) return Error();
      props["pushPlatform"] = device.PushPlatform = platform;
    }
    if (body.TryGetProperty("pushSubscription", out var raw))
    {
      if (!Subscription(raw, out var value)) return Error();
      props["pushSubscription"] = value;
      device.Subscription = value?.ToJsonString() ?? "null";
    }
    if (body.TryGetProperty("hasPushSubscription", out var has))
    {
      if (has.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return Error();
      props["hasPushSubscription"] = device.HasPushSubscription = has.GetBoolean();
    }
    device.UpdatedAt = DateTime.UtcNow;
    props["updatedAt"] = AccountDevice.Timestamp(device.UpdatedAt);
    try { await store.SaveChangesAsync(); }
    catch (DbUpdateConcurrencyException) { return Error("notFound", 404); }
    catch (DbUpdateException) { return Error(); }
    if (props.ContainsKey("pushSubscription") || props.ContainsKey("hasPushSubscription"))
      try { await bonds.GetAnalytics().Track(new("device.push_subscribed", new Dictionary<string, object> { { "deviceId", device.Id.ToString() }, { "hasPushSubscription", device.HasPushSubscription! } })); } catch (Exception) { }
    return Results.Ok(new { props });
  }
  static async Task<IResult> Delete(HttpContext http, Store store, Bonds bonds)
  {
    var device = Current(http);
    try
    {
      var count = await store.Sessions.Where(s => s.Id == device.Id && s.User.Id == device.UserId).ExecuteDeleteAsync();
      if (count == 0) return Error("notFound", 404);
    }
    catch (Exception) { return Error(); }
    try { await bonds.GetAnalytics().Track(new("device.deleted", new Dictionary<string, object> { { "deviceId", device.Id.ToString() } })); } catch (Exception) { }
    return Results.Ok(new { props = new { id = device.Id } });
  }
}
