using System.ComponentModel.DataAnnotations.Schema;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed class Comment
{
  [NotMapped, JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
  public int? Number { get; set; }
  public Guid Id { get; set; } = Guid.NewGuid();
  public Guid? UserId { get; set; }
  public required string ResourceType { get; set; }
  public required string ResourceId { get; set; }
  public required string Body { get; set; }
  [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
  public string? AuthorName { get; set; }
  [NotMapped, JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
  public CommentAuthor? Author { get; set; }
  public Guid? ParentId { get; set; }
  public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
  public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
  public DateTime? EditedAt { get; set; }
}

public sealed record CommentInput(string? Body, Guid? ParentId = null, string? AuthorName = null);
public static partial class Comments
{
  public static async Task<Comment> CreateComment(Store store, string resourceType, string resourceId, Guid? userId, CommentInput data, CommentPolicies? policies = null)
  {
    var trimmedBody = data.Body?.Trim() ?? "";
    if (trimmedBody.Length == 0) throw new ArgumentException("Comment body is required", nameof(data));
    var guestName = userId.HasValue ? null : data.AuthorName?.Trim() ?? "";
    if (!userId.HasValue && string.IsNullOrEmpty(guestName)) throw new ArgumentException("Author name is required for guest comments", nameof(data));
    var useTx = policies is { HasPolicies: true } && store.Database.CurrentTransaction == null;
    await using var tx = useTx ? await store.Database.BeginTransactionAsync() : null;
    if (policies != null && !await policies.Allows(new(resourceType, resourceId, "create", userId)))
      throw new CommentResourceAccessException(resourceType, resourceId);
    if (data.ParentId != null && !await store.Comments.AnyAsync(c => c.Id == data.ParentId && c.ResourceType == resourceType && c.ResourceId == resourceId))
      throw new CommentResourceAccessException(resourceType, resourceId);
    var comment = new Comment
    {
      UserId = userId,
      AuthorName = string.IsNullOrEmpty(guestName) ? null : guestName,
      ResourceId = resourceId,
      ResourceType = resourceType,
      Body = trimmedBody,
      ParentId = data.ParentId
    };
    var number = new CommentNumber { CommentId = comment.Id };
    store.Comments.Add(comment);
    store.CommentNumbers.Add(number);
    await store.SaveChangesAsync();
    if (tx != null) await tx.CommitAsync();
    comment.Number = number.Number;
    await HydrateAuthors(store, [comment]);
    return comment;
  }

  public static Task<Comment> CreateNumberedComment(Store store, string resourceType, string resourceId, Guid? userId, CommentInput data, CommentPolicies? policies = null) =>
    CreateComment(store, resourceType, resourceId, userId, data, policies);

  public static async Task<int> NumberComment(Store store, Guid commentId)
  {
    if (await store.CommentNumbers.AsNoTracking().SingleOrDefaultAsync(n => n.CommentId == commentId) is { } existing)
      return existing.Number;
    var number = new CommentNumber { CommentId = commentId };
    store.CommentNumbers.Add(number);
    try
    {
      await store.SaveChangesAsync();
      return number.Number;
    }
    catch (DbUpdateException e) when (Store.IsUniqueViolation(e))
    {
      store.Entry(number).State = EntityState.Detached;
      var concurrent = await store.CommentNumbers.AsNoTracking().SingleAsync(n => n.CommentId == commentId);
      return concurrent.Number;
    }
  }

  public static async Task<Comment?> GetCommentByNumber(Store store, int number)
  {
    if (number < 1) return null;
    var row = await store.CommentNumbers.AsNoTracking().SingleOrDefaultAsync(n => n.Number == number);
    if (row == null) return null;
    var comment = await GetCommentById(store, row.CommentId);
    if (comment == null) return null;
    comment.Number = row.Number;
    return comment;
  }

  public static async Task<Dictionary<Guid, int>> CommentNumbers(Store store, IEnumerable<Guid> commentIds)
  {
    var ids = commentIds.Distinct().ToArray();
    if (ids.Length == 0) return [];
    return await store.CommentNumbers.AsNoTracking().Where(n => ids.Contains(n.CommentId)).ToDictionaryAsync(n => n.CommentId, n => n.Number);
  }

  public static async Task<Comment?> GetCommentById(Store store, Guid commentId)
  {
    var comment = await store.Comments.FindAsync(commentId);
    if (comment == null) return null;
    await HydrateAuthors(store, [comment]);
    return comment;
  }

  public static Task<PaginatedComments> GetCommentsByResource(Store store, string resourceType, string resourceId, int limit = 20, int offset = 0, string? order = null) =>
    ListPage(store, store.Comments.AsNoTracking().Where(c => c.ResourceType == resourceType && c.ResourceId == resourceId && c.ParentId == null), limit, offset, order, false);

  public static Task<PaginatedComments> GetReplies(Store store, Guid commentId, int limit = 20, int offset = 0, string? order = null) =>
    ListPage(store, store.Comments.AsNoTracking().Where(c => c.ParentId == commentId), limit, offset, order, true);

  public static Task<int> GetCommentCount(Store store, string resourceType, string resourceId) =>
    store.Comments.CountAsync(c => c.ResourceType == resourceType && c.ResourceId == resourceId);

  public static async Task<Comment?> UpdateComment(Store store, Guid commentId, Guid userId, string body)
  {
    var comment = await store.Comments.FindAsync(commentId);
    if (comment == null || !comment.UserId.HasValue || comment.UserId.Value != userId) return null;
    comment.Body = body.Trim();
    var now = DateTime.UtcNow;
    comment.EditedAt = now;
    comment.UpdatedAt = now > comment.UpdatedAt.AddMilliseconds(1) ? now : comment.UpdatedAt.AddMilliseconds(1);
    await store.SaveChangesAsync();
    await HydrateAuthors(store, [comment]);
    return comment;
  }

  public static async Task<bool> DeleteComment(Store store, Guid commentId, Guid userId, CommentPolicies? policies = null)
  {
    var comment = await store.Comments.FindAsync(commentId);
    if (comment == null) return false;
    var isOwner = comment.UserId.HasValue && comment.UserId.Value == userId;
    if (!isOwner && (policies == null || !await policies.Allows(new(comment.ResourceType, comment.ResourceId, "moderate", userId))))
      return false;
    store.Comments.Remove(comment);
    await store.SaveChangesAsync();
    return true;
  }

  public static void MapComments(this WebApplication app)
  {
    var policies = app.Services.GetRequiredService<CommentPolicies>();
    const string collection = "/api/{resourceType}/{resourceId}/comments";
    const string item = "/api/comments/{commentId}";
    var bonds = app.Services.GetRequiredService<Bonds>();
    var fallback = new MemoryRateLimit();
    app.MapPost(collection, async Task<IResult> (string resourceType, string resourceId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Unauthorized(t);
      var limiter = bonds.Get<IRateLimit>("rate-limit") ?? fallback;
      var limit = await limiter.Consume($"comments:{session.User.Id}", 1, new(900000, 100));
      limit.SetHeaders(http.Response);
      if (!limit.Allowed)
        return Results.Json(new { error = t.T("rateLimit.error.tooManyRequests", defaultValue: "Too many requests. Please try again later."), errorKey = "rateLimit.error.tooManyRequests" }, statusCode: 429);
      var (payload, malformed) = await ReadPayloadAsync(http.Request, http.RequestAborted);
      if (malformed) return Results.BadRequest(new { error = ": Invalid input: expected object, received undefined", errorKey = "comment.error.validationFailed" });
      var input = Parse(payload, true, out var invalid);
      if (input == null) return invalid!;
      try
      {
        var comment = await CreateComment(store, resourceType, resourceId, session.User.Id, input, policies);
        return Results.Json(comment, statusCode: 201);
      }
      catch (CommentResourceAccessException) { return Missing(t); }
    });
    app.MapGet(collection, async Task<IResult> (string resourceType, string resourceId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      if (!await policies.Allows(new(resourceType, resourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing(t);
      return await ListComments(store, http.Request, store.Comments.AsNoTracking().Where(c => c.ResourceType == resourceType && c.ResourceId == resourceId && c.ParentId == null));
    });
    app.MapGet(collection + "/count", async Task<IResult> (string resourceType, string resourceId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      if (!await policies.Allows(new(resourceType, resourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing(t);
      return Results.Ok(new { count = await GetCommentCount(store, resourceType, resourceId) });
    });
    app.MapGet(item, async Task<IResult> (string commentId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      if (!Guid.TryParse(commentId, out var id)) return Missing(t);
      var c = await GetCommentById(store, id);
      if (c == null || !await policies.Allows(new(c.ResourceType, c.ResourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing(t);
      return Results.Ok(c);
    });
    app.MapGet(item + "/replies", async Task<IResult> (string commentId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      if (!Guid.TryParse(commentId, out var id))
      {
        if (policies.HasPolicies) return Missing(t);
        var limit = Math.Clamp(QueryInt(http.Request, "limit", 20), 1, 500);
        var offset = Math.Max(0, QueryInt(http.Request, "offset", 0));
        return Results.Ok(new { data = Array.Empty<Comment>(), total = 0, limit, offset });
      }
      if (policies.HasPolicies)
      {
        var c = await store.Comments.FindAsync(id);
        if (c == null || !await policies.Allows(new(c.ResourceType, c.ResourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing(t);
      }
      return await ListComments(store, http.Request, store.Comments.AsNoTracking().Where(c => c.ParentId == id), true);
    });
    app.MapPut(item, async Task<IResult> (string commentId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Unauthorized(t);
      var (payload, malformed) = await ReadPayloadAsync(http.Request, http.RequestAborted);
      if (malformed) return Results.BadRequest(new { error = ": Invalid input: expected object, received undefined", errorKey = "comment.error.validationFailed" });
      var input = Parse(payload, false, out var invalid);
      if (input == null) return invalid!;
      if (!Guid.TryParse(commentId, out var id)) return Missing(t);
      var comment = await UpdateComment(store, id, session.User.Id, input.Body!);
      return comment == null ? Missing(t) : Results.Ok(comment);
    });
    app.MapDelete(item, async Task<IResult> (string commentId, Store store, Sessions sessions, Translation t, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Unauthorized(t);
      if (!Guid.TryParse(commentId, out var id)) return Missing(t);
      return await DeleteComment(store, id, session.User.Id, policies) ? Results.NoContent() : Missing(t);
    });
  }
}
