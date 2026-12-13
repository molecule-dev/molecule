using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Api;

public sealed class ChannelSettings
{
  public Guid Id { get; set; }
  public string Preferences { get; set; } = "{}";
}
public sealed partial class Store
{
  public DbSet<ChannelSettings> ChannelSettings => Set<ChannelSettings>();
  async Task EnsureChannels()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""CREATE TABLE IF NOT EXISTS "ChannelSettings" ("Id" TEXT PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Preferences" TEXT NOT NULL)""");
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""CREATE TABLE IF NOT EXISTS "ChannelSettings" ("Id" uuid PRIMARY KEY REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Preferences" text NOT NULL)""");
  }
}

public sealed class NotificationPreferences(Store database)
{
  private static readonly string[] Channels = ["email", "push", "sms", "inApp"];
  private static readonly ConcurrentDictionary<Guid, SemaphoreSlim> Locks = new();
  public static bool Valid(JsonNode? value) => value is JsonObject input && input.All(item => item.Key != "" && item.Value is JsonObject toggles && toggles.All(t => Channels.Contains(t.Key) && t.Value?.GetValueKind() is JsonValueKind.True or JsonValueKind.False));
  public async Task<JsonObject> GetPreferences(Guid userId)
  {
    var row = await database.ChannelSettings.AsNoTracking().FirstOrDefaultAsync(r => r.Id == userId);
    return row == null ? new() : JsonNode.Parse(row.Preferences)!.AsObject();
  }
  public async Task<bool> IsEnabled(Guid userId, string type, string channel) => (await GetPreferences(userId))[type]?[channel]?.GetValue<bool>() ?? true;
  private static JsonObject Merge(JsonObject existing, JsonObject patch)
  {
    foreach (var (type, value) in patch)
    {
      if (existing[type] is not JsonObject) existing[type] = new JsonObject { ["email"] = true, ["push"] = true, ["sms"] = true, ["inApp"] = true };
      foreach (var (channel, toggle) in value!.AsObject()) existing[type]![channel] = toggle?.DeepClone();
    }
    return existing;
  }
  public async Task<JsonObject> UpdatePreferences(Guid userId, JsonObject patch)
  {
    var gate = Locks.GetOrAdd(userId, _ => new SemaphoreSlim(1, 1));
    await gate.WaitAsync();
    try
    {
      for (int attempt = 0; ; attempt++)
      {
        try
        {
          await using var tx = await database.Database.BeginTransactionAsync();
          JsonObject merged;
          if (database.Database.IsNpgsql())
          {
            await database.Database.ExecuteSqlInterpolatedAsync($"""INSERT INTO "ChannelSettings" ("Id","Preferences") VALUES ({userId},{"{}"}) ON CONFLICT ("Id") DO NOTHING""");
            var raw = await database.Database.SqlQuery<string>($"""SELECT "Preferences" AS "Value" FROM "ChannelSettings" WHERE "Id" = {userId} FOR UPDATE""").SingleAsync();
            merged = Merge(JsonNode.Parse(raw)!.AsObject(), patch);
            var serialized = merged.ToJsonString();
            await database.Database.ExecuteSqlInterpolatedAsync($"""UPDATE "ChannelSettings" SET "Preferences" = {serialized} WHERE "Id" = {userId}""");
          }
          else
          {
            var existing = await database.ChannelSettings.AsNoTracking().FirstOrDefaultAsync(r => r.Id == userId);
            merged = Merge(existing == null ? new JsonObject() : JsonNode.Parse(existing.Preferences)!.AsObject(), patch);
            var serialized = merged.ToJsonString();
            if (existing == null)
            {
              database.ChannelSettings.Add(new ChannelSettings { Id = userId, Preferences = serialized });
              await database.SaveChangesAsync();
            }
            else
            {
              await database.ChannelSettings.Where(r => r.Id == userId).ExecuteUpdateAsync(s => s.SetProperty(r => r.Preferences, serialized));
            }
          }
          await tx.CommitAsync();
          return merged;
        }
        catch (Exception e) when (attempt < 7 && (Store.IsUniqueViolation(e) || Store.IsTransientDbError(e)))
        {
          database.ChangeTracker.Clear();
          await Task.Delay(10 * (attempt + 1));
        }
      }
    }
    finally
    {
      gate.Release();
    }
  }
}
public static class NotificationRoutes
{
  static Guid User(HttpContext http) => (Guid)http.Items[typeof(NotificationRoutes)]!;
  static IResult Changed(bool ok) => ok ? Results.NoContent() : Results.NotFound(new { error = "Not Found" });
  public static void MapNotifications(this WebApplication app, string[] injected)
  {
    var routes = app.MapGroup("");
    routes.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      var isPrefs = http.Request.Path.StartsWithSegments("/api/me");
      if (isPrefs) http.Response.Headers.CacheControl = "no-store";
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session == null)
      {
        if (!isPrefs) return Results.Json(new { error = "Unauthorized" }, statusCode: 401);
        var t = http.RequestServices.GetRequiredService<Translation>();
        return Results.Json(new { error = t.T("resource.error.unauthorized", defaultValue: "Unauthorized."), errorKey = "resource.error.unauthorized" }, statusCode: 401);
      }
      http.Items[typeof(NotificationRoutes)] = session.User.Id;
      return await next(ctx);
    });
    if (injected.Contains("@molecule/api-resource-notification"))
    {
      const string prefix = "/api/notifications";
      routes.MapGet(prefix, List);
      routes.MapGet(prefix + "/unread-count", async (HttpContext http, NotificationCenterApi api) => Results.Ok(new { count = await api.GetUnreadCount(User(http).ToString()) }));
      routes.MapGet(prefix + "/preferences", async (HttpContext http, NotificationCenterApi api) => Results.Ok(await api.GetPreferences(User(http).ToString())));
      routes.MapPut(prefix + "/preferences", async (HttpContext http, NotificationCenterApi api, JsonElement input) => { await api.SetPreferences(User(http).ToString(), input); return Results.NoContent(); });
      routes.MapPost(prefix + "/{id}/read", async (HttpContext http, NotificationCenterApi api, string id) => Changed(await api.MarkRead(User(http).ToString(), id)));
      routes.MapPost(prefix + "/read-all", async (HttpContext http, NotificationCenterApi api) => { await api.MarkAllRead(User(http).ToString()); return Results.NoContent(); });
      routes.MapDelete(prefix + "/{id}", async (HttpContext http, NotificationCenterApi api, string id) => Changed(await api.DeleteNotification(User(http).ToString(), id)));
    }
    if (injected.Contains("@molecule/api-notifications-preferences"))
    {
      const string path = "/api/me/notification-preferences";
      routes.MapGet(path, async (HttpContext http, NotificationPreferences service, Translation t) =>
      {
        try { return Results.Ok(new { preferences = await service.GetPreferences(User(http)) }); }
        catch (Exception) { return Results.Json(new { error = t.T("notificationsPreferences.error.loadFailed", defaultValue: "Failed to load notification preferences"), errorKey = "notificationsPreferences.error.loadFailed" }, statusCode: 500); }
      });
      routes.MapPut(path, async (HttpContext http, NotificationPreferences service, Translation t) =>
      {
        JsonNode? input = null;
        try
        {
          using var reader = new StreamReader(http.Request.Body);
          var raw = await reader.ReadToEndAsync(http.RequestAborted);
          if (!string.IsNullOrWhiteSpace(raw)) input = JsonNode.Parse(raw);
        }
        catch (JsonException) { input = null; }
        if (!NotificationPreferences.Valid(input))
          return Results.BadRequest(new { error = t.T("notificationsPreferences.error.validationFailed", defaultValue: "Invalid notification preferences payload"), errorKey = "notificationsPreferences.error.validationFailed" });
        try { return Results.Ok(new { preferences = await service.UpdatePreferences(User(http), input!.AsObject()) }); }
        catch (Exception) { return Results.Json(new { error = t.T("notificationsPreferences.error.updateFailed", defaultValue: "Failed to update notification preferences"), errorKey = "notificationsPreferences.error.updateFailed" }, statusCode: 500); }
      });
    }
  }
  static async Task<IResult> List(HttpContext http, NotificationCenterApi api)
  {
    var query = http.Request.Query;
    var options = new JsonObject();
    foreach (var key in new[] { "limit", "offset" })
    {
      var raw = query[key].FirstOrDefault();
      if (!string.IsNullOrEmpty(raw) && Config.ParseNumber(raw) is { } n && double.IsFinite(n))
        options[key] = (int)Math.Clamp(Math.Truncate(n), key == "limit" ? 1 : 0, key == "limit" ? 500 : int.MaxValue);
    }
    if (query.ContainsKey("read")) options["read"] = query["read"] == "true";
    if (query["type"].FirstOrDefault() is { Length: > 0 } type) options["type"] = type;
    return Results.Ok(await api.GetAll(User(http).ToString(), JsonSerializer.SerializeToElement(options)));
  }
}
