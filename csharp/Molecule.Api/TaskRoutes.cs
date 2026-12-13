using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;

namespace Molecule.Api;

public sealed record TaskItem(
  [property: JsonPropertyName("id")] Guid Id,
  [property: JsonPropertyName("title")] string Title,
  [property: JsonPropertyName("description")] string? Description,
  [property: JsonPropertyName("priority")] int Priority,
  [property: JsonPropertyName("due_date")] string? DueDate,
  [property: JsonPropertyName("due_time")] string? DueTime,
  [property: JsonPropertyName("parent_id")] string? ParentId,
  [property: JsonPropertyName("recurrence_rule")] string? RecurrenceRule,
  [property: JsonPropertyName("recurring")] string? Recurring,
  [property: JsonPropertyName("completed")] bool Completed,
  [property: JsonPropertyName("completed_at")] string? CompletedAt,
  [property: JsonPropertyName("position")] double Position,
  [property: JsonPropertyName("created_at")] string CreatedAt,
  [property: JsonPropertyName("updated_at")] string UpdatedAt);

public sealed record TaskListOptions(
  string? ParentId = null,
  bool FilterNullParent = false,
  bool? Completed = null,
  string? DueDate = null,
  string? Filter = null,
  int? Limit = null,
  int? Offset = null);

public sealed record TaskCreateInput(
  string Title,
  string? Description = null,
  string? ParentId = null,
  int? Priority = null,
  string? DueDate = null,
  string? DueTime = null,
  string? RecurrenceRule = null,
  double? Position = null);

public sealed class TaskUpdatePatch
{
  public string? Title { get; init; }
  public bool HasDescription { get; init; }
  public string? Description { get; init; }
  public bool HasParentId { get; init; }
  public string? ParentId { get; init; }
  public int? Priority { get; init; }
  public bool HasDueDate { get; init; }
  public string? DueDate { get; init; }
  public bool HasDueTime { get; init; }
  public string? DueTime { get; init; }
  public bool HasRecurrenceRule { get; init; }
  public string? RecurrenceRule { get; init; }
  public double? Position { get; init; }
  public bool? IsCompleted { get; init; }
}

public sealed record TaskReorderItem(Guid Id, double Position);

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

  public static string Now() => DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  public static int PriorityFromDb(int? raw) => raw is >= 1 and <= 4 ? raw.Value : 4;

  public static string? NormalizeDueDate(string? value)
  {
    if (string.IsNullOrEmpty(value)) return null;
    if (Regex.IsMatch(value, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}")) return value[..10];
    if (DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed))
      return parsed.UtcDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    return value.Length >= 10 ? value[..10] : value;
  }

  public void Apply(JsonObject data)
  {
    if (data["title"]?.ToString() is string title) Title = title;
    if (data.ContainsKey("description")) Description = data["description"]?.ToString();
    if (data["priority"]?.GetValue<int>() is int priority) Priority = PriorityFromDb(priority);
    if (data.ContainsKey("due_date")) DueDate = NormalizeDueDate(data["due_date"]?.ToString());
    if (data.ContainsKey("due_time")) DueTime = data["due_time"]?.ToString();
    if (data.ContainsKey("parent_id")) ParentId = data["parent_id"]?.ToString();
    if (data.ContainsKey("recurrence_rule")) RecurrenceRule = data["recurrence_rule"]?.ToString();
    if (data["is_completed"]?.GetValue<bool>() is bool completed && completed != Completed)
    {
      Completed = completed;
      CompletedAt = completed ? Now() : null;
    }
    if (data["position"]?.GetValue<double>() is double position) Position = position;
    UpdatedAt = Now();
  }

  public void Apply(TaskUpdatePatch patch)
  {
    if (patch.Title != null) Title = patch.Title;
    if (patch.HasDescription) Description = patch.Description;
    if (patch.Priority.HasValue) Priority = PriorityFromDb(patch.Priority);
    if (patch.HasDueDate) DueDate = NormalizeDueDate(patch.DueDate);
    if (patch.HasDueTime) DueTime = patch.DueTime;
    if (patch.HasParentId) ParentId = patch.ParentId;
    if (patch.HasRecurrenceRule) RecurrenceRule = patch.RecurrenceRule;
    if (patch.IsCompleted is bool completed && completed != Completed)
    {
      Completed = completed;
      CompletedAt = completed ? Now() : null;
    }
    if (patch.Position.HasValue) Position = patch.Position.Value;
    UpdatedAt = Now();
  }

  internal string? Recurring() => Regex.Match(RecurrenceRule ?? "", @"^every\s+[0-9]+\s+(day|week|month|year)s?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant).Groups[1].Value.ToLowerInvariant() switch
  {
    "day" => "daily",
    "week" => "weekly",
    "month" => "monthly",
    "year" => "yearly",
    _ => null
  };

  public TaskItem ToTask() => new(
    Id,
    Title,
    Description,
    PriorityFromDb(Priority),
    NormalizeDueDate(DueDate),
    DueTime,
    ParentId,
    RecurrenceRule,
    Recurring(),
    Completed,
    CompletedAt,
    Position,
    CreatedAt,
    UpdatedAt);

  public object Response() => ToTask();
}

