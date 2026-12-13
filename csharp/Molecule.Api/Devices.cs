using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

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
  public static string Timestamp(DateTime stamp) =>
    (stamp.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(stamp, DateTimeKind.Utc) : stamp.ToUniversalTime())
      .ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
  public JsonObject Props()
  {
    var result = new JsonObject { ["id"] = Id, ["userId"] = UserId, ["name"] = Name, ["createdAt"] = Timestamp(CreatedAt), ["updatedAt"] = Timestamp(UpdatedAt) };
    if (PushPlatform != null) result["pushPlatform"] = PushPlatform;
    if (Subscription != null) result["pushSubscription"] = JsonNode.Parse(Subscription);
    if (HasPushSubscription.HasValue) result["hasPushSubscription"] = HasPushSubscription.Value;
    return result;
  }
}

public sealed record DevicePushTarget(Guid Id, string? PushPlatform, JsonNode? PushSubscription);

public interface IDeviceService
{
  Task<Guid?> CreateOrUpdate(Guid userId, string deviceName);
  Task UpdateLastSeen(Guid deviceId);
  Task<bool> Exists(Guid deviceId);
  Task Delete(Guid deviceId);
  Task DeleteByUserId(Guid userId);
  Task DeleteOthersByUserId(Guid userId, Guid keepDeviceId);
  Action OnRevoked(Action<Guid?> listener);
  Task<DevicePushTarget[]> GetWithPushSubscription(Guid userId);
}

public sealed class DatabaseDeviceService(IServiceScopeFactory factory, Bonds bonds, TimeProvider? clock = null) : IDeviceService
{
  private readonly TimeProvider time = clock ?? TimeProvider.System;
  private readonly ConcurrentDictionary<(Guid, string), SemaphoreSlim> locks = new();
  private readonly Lock listenerGate = new();
  private readonly HashSet<Action<Guid?>> listeners = [];

  internal void NotifyRevoked(Guid? deviceId)
  {
    Action<Guid?>[] snapshot;
    lock (listenerGate) snapshot = [.. listeners];
    foreach (var listener in snapshot) listener(deviceId);
  }

  public Action OnRevoked(Action<Guid?> listener)
  {
    lock (listenerGate) listeners.Add(listener);
    return () => { lock (listenerGate) listeners.Remove(listener); };
  }

  public async Task<Guid?> CreateOrUpdate(Guid userId, string deviceName)
  {
    var name = string.IsNullOrEmpty(deviceName) ? "Unknown" : deviceName;
    var gate = locks.GetOrAdd((userId, name), _ => new SemaphoreSlim(1, 1));
    await gate.WaitAsync();
    try
    {
      for (int attempt = 0; ; attempt++)
      {
        try
        {
          await using var scope = factory.CreateAsyncScope();
          var store = scope.ServiceProvider.GetRequiredService<Store>();
          await using var tx = await store.Database.BeginTransactionAsync();
          if (store.Database.IsNpgsql())
          {
            var lockKey = $"{userId:N}:{name}";
            await store.Database.ExecuteSqlInterpolatedAsync($"SELECT pg_advisory_xact_lock(hashtext({lockKey}))");
          }
          var now = time.GetUtcNow().UtcDateTime;
          var existing = await store.Devices.FirstOrDefaultAsync(d => d.UserId == userId && d.Name == name);
          if (existing != null)
          {
            existing.UpdatedAt = now;
            await store.SaveChangesAsync();
            await tx.CommitAsync();
            return existing.Id;
          }
          var device = new AccountDevice { Id = Guid.NewGuid(), UserId = userId, Name = name, CreatedAt = now, UpdatedAt = now };
          store.Devices.Add(device);
          await store.SaveChangesAsync();
          await tx.CommitAsync();
          try { await bonds.GetAnalytics().Track(new("device.registered", new Dictionary<string, object> { { "deviceId", device.Id.ToString() } }, UserId: userId.ToString())); } catch (Exception) { }
          return device.Id;
        }
        catch (Exception e) when (attempt < 7 && (Store.IsTransientDbError(e) || Store.IsUniqueViolation(e)))
        {
          await Task.Delay(10 * (attempt + 1));
        }
        catch (Exception)
        {
          return null;
        }
      }
    }
    finally
    {
      gate.Release();
    }
  }

  public async Task UpdateLastSeen(Guid deviceId)
  {
    try
    {
      await using var scope = factory.CreateAsyncScope();
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      var now = time.GetUtcNow().UtcDateTime;
      await store.Devices.Where(d => d.Id == deviceId).ExecuteUpdateAsync(s => s.SetProperty(d => d.UpdatedAt, now));
    }
    catch (Exception) { }
  }

