using Microsoft.EntityFrameworkCore;
using System.Text.Json;

namespace Molecule.Api;

public sealed class ResourceLink
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public required string Kind { get; set; }
  public Guid UserId { get; set; }
  public required string TargetType { get; set; }
  public required string TargetId { get; set; }
  public string Subkey { get; set; } = "";
  public string? Folder { get; set; }
  public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
  private string Stamp => CreatedAt.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
  public object ToResponse() => Kind switch
  {
    "bookmark" => new { Id, UserId, resourceType = TargetType, resourceId = TargetId, Folder, createdAt = Stamp, updatedAt = Stamp },
    "follow" => new { Id, followerId = UserId, TargetType, TargetId, createdAt = Stamp, updatedAt = Stamp },
    "reaction" => new { Id, UserId, resourceType = TargetType, resourceId = TargetId, type = Subkey, createdAt = Stamp, updatedAt = Stamp },
    _ => throw new InvalidOperationException()
  };
}
public sealed partial class Store
{
  private async Task EnsureLinks()
  {
    if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "ResourceLinks" (
      "Id" uuid PRIMARY KEY, "Kind" text NOT NULL, "UserId" uuid NOT NULL,
      "TargetType" text NOT NULL, "TargetId" text NOT NULL, "Subkey" text NOT NULL,
      "Folder" text, "CreatedAt" timestamptz NOT NULL,
      UNIQUE ("Kind","UserId","TargetType","TargetId","Subkey"))
      """);
    else await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "ResourceLinks" (
      "Id" TEXT PRIMARY KEY, "Kind" TEXT NOT NULL, "UserId" TEXT NOT NULL,
      "TargetType" TEXT NOT NULL, "TargetId" TEXT NOT NULL, "Subkey" TEXT NOT NULL,
      "Folder" TEXT, "CreatedAt" TEXT NOT NULL,
      UNIQUE ("Kind","UserId","TargetType","TargetId","Subkey"))
      """);
  }
  public IQueryable<ResourceLink> Links(string kind, Guid? user = null, string? type = null, string? id = null)
  {
    var q = ResourceLinks.AsNoTracking().Where(r => r.Kind == kind);
    if (user != null) q = q.Where(r => r.UserId == user);
    if (!string.IsNullOrEmpty(type)) q = q.Where(r => r.TargetType == type);
    if (!string.IsNullOrEmpty(id)) q = q.Where(r => r.TargetId == id);
    return q;
  }
  public async Task<ResourceLink> AddLink(ResourceLink item)
  {
    var q = Links(item.Kind, item.UserId, item.TargetType, item.TargetId).Where(r => r.Subkey == item.Subkey);
    if (await q.SingleOrDefaultAsync() is { } existing) return existing;
    ResourceLinks.Add(item);
    try { await SaveChangesAsync(); return item; }
    catch (DbUpdateException)
    {
      Entry(item).State = EntityState.Detached;
      if (await q.SingleOrDefaultAsync() is { } concurrent) return concurrent;
      throw;
    }
  }
  public Task<ResourceLink> AddBookmark(Guid user, string type, string id, string? folder = null) => AddLink(new() { Kind = "bookmark", UserId = user, TargetType = type, TargetId = id, Folder = folder });
  public Task RemoveBookmark(Guid user, string type, string id) => Links("bookmark", user, type, id).ExecuteDeleteAsync();
  public Task<bool> IsBookmarked(Guid user, string type, string id) => Links("bookmark", user, type, id).AnyAsync();
  public async Task<string[]> GetFolders(Guid user)
  {
    var found = await Links("bookmark", user).Where(r => r.Folder != null && r.Folder != "").Select(r => r.Folder!).Distinct().ToArrayAsync();
    return found.Order(StringComparer.Ordinal).ToArray();
  }
  public Task<ResourceLink> Follow(Guid user, string type, string id) => AddLink(new() { Kind = "follow", UserId = user, TargetType = type, TargetId = id });
  public Task Unfollow(Guid user, string type, string id) => Links("follow", user, type, id).ExecuteDeleteAsync();
  public Task<bool> IsFollowing(Guid? user, string type, string id) => user == null ? Task.FromResult(false) : Links("follow", user, type, id).AnyAsync();
  public Task<int> GetFollowerCount(string type, string id) => Links("follow", null, type, id).CountAsync();
  public Task<int> GetFollowingCount(Guid user) => Links("follow", user).CountAsync();
  public Task<ResourceLink[]> GetUserReactions(string type, string id, Guid user) => Links("reaction", user, type, id).OrderBy(r => r.CreatedAt).ToArrayAsync();
  public Task<Dictionary<string, int>> GetReactionCounts(string type, string id) => Links("reaction", null, type, id).GroupBy(r => r.Subkey).Select(g => new { Type = g.Key, Total = g.Count() }).ToDictionaryAsync(r => r.Type, r => r.Total);
  public async Task<HashSet<string>> GetFollowedIds(Guid? user, string type, string[] ids)
  {
    if (user == null || ids.Length == 0) return [];
    return (await Links("follow", user, type).Where(r => ids.Contains(r.TargetId)).Select(r => r.TargetId).ToArrayAsync()).ToHashSet();
  }
}