public static class TaskService
{
  public static TaskItem ToTask(TaskRecord row) => row.ToTask();

  public static async Task<TaskItem[]> ListTasksForOwner(Store store, Guid ownerId, TaskListOptions? options = null, CancellationToken cancel = default)
  {
    options ??= new();
    IQueryable<TaskRecord> tasks = store.Tasks.Where(t => t.UserId == ownerId);
    if (options.FilterNullParent) tasks = tasks.Where(t => t.ParentId == null);
    else if (options.ParentId is string parent) tasks = tasks.Where(t => t.ParentId == parent);
    if (options.Completed is bool completed) tasks = tasks.Where(t => t.Completed == completed);
    if (TaskRecord.NormalizeDueDate(options.DueDate) is string dueDate) tasks = tasks.Where(t => t.DueDate == dueDate);
    if (options.Filter == "today")
    {
      var today = TaskRecord.Now()[..10];
      tasks = tasks.Where(t => t.DueDate == today && !t.Completed);
    }
    else if (options.Filter == "upcoming")
    {
      tasks = tasks.Where(t => t.DueDate != null && !t.Completed);
    }
    tasks = tasks.OrderByDescending(t => t.Priority).ThenBy(t => t.Position);
    if (options.Offset is int offset) tasks = tasks.Skip(offset);
    if (options.Limit is int limit) tasks = tasks.Take(limit);
    var rows = await tasks.ToListAsync(cancel);
    return rows.Select(ToTask).ToArray();
  }

  public static async Task<TaskItem?> GetTaskForOwner(Store store, Guid taskId, Guid ownerId, CancellationToken cancel = default)
  {
    var row = await store.Tasks.FirstOrDefaultAsync(t => t.Id == taskId && t.UserId == ownerId, cancel);
    return row == null ? null : ToTask(row);
  }

  public static async Task<TaskItem> CreateTaskForOwner(Store store, Guid ownerId, TaskCreateInput data, CancellationToken cancel = default)
  {
    var now = TaskRecord.Now();
    var task = new TaskRecord
    {
      UserId = ownerId,
      Title = data.Title,
      Description = data.Description,
      ParentId = data.ParentId,
      Priority = TaskRecord.PriorityFromDb(data.Priority),
      DueDate = TaskRecord.NormalizeDueDate(data.DueDate),
      DueTime = data.DueTime,
      RecurrenceRule = data.RecurrenceRule,
      Position = data.Position ?? 0,
      Completed = false,
      CompletedAt = null,
      CreatedAt = now,
      UpdatedAt = now,
    };
    store.Tasks.Add(task);
    await store.SaveChangesAsync(cancel);
    return ToTask(task);
  }

  public static async Task<TaskItem> CreateTaskForOwner(Store store, Guid ownerId, JsonObject data, CancellationToken cancel = default)
  {
    var task = new TaskRecord { UserId = ownerId };
    task.Apply(data);
    store.Tasks.Add(task);
    await store.SaveChangesAsync(cancel);
    return ToTask(task);
  }

  public static async Task<TaskItem?> UpdateTaskForOwner(Store store, Guid taskId, Guid ownerId, TaskUpdatePatch patch, CancellationToken cancel = default)
  {
    var task = await store.Tasks.FirstOrDefaultAsync(t => t.Id == taskId && t.UserId == ownerId, cancel);
    if (task == null) return null;
    task.Apply(patch);
    await store.SaveChangesAsync(cancel);
    return ToTask(task);
  }

  public static async Task<TaskItem?> UpdateTaskForOwner(Store store, Guid taskId, Guid ownerId, JsonObject data, CancellationToken cancel = default)
  {
    var task = await store.Tasks.FirstOrDefaultAsync(t => t.Id == taskId && t.UserId == ownerId, cancel);
    if (task == null) return null;
    task.Apply(data);
    await store.SaveChangesAsync(cancel);
    return ToTask(task);
  }

  public static async Task<bool> DeleteTaskForOwner(Store store, Guid taskId, Guid ownerId, CancellationToken cancel = default)
  {
    var task = await store.Tasks.FirstOrDefaultAsync(t => t.Id == taskId && t.UserId == ownerId, cancel);
    if (task == null) return false;
    store.Tasks.Remove(task);
    await store.SaveChangesAsync(cancel);
    return true;
  }

