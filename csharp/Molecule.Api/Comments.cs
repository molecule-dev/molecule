using Microsoft.EntityFrameworkCore;
using System.Threading.RateLimiting;

namespace Molecule.Api;

public sealed class Comment
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public required Guid UserId { get; set; }
  public required string ResourceType { get; set; }
  public required string ResourceId { get; set; }
  public required string Body { get; set; }
  public string? AuthorName { get; set; }
  public Guid? ParentId { get; set; }
  public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
  public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
  public DateTime? EditedAt { get; set; }
}

public sealed record CommentInput(string? Body, Guid? ParentId, string? AuthorName);
public static class Comments
{
  private static IResult Invalid() => Results.BadRequest(new { errorKey = "comment.error.validationFailed", error = "Invalid comment." });
  private static IResult Missing() => Results.NotFound(new { errorKey = "resource.error.notFound", error = "Not found." });
  public static void MapComments(this WebApplication app)
  {
    const string collection = "/api/{resourceType}/{resourceId}/comments";
    const string item = "/api/comments/{commentId:guid}";
    var limiter = PartitionedRateLimiter.Create<Guid, Guid>(user => RateLimitPartition.GetFixedWindowLimiter(user, _ => new FixedWindowRateLimiterOptions
    {
      PermitLimit = 100,
      Window = TimeSpan.FromMinutes(15),
      QueueLimit = 0
    }));
    app.Lifetime.ApplicationStopped.Register(limiter.Dispose);
    app.MapPost(collection, async Task<IResult> (string resourceType, string resourceId, CommentInput input, Store store, Sessions sessions, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Results.Unauthorized();
      using var lease = limiter.AttemptAcquire(session.User.Id);
      if (!lease.IsAcquired) return Results.StatusCode(429);
      http.Response.Headers["RateLimit-Remaining"] = limiter.GetStatistics(session.User.Id)!.CurrentAvailablePermits.ToString();
      var body = input.Body?.Trim();
      if (body is not { Length: > 0 and <= 10000 } || input.AuthorName?.Trim().Length is 0 or > 120) return Invalid();
      if (input.ParentId != null && !await store.Comments.AnyAsync(c => c.Id == input.ParentId && c.ResourceType == resourceType && c.ResourceId == resourceId)) return Missing();
      var comment = new Comment { UserId = session.User.Id, ResourceId = resourceId, ResourceType = resourceType, Body = body, ParentId = input.ParentId, AuthorName = input.AuthorName?.Trim() };
      store.Comments.Add(comment);
      await store.SaveChangesAsync();
      return Results.Json(comment, statusCode: 201);
    });
    app.MapGet(collection + "/count", async (string resourceType, string resourceId, Store store) => new { count = await store.Comments.CountAsync(c => c.ResourceType == resourceType && c.ResourceId == resourceId) });
    app.MapGet(item, async Task<IResult> (Guid commentId, Store store) => await store.Comments.FindAsync(commentId) is Comment c ? Results.Ok(c) : Missing());
    app.MapPut(item, async Task<IResult> (Guid commentId, CommentInput input, Store store, Sessions sessions, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Results.Unauthorized();
      var comment = await store.Comments.FindAsync(commentId);
      if (comment == null) return Missing();
      if (session.User.Id != comment.UserId) return Results.StatusCode(403);
      if (input.Body?.Trim() is not { Length: > 0 and <= 10000 } body) return Invalid();
      comment.Body = body;
      comment.EditedAt = comment.UpdatedAt = DateTime.UtcNow;
      await store.SaveChangesAsync();
      return Results.Ok(comment);
    });
    app.MapDelete(item, async Task<IResult> (Guid commentId, Store store, Sessions sessions, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Results.Unauthorized();
      var comment = await store.Comments.FindAsync(commentId);
      if (comment == null) return Missing();
      if (session.User.Id != comment.UserId) return Results.StatusCode(403);
      store.Comments.Remove(comment);
      await store.SaveChangesAsync();
      return Results.NoContent();
    });
  }
}
