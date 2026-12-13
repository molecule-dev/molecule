using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed record CommentAuthor(Guid Id, string? Username, string? Name, string? Bio, string? Avatar);

public sealed class CommentNumber
{
  public int Number { get; set; }
  public Guid CommentId { get; set; }
}

public sealed class CommentResourceAccessException(string resourceType, string resourceId)
  : Exception($"Resource not accessible for comments: {resourceType}/{resourceId}")
{
  public int StatusCode => 404;
  public string ErrorKey => "resource.error.notFound";
  public string ResourceType { get; } = resourceType;
  public string ResourceId { get; } = resourceId;
}

public sealed record CommentAccess(string ResourceType, string ResourceId, string Action, Guid? ViewerId);
public sealed class CommentPolicies
{
  private readonly Dictionary<string, Func<CommentAccess, Task<bool>>> rules = [];
  private readonly Lock gate = new();
  public void Register(string resourceType, Func<CommentAccess, Task<bool>> check) { lock (gate) rules[resourceType] = check; }
  public void Unregister(string resourceType) { lock (gate) rules.Remove(resourceType); }
  public void Clear() { lock (gate) rules.Clear(); }
  public bool HasPolicies { get { lock (gate) return rules.Count > 0; } }
  public Task<bool> Allows(CommentAccess access)
  {
    Func<CommentAccess, Task<bool>>? check;
    lock (gate)
    {
      if (rules.Count == 0) return Task.FromResult(access.Action != "moderate");
      check = rules.GetValueOrDefault(access.ResourceType) ?? rules.GetValueOrDefault("*");
    }
    return check?.Invoke(access) ?? Task.FromResult(false);
  }
}

public sealed record PaginatedComments(Comment[] Data, int Total, int Limit, int Offset);

public static partial class Comments
{
  private static IResult Unauthorized(Translation t) => Results.Json(new { error = t.T("resource.error.unauthorized", defaultValue: "Unauthorized."), errorKey = "resource.error.unauthorized" }, statusCode: 401);
  private static IResult Missing(Translation t) => Results.NotFound(new { error = t.T("resource.error.notFound", defaultValue: "Not found."), errorKey = "resource.error.notFound" });

  private static async Task<(JsonElement Payload, bool Malformed)> ReadPayloadAsync(HttpRequest request, CancellationToken cancel)
  {
    try
    {
      using var reader = new StreamReader(request.Body);
      var raw = await reader.ReadToEndAsync(cancel);
      if (string.IsNullOrWhiteSpace(raw)) return (default, true);
      using var doc = JsonDocument.Parse(raw);
      return (doc.RootElement.Clone(), false);
    }
    catch (JsonException)
    {
      return (default, true);
    }
  }

  private static CommentInput? Parse(JsonElement input, bool create, out IResult? failure)
  {
    static string Kind(JsonElement value) => value.ValueKind is JsonValueKind.True or JsonValueKind.False ? "boolean" : value.ValueKind.ToString().ToLowerInvariant();
    List<string> errors = [];
    string? Field(string key, int max, bool required = false)
    {
      if (input.ValueKind != JsonValueKind.Object) return null;
      if (!input.TryGetProperty(key, out var value) && !required) return null;
      if (value.ValueKind != JsonValueKind.String) { errors.Add($"{key}: Invalid input: expected string, received {Kind(value)}"); return null; }
      var text = value.GetString()!;
      if (key == "parentId") return text;
      text = text.Trim().Trim('\ufeff').Trim();
      if (text.Length == 0) errors.Add($"{key}: Too small: expected string to have >=1 characters");
      if (text.Length > max) errors.Add($"{key}: Too big: expected string to have <={max} characters");
      return text;
    }
    if (input.ValueKind != JsonValueKind.Object) errors.Add($": Invalid input: expected object, received {Kind(input)}");
    var body = Field("body", 10000, true);
    Guid? parent = null;
    if (create && Field("parentId", 36) is { } id)
    {
      try { ValidationMiddleware.IdParamSchema(new JsonObject { ["id"] = id }); parent = Guid.Parse(id); }
      catch (SchemaException) { errors.Add("parentId: Invalid UUID"); }
    }
    var author = create ? Field("authorName", 120) : null;
    failure = errors.Count == 0 ? null : Results.BadRequest(new { error = string.Join(", ", errors), errorKey = "comment.error.validationFailed" });
    return failure == null ? new(body, parent, author) : null;
  }
  internal static int QueryInt(HttpRequest request, string key, int fallback)
  {
    var match = Regex.Match(request.Query[key].ToString(), @"^\s*([+-]?[0-9]+)");
    if (!match.Success) return fallback;
    if (!int.TryParse(match.Groups[1].Value, out var n)) return match.Groups[1].Value.StartsWith('-') ? int.MinValue : int.MaxValue;
    return n == 0 ? fallback : n;
  }
  internal static async Task HydrateAuthors(Store store, IReadOnlyList<Comment> comments)
  {
    var userIds = comments.Where(c => c.UserId.HasValue).Select(c => c.UserId!.Value).Distinct().ToArray();
    if (userIds.Length == 0) return;
    var profiles = await Users.GetPublicProfiles(store, userIds);
    foreach (var comment in comments)
    {
      if (comment.UserId is { } uid && profiles.TryGetValue(uid, out var profile))
        comment.Author = new CommentAuthor(profile.Id, profile.Username, profile.Name, profile.Bio, profile.Avatar);
    }
  }
  private static async Task<PaginatedComments> ListPage(Store store, IQueryable<Comment> query, int limit, int offset, string? order, bool replies)
  {
    limit = Math.Clamp(limit, 1, 500);
    offset = Math.Max(0, offset);
    var total = await query.CountAsync();
    var ascending = replies ? order != "desc" : order == "asc";
    var ordered = ascending ? query.OrderBy(c => c.CreatedAt) : query.OrderByDescending(c => c.CreatedAt);
    var rows = await ordered.Skip(offset).Take(limit).ToArrayAsync();
    var numbers = await CommentNumbers(store, rows.Select(c => c.Id));
    foreach (var row in rows) if (numbers.TryGetValue(row.Id, out int number)) row.Number = number;
    await HydrateAuthors(store, rows);
    return new(rows, total, limit, offset);
  }
  private static async Task<IResult> ListComments(Store store, HttpRequest request, IQueryable<Comment> query, bool replies = false)
  {
    var limit = Math.Clamp(QueryInt(request, "limit", 20), 1, 500);
    var offset = Math.Max(0, QueryInt(request, "offset", 0));
    var order = request.Query["order"].FirstOrDefault();
    var page = await ListPage(store, query, limit, offset, order, replies);
    return Results.Ok(new { data = page.Data, total = page.Total, limit = page.Limit, offset = page.Offset });
  }
}
