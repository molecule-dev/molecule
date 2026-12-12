using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using Molecule.Core.Delegates;
using System.Data.Common;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Api;

public sealed class StoreProbe(IServiceScopeFactory scopes) : IDatabaseProbe
{
  public async Task Query(string sql)
  {
    if (sql != "SELECT 1") throw new ArgumentException("Only a database connectivity check is supported.");
    await using var scope = scopes.CreateAsyncScope();
    var db = scope.ServiceProvider.GetRequiredService<Store>();
    if (await db.Database.SqlQueryRaw<int>("""SELECT 1 AS "Value" """).SingleAsync() != 1) throw new InvalidOperationException("Database probe returned an unexpected value.");
  }
}
public sealed class NotificationDatabase(IServiceScopeFactory scopes, TimeProvider clock, string tableName = "notifications", string preferencesTableName = "notification_preferences") : INotificationCenterProvider
{
  private static string Quote(string value) => "\"" + value.Replace("\"", "\"\"") + "\"";
  private readonly string table = Quote(tableName);
  private readonly string prefs = Quote(preferencesTableName);
  private readonly SemaphoreSlim setup = new(1, 1);
  private volatile bool ready;
  private static DbCommand Command(DbConnection db, DbTransaction? tx, string sql, params object?[] args)
  {
    var cmd = db.CreateCommand();
    cmd.CommandText = sql;
    cmd.Transaction = tx;
    for (int i = 0; i < args.Length; i++)
    {
      var p = cmd.CreateParameter();
      p.ParameterName = "@p" + i;
      p.Value = args[i] ?? DBNull.Value;
      cmd.Parameters.Add(p);
    }
    return cmd;
  }
  private async Task<T> Run<T>(Func<DbConnection, Task<T>> action)
  {
    await using var scope = scopes.CreateAsyncScope();
    var store = scope.ServiceProvider.GetRequiredService<Store>();
    await store.Database.OpenConnectionAsync();
    var db = store.Database.GetDbConnection();
    if (!ready)
    {
      await setup.WaitAsync();
      try
      {
        if (!ready)
        {
          await using var cmd = Command(db, null, $"""
 CREATE TABLE IF NOT EXISTS {table} (id text PRIMARY KEY,user_id text NOT NULL,type text NOT NULL,title text NOT NULL,body text NOT NULL,read boolean NOT NULL,data text,channels text,created_at text NOT NULL);
 CREATE TABLE IF NOT EXISTS {prefs} (id text PRIMARY KEY,user_id text UNIQUE NOT NULL,email boolean NOT NULL,push boolean NOT NULL,sms boolean NOT NULL,channels text NOT NULL);
 """);
          await cmd.ExecuteNonQueryAsync();
          ready = true;
        }
      }
      finally { setup.Release(); }
    }
    return await action(db);
  }
  private static JsonObject? Object(string? raw)
  {
    try { return raw == null ? null : JsonNode.Parse(raw) as JsonObject; } catch (JsonException) { return null; }
  }
  private static JsonElement View(string id, string userId, string type, string title, string body, bool read, string? data, string createdAt)
  {
    var result = new JsonObject { ["id"] = id, ["userId"] = userId, ["type"] = type, ["title"] = title, ["body"] = body, ["read"] = read, ["createdAt"] = createdAt };
    if (Object(data) is { } obj) result["data"] = obj;
    return JsonSerializer.SerializeToElement(result);
  }
  private async Task<JsonElement> Insert(DbConnection db, DbTransaction? tx, string userId, JsonElement note)
  {
    string Required(string key) => note.GetProperty(key).GetString() ?? throw new ArgumentException(key);
    string? Extra(string key) => note.TryGetProperty(key, out var value) && value.ValueKind != JsonValueKind.Null ? value.GetRawText() : null;
    var id = Guid.NewGuid().ToString();
    var now = clock.GetUtcNow().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
    var type = Required("type"); var title = Required("title"); var body = Required("body"); var data = Extra("data");
    await using var cmd = Command(db, tx, $"INSERT INTO {table}(id,user_id,type,title,body,read,data,channels,created_at) VALUES(@p0,@p1,@p2,@p3,@p4,false,@p5,@p6,@p7)", id, userId, type, title, body, data, Extra("channels"), now);
    await cmd.ExecuteNonQueryAsync();
    return View(id, userId, type, title, body, false, data, now);
  }
  public Task<JsonElement> Send(string userId, JsonElement notification) => Run(db => Insert(db, null, userId, notification));
  public Task<JsonElement[]> SendBulk(JsonElement[] notifications) => notifications.Length == 0 ? Task.FromResult(Array.Empty<JsonElement>()) : Run(async db =>
  {
    await using var tx = await db.BeginTransactionAsync();
    List<JsonElement> results = [];
    foreach (var item in notifications) results.Add(await Insert(db, tx, item.GetProperty("userId").GetString()!, item.GetProperty("notification")));
    await tx.CommitAsync();
    return results.ToArray();
  });
  public Task<JsonElement> GetAll(string userId, JsonElement? options = null) => Run(async db =>
  {
    var query = options?.Deserialize<JsonObject>();
    var limit = query?["limit"]?.GetValue<int>() ?? 50;
    var offset = query?["offset"]?.GetValue<int>() ?? 0;
    var where = "user_id=@p0";
    List<object?> args = [userId];
    if (query?["read"] is { } read) { where += " AND read=@p" + args.Count; args.Add(read.GetValue<bool>()); }
    if (query?["type"]?.ToString() is { Length: > 0 } type) { where += " AND type=@p" + args.Count; args.Add(type); }
    await using var count = Command(db, null, $"SELECT count(*) FROM {table} WHERE {where}", args.ToArray());
    var total = Convert.ToInt64(await count.ExecuteScalarAsync());
    await using var cmd = Command(db, null, $"SELECT id,type,title,body,read,data,created_at FROM {table} WHERE {where} ORDER BY created_at DESC,id DESC LIMIT @p{args.Count} OFFSET @p{args.Count + 1}", [.. args, limit, offset]);
    await using var reader = await cmd.ExecuteReaderAsync();
    List<JsonElement> items = [];
    while (await reader.ReadAsync()) items.Add(View(reader.GetString(0), userId, reader.GetString(1), reader.GetString(2), reader.GetString(3), reader.GetBoolean(4), reader.IsDBNull(5) ? null : reader.GetString(5), reader.GetString(6)));
    return JsonSerializer.SerializeToElement(new { items, total, offset, limit });
  });
  public Task<double> GetUnreadCount(string userId) => Run(async db =>
  {
    await using var cmd = Command(db, null, $"SELECT count(*) FROM {table} WHERE user_id=@p0 AND read=false", userId);
    return Convert.ToDouble(await cmd.ExecuteScalarAsync());
  });
  private Task<bool> Modify(string sql, params object[] args) => Run(async db =>
  {
    await using var cmd = Command(db, null, sql, args);
    return await cmd.ExecuteNonQueryAsync() > 0;
  });
  public Task<bool> MarkRead(string userId, string notificationId) => Modify($"UPDATE {table} SET read=true WHERE user_id=@p0 AND id=@p1", userId, notificationId);
  public Task MarkAllRead(string userId) => Modify($"UPDATE {table} SET read=true WHERE user_id=@p0 AND read=false", userId);
  public Task<bool> Delete(string userId, string notificationId) => Modify($"DELETE FROM {table} WHERE user_id=@p0 AND id=@p1", userId, notificationId);
  public Task<JsonElement> GetPreferences(string userId) => Run(async db =>
  {
    await using var cmd = Command(db, null, $"SELECT email,push,sms,channels FROM {prefs} WHERE user_id=@p0", userId);
    await using var reader = await cmd.ExecuteReaderAsync();
    return await reader.ReadAsync() ? JsonSerializer.SerializeToElement(new { email = reader.GetBoolean(0), push = reader.GetBoolean(1), sms = reader.GetBoolean(2), channels = Object(reader.GetString(3)) ?? new JsonObject() }) : JsonSerializer.SerializeToElement(new { email = true, push = true, sms = false, channels = new { } });
  });
  public Task SetPreferences(string userId, JsonElement preferences)
  {
    var patch = preferences.Deserialize<JsonObject>()!;
    string[] fields = ["email", "push", "sms", "channels"];
    var updates = fields.Where(patch.ContainsKey).Select(k => k + "=excluded." + k).ToArray();
    var conflict = updates.Length == 0 ? "NOTHING" : "UPDATE SET " + string.Join(",", updates);
    return Modify($"INSERT INTO {prefs}(id,user_id,email,push,sms,channels) VALUES(@p0,@p1,@p2,@p3,@p4,@p5) ON CONFLICT(user_id) DO {conflict}", Guid.NewGuid().ToString(), userId, patch["email"]?.GetValue<bool>() ?? true, patch["push"]?.GetValue<bool>() ?? true, patch["sms"]?.GetValue<bool>() ?? false, patch["channels"]?.ToJsonString() ?? "{}");
  }
}