public static class ResourceLinks
{
  private static async Task<IResult> List(IQueryable<ResourceLink> rows, HttpRequest request)
  {
    var limit = Math.Clamp(Comments.QueryInt(request, "limit", 20), 1, 500);
    var offset = Comments.QueryInt(request, "offset", 0);
    var total = await rows.CountAsync();
    var items = await rows.OrderByDescending(r => r.CreatedAt).Skip(Math.Max(0, offset)).Take(limit).ToArrayAsync();
    return Results.Json(new { data = items.Select(r => r.ToResponse()), total, limit, offset });
  }
  private static async Task<(Dictionary<string, string> Values, IResult? Error)> Parse(HttpRequest request, string kind)
  {
    List<string> errors = [];
    Dictionary<string, string> values = [];
    using var document = await JsonDocument.ParseAsync(request.Body);
    var input = document.RootElement;
    static string Kind(JsonElement v) => v.ValueKind is JsonValueKind.True or JsonValueKind.False ? "boolean" : v.ValueKind.ToString().ToLowerInvariant();
    void Check(string key, int max)
    {
      if (!input.TryGetProperty(key, out var value) && key == "folder") return;
      if (value.ValueKind != JsonValueKind.String) { errors.Add($"{key}: Invalid input: expected string, received {Kind(value)}"); return; }
      var text = value.GetString()!;
      if (text.Length == 0) errors.Add($"{key}: Too small: expected string to have >=1 characters");
      if (text.Length > max) errors.Add($"{key}: Too big: expected string to have <={max} characters");
      values[key] = text;
    }
    if (input.ValueKind != JsonValueKind.Object) errors.Add($": Invalid input: expected object, received {Kind(input)}");
    else if (kind == "bookmark") { Check("resourceType", 255); Check("resourceId", 255); Check("folder", 255); }
    else Check("type", 50);
    return (values, errors.Count == 0 ? null : Results.BadRequest(new { error = string.Join(", ", errors), errorKey = $"{kind}.error.validationFailed" }));
  }
  public static void MapResourceLinks(this WebApplication app, string[] injected)
  {
    void Map(string kind, string method, string path, string action, string failure, bool isPublic = false)
    {
      if (!injected.Contains("@molecule/api-resource-" + kind)) return;
      app.MapMethods("/api" + path, [method], async Task<IResult> (HttpContext ctx, Sessions sessions, Store store, CommentPolicies policies) =>
      {
        var user = (await sessions.Resolve(ctx))?.User.Id;
        if (!isPublic && user == null) return Results.Json(new { error = "Unauthorized.", errorKey = "resource.error.unauthorized" }, statusCode: 401);
        var req = ctx.Request;
        var type = req.RouteValues["targetType"]?.ToString();
        var id = req.RouteValues["targetId"]?.ToString();
        var subkey = req.Query["type"].ToString();
        string? folder = null;
        if (method == "POST" && kind != "follow")
        {
          try
          {
            var (values, error) = await Parse(req, kind);
            if (error != null) return error;
            if (kind == "bookmark") { type = values["resourceType"]; id = values["resourceId"]; folder = values.GetValueOrDefault("folder"); }
            else subkey = values["type"];
          }
          catch (JsonException) { return Results.BadRequest(); }
        }
        try
        {
          await using var tx = kind == "reaction" && method == "POST" && policies.HasPolicies && store.Database.CurrentTransaction == null ? await store.Database.BeginTransactionAsync() : null;
          if (kind == "reaction" && !await policies.Allows(new(type!, id!, method == "POST" ? "create" : "read", user)))
            return Results.NotFound(new { error = "Not found.", errorKey = "resource.error.notFound" });
          var rows = store.Links(kind, isPublic ? null : user, type, id);
          if (method == "POST")
          {
            var item = kind switch
            {
              "bookmark" => await store.AddBookmark(user!.Value, type!, id!, folder),
              "follow" => await store.Follow(user!.Value, type!, id!),
              _ => await store.AddLink(new() { Kind = kind, UserId = user!.Value, TargetType = type!, TargetId = id!, Subkey = subkey })
            };
            if (tx != null) await tx.CommitAsync();
            return Results.Json(item.ToResponse(), statusCode: 201);
          }
          if (method == "DELETE")
          {
            if (kind == "reaction" && subkey != "") rows = rows.Where(r => r.Subkey == subkey);
            if (kind == "follow") await store.Unfollow(user!.Value, type!, id!);
            else if (kind == "bookmark") await store.RemoveBookmark(user!.Value, type!, id!);
            else await rows.ExecuteDeleteAsync();
            return Results.NoContent();
          }
          if (kind == "reaction")
          {
            var all = await rows.OrderBy(r => r.CreatedAt).ToArrayAsync();
            return Results.Json(new { total = all.Length, counts = all.GroupBy(r => r.Subkey).ToDictionary(g => g.Key, g => g.Count()), userReactions = all.Where(r => r.UserId == user).Select(r => r.Subkey) });
          }
          if (action == "check") return kind == "follow" ? Results.Json(new { following = await store.IsFollowing(user, type!, id!) }) : Results.Json(new { bookmarked = await store.IsBookmarked(user!.Value, type!, id!) });
          if (action == "folders")
          {
            return Results.Json(new { folders = await store.GetFolders(user!.Value) });
          }
          if (kind == "bookmark")
          {
            var filter = req.Query["resourceType"].ToString();
            folder = req.Query["folder"].ToString();
            if (filter != "") rows = rows.Where(r => r.TargetType == filter);
            if (folder != "") rows = rows.Where(r => r.Folder == folder);
          }
          return await List(rows, req);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
          app.Logger.LogError(e, "Failed to handle {Kind} {Action}", kind, action);
          return Results.Json(new { error = failure, errorKey = $"{kind}.error.{action}Failed" }, statusCode: 500);
        }
      });
    }
    Map("bookmark", "POST", "/bookmarks", "create", "Failed to add bookmark");
    Map("bookmark", "GET", "/bookmarks", "list", "Failed to list bookmarks");
    Map("bookmark", "GET", "/bookmarks/folders", "folders", "Failed to list folders");
    Map("bookmark", "GET", "/bookmarks/check/{targetType}/{targetId}", "check", "Failed to check bookmark");
    Map("bookmark", "DELETE", "/bookmarks/{targetType}/{targetId}", "delete", "Failed to remove bookmark");
    Map("follow", "POST", "/follow/{targetType}/{targetId}", "create", "Failed to follow");
    Map("follow", "DELETE", "/follow/{targetType}/{targetId}", "delete", "Failed to unfollow");
    Map("follow", "GET", "/{targetType}/{targetId}/followers", "list", "Failed to list followers", true);
    Map("follow", "GET", "/following", "following", "Failed to list following");
    Map("follow", "GET", "/follow/check/{targetType}/{targetId}", "check", "Failed to check follow status");
    Map("reaction", "POST", "/{targetType}/{targetId}/reactions", "create", "Failed to add reaction");
    Map("reaction", "DELETE", "/{targetType}/{targetId}/reactions", "delete", "Failed to remove reaction");
    Map("reaction", "GET", "/{targetType}/{targetId}/reactions", "list", "Failed to get reactions", true);
  }
}