  public async Task<bool> Exists(Guid deviceId)
  {
    await using var scope = factory.CreateAsyncScope();
    var store = scope.ServiceProvider.GetRequiredService<Store>();
    return await store.Devices.AsNoTracking().AnyAsync(d => d.Id == deviceId);
  }

  public async Task Delete(Guid deviceId)
  {
    try
    {
      await using var scope = factory.CreateAsyncScope();
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      await store.Devices.Where(d => d.Id == deviceId).ExecuteDeleteAsync();
      await store.Sessions.Where(s => s.Id == deviceId).ExecuteDeleteAsync();
      NotifyRevoked(deviceId);
    }
    catch (Exception) { }
  }

  public async Task DeleteByUserId(Guid userId)
  {
    try
    {
      await using var scope = factory.CreateAsyncScope();
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      await store.Devices.Where(d => d.UserId == userId).ExecuteDeleteAsync();
      await store.Sessions.Where(s => s.User.Id == userId).ExecuteDeleteAsync();
      NotifyRevoked(null);
    }
    catch (Exception) { }
  }

  public async Task DeleteOthersByUserId(Guid userId, Guid keepDeviceId)
  {
    try
    {
      await using var scope = factory.CreateAsyncScope();
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      await store.Devices.Where(d => d.UserId == userId && d.Id != keepDeviceId).ExecuteDeleteAsync();
      await store.Sessions.Where(s => s.User.Id == userId && s.Id != keepDeviceId).ExecuteDeleteAsync();
      NotifyRevoked(null);
    }
    catch (Exception) { }
  }

  public async Task<DevicePushTarget[]> GetWithPushSubscription(Guid userId)
  {
    try
    {
      await using var scope = factory.CreateAsyncScope();
      var store = scope.ServiceProvider.GetRequiredService<Store>();
      var rows = await store.Devices.AsNoTracking().Where(d => d.UserId == userId && d.HasPushSubscription == true).ToListAsync();
      return rows.Select(d => new DevicePushTarget(d.Id, d.PushPlatform, d.Subscription == null ? null : JsonNode.Parse(d.Subscription))).ToArray();
    }
    catch (Exception) { return []; }
  }
}

public sealed partial class Store
{
  public DbSet<AccountDevice> Devices => Set<AccountDevice>();
  async Task EnsureDevices()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Devices" ("Id" TEXT PRIMARY KEY,"UserId" TEXT NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Name" TEXT NOT NULL,"CreatedAt" TEXT NOT NULL,"UpdatedAt" TEXT NOT NULL,"PushPlatform" TEXT,"Subscription" TEXT,"HasPushSubscription" INTEGER);
      """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Devices" ("Id" uuid PRIMARY KEY,"UserId" uuid NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Name" text NOT NULL,"CreatedAt" timestamp with time zone NOT NULL,"UpdatedAt" timestamp with time zone NOT NULL,"PushPlatform" text,"Subscription" text,"HasPushSubscription" boolean);
      """);
  }
}