  public static async Task<int> ReorderTasksForOwner(Store store, Guid ownerId, IEnumerable<TaskReorderItem> items, CancellationToken cancel = default)
  {
    int updated = 0;
    foreach (var item in items)
    {
      var task = await store.Tasks.FirstOrDefaultAsync(t => t.Id == item.Id && t.UserId == ownerId, cancel);
      if (task == null) continue;
      task.Position = item.Position;
      task.UpdatedAt = TaskRecord.Now();
      updated++;
    }
    await store.SaveChangesAsync(cancel);
    return updated;
  }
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
    app.MapGet("/api/tasks", Handle);
    app.MapPost("/api/tasks", Handle);
    app.MapPost("/api/tasks/reorder", Handle);
    app.MapGet("/api/tasks/{id}", Handle);
    app.MapPut("/api/tasks/{id}", Handle);
    app.MapDelete("/api/tasks/{id}", Handle);
  }

  private static async Task<IResult> Handle(HttpContext http, Store store, Sessions sessions, Translation t)
  {
    var request = http.Request;
    http.Response.Headers.CacheControl = "no-store";
    string? id = request.RouteValues["id"]?.ToString();
    var reorder = request.Method == "POST" && request.Path.Value!.TrimEnd('/').EndsWith("/reorder", StringComparison.OrdinalIgnoreCase);
    var validation = new TaskValidation();
    JsonObject data = new();
    try
    {
      if (request.Method is "POST" or "PUT")
      {
        JsonNode? parsed = null;
        if (request.HasJsonContentType())
        {
          using var reader = new StreamReader(request.Body);
          var raw = await reader.ReadToEndAsync(http.RequestAborted);
          if (string.IsNullOrWhiteSpace(raw))
            return Results.BadRequest(new { error = t.T("middleware.error.badRequest", defaultValue: "Bad request."), errorKey = "middleware.error.badRequest" });
          parsed = JsonNode.Parse(raw);
        }
        data = validation.Body(parsed, request.Method == "PUT", reorder);
      }
      else if (id == null)
      {
        var queryObj = new JsonObject(request.Query.Select(x => KeyValuePair.Create<string, JsonNode?>(
          x.Key,
          x.Value.Count > 1
            ? new JsonArray(x.Value.Select(v => (JsonNode?)JsonValue.Create(v)).ToArray())
            : JsonValue.Create(x.Value.ToString()))));
        data = validation.Query(queryObj);
      }
    }
    catch (SchemaException error) { return Results.BadRequest(new { error = "Validation failed", errors = error.Issues }); }
    catch (JsonException) { return Results.BadRequest(new { error = t.T("middleware.error.badRequest", defaultValue: "Bad request."), errorKey = "middleware.error.badRequest" }); }

    var session = await sessions.Resolve(http);
    if (session == null) return Results.Json(new { error = t.T("resource.error.unauthorized", defaultValue: "Unauthorized.") }, statusCode: 401);
    var owner = session.User.Id;
    var ct = http.RequestAborted;

    if (id != null)
    {
      if (!Guid.TryParse(id, out var guid))
        return Results.NotFound(new { error = t.T("task.notFound", defaultValue: "Task not found") });

      if (request.Method == "GET")
      {
        var task = await TaskService.GetTaskForOwner(store, guid, owner, ct);
        return task == null
          ? Results.NotFound(new { error = t.T("task.notFound", defaultValue: "Task not found") })
          : Results.Ok(task);
      }
      if (request.Method == "DELETE")
      {
        return await TaskService.DeleteTaskForOwner(store, guid, owner, ct)
          ? Results.NoContent()
          : Results.NotFound(new { error = t.T("task.notFound", defaultValue: "Task not found") });
      }
      var updatedTask = await TaskService.UpdateTaskForOwner(store, guid, owner, data, ct);
      return updatedTask == null
        ? Results.NotFound(new { error = t.T("task.notFound", defaultValue: "Task not found") })
        : Results.Ok(updatedTask);
    }

    if (reorder)
    {
      var items = data["tasks"]!.AsArray()
        .Select(item => new TaskReorderItem(Guid.Parse(item!["id"]!.ToString()), item["position"]!.GetValue<double>()));
      var updated = await TaskService.ReorderTasksForOwner(store, owner, items, ct);
      return Results.Ok(new { updated });
    }

    if (request.Method == "POST")
    {
      var created = await TaskService.CreateTaskForOwner(store, owner, data, ct);
      return Results.Json(created, statusCode: 201);
    }

    var options = new TaskListOptions(
      ParentId: data["parent_id"]?.ToString(),
      Completed: data["completed"]?.GetValue<bool>(),
      DueDate: data["due_date"]?.ToString(),
      Filter: data["filter"]?.ToString(),
      Limit: data["limit"]?.GetValue<int>(),
      Offset: data["offset"]?.GetValue<int>());
    return Results.Ok(await TaskService.ListTasksForOwner(store, owner, options, ct));
  }
}
