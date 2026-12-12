using Microsoft.EntityFrameworkCore;
using System.ComponentModel.DataAnnotations.Schema;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.RateLimiting;

namespace Molecule.Api;

public sealed class Comment
{
  [NotMapped, JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
  public int? Number { get; set; }
  public Guid Id { get; set; } = Guid.NewGuid();
  public required Guid UserId { get; set; }
  public required string ResourceType { get; set; }
  public required string ResourceId { get; set; }
  public required string Body { get; set; }
  [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
  public string? AuthorName { get; set; }
  public Guid? ParentId { get; set; }
  public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
  public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
  public DateTime? EditedAt { get; set; }
}

public sealed record CommentInput(string? Body, Guid? ParentId, string? AuthorName);
public static partial class Comments
{
  private static IResult Missing() => Results.NotFound(new { errorKey = "resource.error.notFound", error = "Not found." });
  public static void MapComments(this WebApplication app)
  {
    var policies = app.Services.GetRequiredService<CommentPolicies>();
    const string collection = "/api/{resourceType}/{resourceId}/comments";
    const string item = "/api/comments/{commentId:guid}";
    var limiter = PartitionedRateLimiter.Create<Guid, Guid>(user => RateLimitPartition.GetFixedWindowLimiter(user, _ => new FixedWindowRateLimiterOptions
    {
      PermitLimit = 100,
      Window = TimeSpan.FromMinutes(15),
      QueueLimit = 0
    }));
    app.Lifetime.ApplicationStopped.Register(limiter.Dispose);
    app.MapPost(collection, async Task<IResult> (string resourceType, string resourceId, JsonElement payload, Store store, Sessions sessions, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Unauthorized();
      using var lease = limiter.AttemptAcquire(session.User.Id);
      if (!lease.IsAcquired) return Results.StatusCode(429);
      http.Response.Headers["RateLimit-Remaining"] = limiter.GetStatistics(session.User.Id)!.CurrentAvailablePermits.ToString();
      var input = Parse(payload, true, out var invalid);
      if (input == null) return invalid!;
      if (!await policies.Allows(new(resourceType, resourceId, "create", session.User.Id))) return Missing();
      if (input.ParentId != null && !await store.Comments.AnyAsync(c => c.Id == input.ParentId && c.ResourceType == resourceType && c.ResourceId == resourceId)) return Missing();
      var comment = new Comment { UserId = session.User.Id, ResourceId = resourceId, ResourceType = resourceType, Body = input.Body!, ParentId = input.ParentId };
      var number = new CommentNumber { CommentId = comment.Id };
      store.CommentNumbers.Add(number);
      store.Comments.Add(comment);
      await store.SaveChangesAsync();
      comment.Number = number.Number;
      return Results.Json(comment, statusCode: 201);
    });
    app.MapGet(collection, async Task<IResult> (string resourceType, string resourceId, Store store, Sessions sessions, HttpContext http) =>
    {
      if (!await policies.Allows(new(resourceType, resourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing();
      return await ListComments(store, http.Request, store.Comments.Where(c => c.ResourceType == resourceType && c.ResourceId == resourceId && c.ParentId == null));
    });
    app.MapGet(collection + "/count", async Task<IResult> (string resourceType, string resourceId, Store store, Sessions sessions, HttpContext http) =>
    {
      if (!await policies.Allows(new(resourceType, resourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing();
      return Results.Ok(new { count = await store.Comments.CountAsync(c => c.ResourceType == resourceType && c.ResourceId == resourceId) });
    });
    app.MapGet(item, async Task<IResult> (Guid commentId, Store store, Sessions sessions, HttpContext http) =>
    {
      var c = await store.Comments.FindAsync(commentId);
      if (c == null || !await policies.Allows(new(c.ResourceType, c.ResourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing();
      return Results.Ok(c);
    });
    app.MapGet(item + "/replies", async Task<IResult> (Guid commentId, Store store, Sessions sessions, HttpContext http) =>
    {
      if (policies.HasPolicies)
      {
        var c = await store.Comments.FindAsync(commentId);
        if (c == null || !await policies.Allows(new(c.ResourceType, c.ResourceId, "read", (await sessions.Resolve(http))?.User.Id))) return Missing();
      }
      return await ListComments(store, http.Request, store.Comments.Where(c => c.ParentId == commentId), true);
    });
    app.MapPut(item, async Task<IResult> (Guid commentId, JsonElement payload, Store store, Sessions sessions, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Unauthorized();
      var input = Parse(payload, false, out var invalid);
      if (input == null) return invalid!;
      var comment = await store.Comments.FindAsync(commentId);
      if (comment == null || session.User.Id != comment.UserId) return Missing();
      comment.Body = input.Body!;
      var now = DateTime.UtcNow;
      comment.EditedAt = now;
      comment.UpdatedAt = now > comment.UpdatedAt.AddMilliseconds(1) ? now : comment.UpdatedAt.AddMilliseconds(1);
      await store.SaveChangesAsync();
      return Results.Ok(comment);
    });
    app.MapDelete(item, async Task<IResult> (Guid commentId, Store store, Sessions sessions, HttpContext http) =>
    {
      var session = await sessions.Resolve(http);
      if (session == null) return Unauthorized();
      var comment = await store.Comments.FindAsync(commentId);
      if (comment == null) return Missing();
      if (session.User.Id != comment.UserId && !await policies.Allows(new(comment.ResourceType, comment.ResourceId, "moderate", session.User.Id))) return Missing();
      store.Comments.Remove(comment);
      await store.SaveChangesAsync();
      return Results.NoContent();
    });
  }
}