public delegate Task<string?> PushPublicKey();
public static class Devices
{
  public static void MapDevices(this WebApplication app)
  {
    var bonds = app.Services.GetRequiredService<Bonds>();
    if (!bonds.IsBonded("device"))
      bonds.Bond("device", new DatabaseDeviceService(app.Services.GetRequiredService<IServiceScopeFactory>(), bonds, app.Services.GetService<TimeProvider>()));
    app.MapGet("/api/devices/push/public-key", PublicKey);
    var routes = app.MapGroup("");
    routes.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      http.Response.Headers.CacheControl = "no-store";
      var t = http.RequestServices.GetRequiredService<Translation>();
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session == null) return Unauthorized(t);
      http.Items[typeof(Session)] = session;
      if (http.Request.RouteValues["id"] is string id)
      {
        var db = http.RequestServices.GetRequiredService<Store>();
        if (!Guid.TryParse(id, out var guid) || await db.Devices.SingleOrDefaultAsync(d => d.Id == guid && d.UserId == session.User.Id) is not { } device)
          return Unauthorized(t);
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
  static IResult Unauthorized(Translation t) => Results.Json(new { error = t.T("resource.error.unauthorized", defaultValue: "Unauthorized."), errorKey = "resource.error.unauthorized" }, statusCode: 401);
  static IResult Error(Translation t, string key = "badRequest", int status = 400)
  {
    var errorKey = "device.error." + key;
    var fallback = Locales.Load("@molecule/api-locales-device")["en"].Messages.GetValueOrDefault(errorKey, key == "pushNotConfigured" ? "Push notifications are not configured on this server." : errorKey);
    var error = t.T(errorKey, defaultValue: fallback);
    return Results.Json(new { error, errorKey }, statusCode: status);
  }
  static async Task<IResult> PublicKey(HttpContext http, Bonds bonds, Translation t)
  {
    http.Response.Headers.CacheControl = "no-store";
    var provider = bonds.Get<object>("push-notifications");
    if (provider is not (IWebPush or PushPublicKey)) return Error(t, "pushNotConfigured", 404);
    try
    {
      var publicKey = provider is IWebPush webPush ? await webPush.FetchPublicKey() : await ((PushPublicKey)provider)();
      if (!string.IsNullOrEmpty(publicKey)) return Results.Ok(new { publicKey });
    }
    catch (Exception) { return Error(t, "pushNotConfigured", 503); }
    return Error(t, "pushNotConfigured", 503);
  }
  static async Task<IResult> Query(HttpContext http, Store store, Translation t)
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
        if (!DateTimeOffset.TryParse(raw, out var parsed)) return Error(t);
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
    catch (Exception) { return Error(t); }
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
  static async Task<IResult> Update(HttpContext http, Store store, Bonds bonds, Translation t)
  {
    JsonElement body;
    try
    {
      using var reader = new StreamReader(http.Request.Body);
      var rawBody = await reader.ReadToEndAsync(http.RequestAborted);
      if (string.IsNullOrWhiteSpace(rawBody)) return Error(t);
      using var doc = JsonDocument.Parse(rawBody);
      body = doc.RootElement.Clone();
    }
    catch (JsonException) { return Error(t); }
    if (body.ValueKind != JsonValueKind.Object) return Error(t);
    var device = Current(http);
    var props = new JsonObject();
    if (body.TryGetProperty("name", out _))
    {
      if (!String(body, "name", out var name)) return Error(t);
      props["name"] = device.Name = name;
    }
    if (body.TryGetProperty("pushPlatform", out _))
    {
      if (!String(body, "pushPlatform", out var platform) || platform is not ("web" or "apn" or "fcm")) return Error(t);
      props["pushPlatform"] = device.PushPlatform = platform;
    }
    if (body.TryGetProperty("pushSubscription", out var raw))
    {
      if (!Subscription(raw, out var value)) return Error(t);
      props["pushSubscription"] = value;
      device.Subscription = value?.ToJsonString() ?? "null";
    }
    if (body.TryGetProperty("hasPushSubscription", out var has))
    {
      if (has.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return Error(t);
      props["hasPushSubscription"] = device.HasPushSubscription = has.GetBoolean();
    }
    device.UpdatedAt = DateTime.UtcNow;
    props["updatedAt"] = AccountDevice.Timestamp(device.UpdatedAt);
    try { await store.SaveChangesAsync(); }
    catch (DbUpdateConcurrencyException) { return Error(t, "notFound", 404); }
    catch (DbUpdateException) { return Error(t); }
    if (props.ContainsKey("pushSubscription") || props.ContainsKey("hasPushSubscription"))
    {
      var properties = new Dictionary<string, object> { { "deviceId", device.Id.ToString() } };
      if (props.TryGetPropertyValue("hasPushSubscription", out var flagNode) && flagNode != null)
        properties["hasPushSubscription"] = flagNode.GetValue<bool>();
      try { await bonds.GetAnalytics().Track(new("device.push_subscribed", properties)); } catch (Exception) { }
    }
    return Results.Ok(new { props });
  }
  static async Task<IResult> Delete(HttpContext http, Store store, Bonds bonds, Translation t)
  {
    var device = Current(http);
    try
    {
      var count = await store.Devices.Where(d => d.Id == device.Id && d.UserId == device.UserId).ExecuteDeleteAsync();
      await store.Sessions.Where(s => s.Id == device.Id && s.User.Id == device.UserId).ExecuteDeleteAsync();
      if (count == 0) return Error(t, "notFound", 404);
      if (bonds.Get<IDeviceService>("device") is DatabaseDeviceService dbService) dbService.NotifyRevoked(device.Id);
    }
    catch (Exception) { return Error(t); }
    try { await bonds.GetAnalytics().Track(new("device.deleted", new Dictionary<string, object> { { "deviceId", device.Id.ToString() } })); } catch (Exception) { }
    return Results.Ok(new { props = new { id = device.Id } });
  }
}
