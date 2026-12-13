using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using Molecule.Utilities;

namespace Molecule.Api;

public sealed class ProjectDocument
{
  public Guid Id { get; set; } = Guid.NewGuid();
  public Guid UserId { get; set; }
  public required string Slug { get; set; }
  public required string Payload { get; set; }
  public DateTime UpdatedAt { get; set; }
  public JsonObject Read() => JsonNode.Parse(Payload)!.AsObject();
}

public sealed partial class Store
{
  public DbSet<ProjectDocument> Projects => Set<ProjectDocument>();
  async Task EnsureProjects()
  {
    if (Database.IsSqlite()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Projects" ("Id" TEXT PRIMARY KEY, "UserId" TEXT NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Slug" TEXT NOT NULL UNIQUE,"Payload" TEXT NOT NULL,"UpdatedAt" TEXT NOT NULL);
      """);
    else if (Database.IsNpgsql()) await Database.ExecuteSqlRawAsync("""
      CREATE TABLE IF NOT EXISTS "Projects" ("Id" uuid PRIMARY KEY, "UserId" uuid NOT NULL REFERENCES "Accounts"("Id") ON DELETE CASCADE,"Slug" text NOT NULL UNIQUE,"Payload" text NOT NULL,"UpdatedAt" timestamp with time zone NOT NULL);
      """);
  }
}
public static class ProjectRoutes
{
  private static readonly string[] Types = ["api", "app", "full-stack", "static", "status-page", "status-page-edge"];
  private static readonly ConcurrentDictionary<Guid, SemaphoreSlim> ProjectLocks = new();
  static Guid Owner(HttpContext http) => (Guid)http.Items[typeof(ProjectRoutes)]!;
  static ProjectDocument Project(HttpContext http) => (ProjectDocument)http.Items[typeof(ProjectDocument)]!;
  static IResult Error(Translation t, string key, int status, string fallback)
  {
    var errorKey = "project.error." + key;
    var english = Locales.Load("@molecule/api-locales-project")["en"].Messages.GetValueOrDefault(errorKey, fallback);
    var error = t.T(errorKey, defaultValue: english);
    return Results.Json(new { error, errorKey }, statusCode: status);
  }
  static async Task<JsonObject?> ReadObjectBodyAsync(HttpRequest request, CancellationToken cancel)
  {
    try
    {
      using var reader = new StreamReader(request.Body);
      var raw = await reader.ReadToEndAsync(cancel);
      if (string.IsNullOrWhiteSpace(raw)) return null;
      return JsonNode.Parse(raw) as JsonObject;
    }
    catch (JsonException) { return null; }
  }
  public static void MapProjects(this WebApplication app)
  {
    var routes = app.MapGroup("");
    routes.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      http.Response.Headers.CacheControl = "no-store";
      var t = http.RequestServices.GetRequiredService<Translation>();
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session == null)
      {
        const string errorKey = "user.error.unauthorized";
        var english = Locales.Load("@molecule/api-locales-user")["en"].Messages.GetValueOrDefault(errorKey, "Unauthorized");
        return Results.Json(new { error = t.T(errorKey, defaultValue: english), errorKey }, statusCode: 401);
      }
      http.Items[typeof(ProjectRoutes)] = session.User.Id;
      if (http.Request.RouteValues["id"] is string id)
      {
        var db = http.RequestServices.GetRequiredService<Store>();
        try
        {
          if (!Guid.TryParse(id, out var guid) || await db.Projects.AsNoTracking().FirstOrDefaultAsync(p => p.Id == guid && p.UserId == session.User.Id) is not { } project)
            return Error(t, "forbidden", 403, "Access denied");
          http.Items[typeof(ProjectDocument)] = project;
        }
        catch (Exception)
        {
          return Error(t, "forbidden", 403, "Access denied");
        }
      }
      return await next(ctx);
    });
    routes.MapGet("/api/projects", List);
    routes.MapPost("/api/projects", Create);
    routes.MapGet("/api/projects/{id}", (HttpContext http) => Results.Ok(Project(http).Read()));
    routes.MapPatch("/api/projects/{id}", Update);
    routes.MapDelete("/api/projects/{id}", Delete);
  }
  static async Task<IResult> List(HttpContext http, Store store, Translation t)
  {
    var owner = Owner(http);
    try
    {
      var rows = await store.Projects.AsNoTracking().Where(p => p.UserId == owner).OrderByDescending(p => p.UpdatedAt).ToListAsync();
      return Results.Ok(rows.Select(p => p.Read()));
    }
    catch (Exception) { return Error(t, "listFailed", 500, "Failed to list projects"); }
  }
  static async Task<IResult> Create(HttpContext http, Store store, Bonds bonds, Translation t)
  {
    var input = await ReadObjectBodyAsync(http.Request, http.RequestAborted);
    if (input == null) return Error(t, "nameAndTypeRequired", 400, "name and projectType are required");
    var name = input["name"]?.GetValueKind() == JsonValueKind.String ? input["name"]!.GetValue<string>() : null;
    var type = input["projectType"]?.GetValueKind() == JsonValueKind.String ? input["projectType"]!.GetValue<string>() : null;
    if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(type)) return Error(t, "nameAndTypeRequired", 400, "name and projectType are required");
    if (!Types.Contains(type)) return Error(t, "invalidType", 400, "Unsupported projectType; expected one of: " + string.Join(", ", Types));
    var owner = Owner(http);
    var packages = input["packages"] is JsonArray pkgArr ? (JsonArray)pkgArr.DeepClone() : new JsonArray();
    var framework = input["framework"]?.GetValueKind() == JsonValueKind.String ? input["framework"]!.GetValue<string>() : null;
    var template = input["template"]?.GetValueKind() == JsonValueKind.String ? input["template"]!.GetValue<string>() : null;
    try
    {
      for (int attempt = 0; ; attempt++)
      {
        var slug = await Slugs.UniqueSlug(name, value => store.Projects.AsNoTracking().AnyAsync(p => p.Slug == value), new(MaxLength: 255, Fallback: "project"));
        var record = new ProjectDocument { UserId = owner, Slug = slug, Payload = "{}", UpdatedAt = DateTime.UtcNow };
        var stamp = AccountDevice.Timestamp(record.UpdatedAt);
        var body = new JsonObject
        {
          ["id"] = record.Id,
          ["userId"] = owner,
          ["name"] = name,
          ["slug"] = slug,
          ["projectType"] = type,
          ["framework"] = input["framework"]?.DeepClone(),
          ["packages"] = packages.DeepClone(),
          ["settings"] = new JsonObject(),
          ["envVars"] = new JsonObject(),
          ["sandboxStatus"] = "stopped",
          ["sandboxId"] = null,
          ["templateSlug"] = null,
          ["brandingSpec"] = null,
          ["lastActiveAt"] = null,
          ["createdAt"] = stamp,
          ["updatedAt"] = stamp
        };
        if (input.ContainsKey("productionRegion")) body["productionRegion"] = input["productionRegion"]?.DeepClone();
        record.Payload = body.ToJsonString();
        store.Projects.Add(record);
        try
        {
          await store.SaveChangesAsync();
          var props = new Dictionary<string, object>
          {
            { "projectType", type },
            { "framework", framework! },
            { "template", template! },
            { "packages", string.Join(",", packages.Take(10).Select(p => p?.ToString())) }
          };
          try { await bonds.GetAnalytics().Track(new("project.created", props, UserId: owner.ToString())); } catch (Exception) { }
          return Results.Json(body, statusCode: 201);
        }
        catch (Exception e) when (attempt < 15 && (Store.IsUniqueViolation(e) || Store.IsTransientDbError(e)))
        {
          store.Entry(record).State = EntityState.Detached;
          await Task.Delay(5 * (attempt + 1));
        }
      }
    }
    catch (Exception) { return Error(t, "createFailed", 500, "Failed to create project"); }
  }
  static async Task<IResult> Update(HttpContext http, Store store, Translation t)
  {
    var input = await ReadObjectBodyAsync(http.Request, http.RequestAborted);
    if (input == null) return Error(t, "badRequest", 400, "Bad request.");
    var project = Project(http);
    var gate = ProjectLocks.GetOrAdd(project.Id, _ => new SemaphoreSlim(1, 1));
    await gate.WaitAsync(http.RequestAborted);
    try
    {
      for (int attempt = 0; ; attempt++)
      {
        try
        {
          await using var tx = await store.Database.BeginTransactionAsync();
          string? rawPayload;
          if (store.Database.IsNpgsql())
          {
            rawPayload = await store.Database.SqlQuery<string>($"""SELECT "Payload" AS "Value" FROM "Projects" WHERE "Id" = {project.Id} FOR UPDATE""").FirstOrDefaultAsync();
          }
          else
          {
            rawPayload = await store.Projects.AsNoTracking().Where(p => p.Id == project.Id).Select(p => p.Payload).FirstOrDefaultAsync();
          }
          if (rawPayload == null) return Error(t, "notFound", 404, "Not found");
          var body = JsonNode.Parse(rawPayload)!.AsObject();
          foreach (var key in new[] { "name", "sandboxId", "sandboxStatus", "framework", "projectType", "packages", "templateSlug", "brandingSpec" })
            if (input.ContainsKey(key)) body[key] = input[key]?.DeepClone();
          foreach (var key in new[] { "settings", "envVars" })
          {
            if (input[key] is not JsonObject patch) continue;
            var merged = body[key] as JsonObject ?? new JsonObject();
            foreach (var (name, value) in patch) merged[name] = value?.DeepClone();
            body[key] = merged;
          }
          var updatedAt = DateTime.UtcNow;
          body["updatedAt"] = AccountDevice.Timestamp(updatedAt);
          var payload = body.ToJsonString();
          await store.Projects.Where(p => p.Id == project.Id).ExecuteUpdateAsync(s => s.SetProperty(p => p.Payload, payload).SetProperty(p => p.UpdatedAt, updatedAt));
          await tx.CommitAsync();
          return Results.Ok(body);
        }
        catch (Exception e) when (attempt < 7 && Store.IsTransientDbError(e))
        {
          await Task.Delay(10 * (attempt + 1));
        }
      }
    }
    catch (Exception) { return Error(t, "updateFailed", 500, "Failed to update project"); }
    finally
    {
      gate.Release();
    }
  }
  static async Task<IResult> Delete(HttpContext http, Store store, Bonds bonds, Translation t)
  {
    var project = Project(http);
    try
    {
      var removed = await store.Projects.Where(p => p.Id == project.Id).ExecuteDeleteAsync();
      if (removed == 0) return Error(t, "notFound", 404, "Not found");
    }
    catch (Exception) { return Error(t, "deleteFailed", 500, "Failed to delete project"); }
    try { await bonds.GetAnalytics().Track(new("project.deleted", new Dictionary<string, object> { { "projectId", project.Id.ToString() } }, UserId: project.UserId.ToString())); } catch (Exception) { }
    return Results.NoContent();
  }
}
