using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Api;

public sealed class TaskRecord
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public Guid UserId { get; set; }
  public string Title { get; set; } = "";
  public string? Description { get; set; }
  public int Priority { get; set; } = 4;
  public string? DueDate { get; set; }
  public string? DueTime { get; set; }
  public string? ParentId { get; set; }
  public string? RecurrenceRule { get; set; }
  public bool Completed { get; set; }
  public string? CompletedAt { get; set; }
  public double Position { get; set; }
  public string CreatedAt { get; set; } = Now();
  public string UpdatedAt { get; set; } = Now();
  public static string Now() => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture);
  public void Apply(JsonObject data)
  {
    Title = data["title"]?.ToString() ?? Title;
    Description = data["description"]?.ToString() ?? Description;
    Priority = data["priority"]?.GetValue<int>() ?? Priority;
    if (data.ContainsKey("due_date")) DueDate = data["due_date"]?.ToString();
    if (data.ContainsKey("due_time")) DueTime = data["due_time"]?.ToString();
    if (data.ContainsKey("parent_id")) ParentId = data["parent_id"]?.ToString();
    if (data.ContainsKey("recurrence_rule")) RecurrenceRule = data["recurrence_rule"]?.ToString();
    if (data["is_completed"]?.GetValue<bool>() is bool completed && completed != Completed)
    {
      Completed = completed;
      CompletedAt = completed ? Now() : null;
    }
    Position = data["position"]?.GetValue<double>() ?? Position;
    UpdatedAt = Now();
  }
  string? Recurring() => Regex.Match(RecurrenceRule ?? "", @"^every\s+[0-9]+\s+(day|week|month|year)s?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant).Groups[1].Value.ToLowerInvariant() switch
  {
    "day" => "daily",
    "week" => "weekly",
    "month" => "monthly",
    "year" => "yearly",
    _ => null
  };
  public object Response() => new { id = Id, title = Title, description = Description, priority = Priority, due_date = DueDate?.Length >= 10 ? DueDate[..10] : DueDate, due_time = DueTime, parent_id = ParentId, recurrence_rule = RecurrenceRule, recurring = Recurring(), completed = Completed, completed_at = CompletedAt, position = Position, created_at = CreatedAt, updated_at = UpdatedAt };
}
public sealed partial class Store
{
  public DbSet<TaskRecord> Tasks => Set<TaskRecord>();
  async Task EnsureTasks()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Tasks" ("Id" TEXT PRIMARY KEY, "UserId" TEXT NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,
      "Title" TEXT NOT NULL, "Description" TEXT, "Priority" INTEGER NOT NULL, "DueDate" TEXT, "DueTime" TEXT, "ParentId" TEXT, "RecurrenceRule" TEXT, "Completed" INTEGER NOT NULL,"CompletedAt" TEXT, "Position" REAL NOT NULL, "CreatedAt" TEXT NOT NULL,"UpdatedAt" TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS "IX_Tasks_UserId" ON "Tasks" ("UserId");
      """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Tasks" ("Id" uuid PRIMARY KEY, "UserId" uuid NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,
      "Title" text NOT NULL, "Description" text, "Priority" integer NOT NULL, "DueDate" text, "DueTime" text, "ParentId" text, "RecurrenceRule" text, "Completed" boolean NOT NULL,"CompletedAt" text, "Position" double precision NOT NULL, "CreatedAt" text NOT NULL,"UpdatedAt" text NOT NULL);
      CREATE INDEX IF NOT EXISTS "IX_Tasks_UserId" ON "Tasks" ("UserId");
      """);
  }
}

public static class TaskRoutes
{
  public static void MapTasks(this WebApplication app)
  {
    var routes = app.MapGroup("/api/tasks");
    routes.MapGet("", Handle);
    routes.MapPost("", Handle);
    routes.MapPost("/reorder", Handle);
    routes.MapGet("/{id}", Handle);
    routes.MapPut("/{id}", Handle);
    routes.MapDelete("/{id}", Handle);
  }
  static async Task<IResult> Handle(HttpContext http, Store store, Sessions sessions)
  {
    var request = http.Request;
    http.Response.Headers.CacheControl = "no-store";
    string? id = request.RouteValues["id"]?.ToString();
    var reorder = request.Method == "POST" && request.Path.Value!.TrimEnd('/').EndsWith("/reorder", StringComparison.OrdinalIgnoreCase);
    var validation = new TaskValidation();
    JsonObject data = new();
    try
    {
      if (request.Method is "POST" or "PUT") data = validation.Body(request.HasJsonContentType() ? await request.ReadFromJsonAsync<JsonNode>() : null, request.Method == "PUT", reorder);
      else if (id == null) data = validation.Query(new JsonObject(request.Query.Select(x => KeyValuePair.Create<string, JsonNode?>(x.Key, x.Value.ToString()))));
    }
    catch (SchemaException error) { return Results.BadRequest(new { error = "Validation failed", errors = error.Issues }); }
    catch (System.Text.Json.JsonException) { return Results.BadRequest(); }
    var session = await sessions.Resolve(http);
    if (session == null) return Results.Json(new { error = "Unauthorized." }, statusCode: 401);
    var owner = session.User.Id;
    var tasks = store.Tasks.Where(t => t.UserId == owner);
    if (id != null)
    {
      if (!Guid.TryParse(id, out var guid) || await tasks.FirstOrDefaultAsync(t => t.Id == guid) is not { } task) return Results.NotFound(new { error = "Task not found" });
      if (request.Method == "GET") return Results.Ok(task.Response());
      if (request.Method == "DELETE")
      {
        store.Tasks.Remove(task); await store.SaveChangesAsync(); return Results.NoContent();
      }
      task.Apply(data); await store.SaveChangesAsync(); return Results.Ok(task.Response());
    }
    if (reorder)
    {
      int updated = 0;
      foreach (var item in data["tasks"]!.AsArray())
      {
        var key = Guid.Parse(item!["id"]!.ToString());
        if (await tasks.FirstOrDefaultAsync(t => t.Id == key) is not { } task) continue;
        task.Position = item["position"]!.GetValue<double>();
        task.UpdatedAt = TaskRecord.Now();
        updated++;
      }
      await store.SaveChangesAsync();
      return Results.Ok(new { updated });
    }
    if (request.Method == "POST")
    {
      var task = new TaskRecord { UserId = owner };
      task.Apply(data); store.Tasks.Add(task); await store.SaveChangesAsync();
      return Results.Json(task.Response(), statusCode: 201);
    }
    if (data["parent_id"]?.ToString() is string parent) tasks = tasks.Where(t => t.ParentId == parent);
    if (data["completed"]?.GetValue<bool>() is bool completed) tasks = tasks.Where(t => t.Completed == completed);
    if (data["due_date"]?.ToString() is string date) tasks = tasks.Where(t => t.DueDate == date);
    if (data["filter"]?.ToString() == "today")
    {
      var today = TaskRecord.Now()[..10];
      tasks = tasks.Where(t => t.DueDate == today && !t.Completed);
    }
    else if (data["filter"]?.ToString() == "upcoming") tasks = tasks.Where(t => t.DueDate != null && !t.Completed);
    tasks = tasks.OrderByDescending(t => t.Priority).ThenBy(t => t.Position);
    if (data["offset"]?.GetValue<int>() is int offset) tasks = tasks.Skip(offset);
    if (data["limit"]?.GetValue<int>() is int limit) tasks = tasks.Take(limit);
    return Results.Ok((await tasks.ToListAsync()).Select(t => t.Response()));
  }
}
