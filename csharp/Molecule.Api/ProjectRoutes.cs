using Microsoft.EntityFrameworkCore;
using Molecule.Core;
using Molecule.Utilities;
using System.Text.Json;
using System.Text.Json.Nodes;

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
  static readonly string[] Types = ["api", "app", "full-stack", "static", "status-page", "status-page-edge"];
  static Guid Owner(HttpContext http) => (Guid)http.Items[typeof(ProjectRoutes)]!;
  static ProjectDocument Project(HttpContext http) => (ProjectDocument)http.Items[typeof(ProjectDocument)]!;
  static IResult Error(string key, int status, string fallback)
  {
    var errorKey = "project.error." + key;
    var error = Locales.Load("@molecule/api-locales-project")["en"].Messages.GetValueOrDefault(errorKey, fallback);
    return Results.Json(new { error, errorKey }, statusCode: status);
  }
  public static void MapProjects(this WebApplication app)
  {
    var routes = app.MapGroup("");
    routes.AddEndpointFilter(async (ctx, next) =>
    {
      var http = ctx.HttpContext;
      http.Response.Headers.CacheControl = "no-store";
      var session = await http.RequestServices.GetRequiredService<Sessions>().Resolve(http);
      if (session == null)
      {
        const string errorKey = "user.error.unauthorized";
        var error = Locales.Load("@molecule/api-locales-user")["en"].Messages.GetValueOrDefault(errorKey, "Unauthorized");
        return Results.Json(new { error, errorKey }, statusCode: 401);
      }
      http.Items[typeof(ProjectRoutes)] = session.User.Id;
      if (http.Request.RouteValues["id"] is string id)
      {
        var db = http.RequestServices.GetRequiredService<Store>();
        if (!Guid.TryParse(id, out var guid) || await db.Projects.FirstOrDefaultAsync(p => p.Id == guid && p.UserId == session.User.Id) is not { } project)
          return Error("forbidden", 403, "Access denied");
        http.Items[typeof(ProjectDocument)] = project;
      }
      return await next(ctx);
    });
    routes.MapGet("/api/projects", List);
    routes.MapPost("/api/projects", Create);
    routes.MapGet("/api/projects/{id}", (HttpContext http) => Results.Ok(Project(http).Read()));
    routes.MapPatch("/api/projects/{id}", Update);
    routes.MapDelete("/api/projects/{id}", Delete);
  }
  static async Task<IResult> List(HttpContext http, Store store)
  {
    var owner = Owner(http);
    try
    {
      var rows = await store.Projects.AsNoTracking().Where(p => p.UserId == owner).OrderByDescending(p => p.UpdatedAt).ToListAsync();
      return Results.Ok(rows.Select(p => p.Read()));
    }
    catch (Exception) { return Error("listFailed", 500, "Failed to list projects"); }
  }
  static async Task<IResult> Create(HttpContext http, Store store, JsonObject input, Bonds bonds)
  {
    var name = input["name"]?.ToString();
    var type = input["projectType"]?.ToString();
    if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(type)) return Error("nameAndTypeRequired", 400, "project.error.nameAndTypeRequired");
    if (!Types.Contains(type)) return Error("invalidType", 400, "Unsupported projectType; expected one of: " + string.Join(", ", Types));
    var owner = Owner(http);
    try
    {
      var slug = await Slugs.UniqueSlug(name, value => store.Projects.AnyAsync(p => p.Slug == value), new(MaxLength: 255, Fallback: "project"));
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
        ["packages"] = input["packages"]?.DeepClone() ?? new JsonArray(),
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
      await store.SaveChangesAsync();
      try { await bonds.GetAnalytics().Track(new("project.created", new Dictionary<string, object> { { "projectType", type }, { "framework", input["framework"]?.ToString()! }, { "template", input["template"]?.ToString()! }, { "packages", string.Join(",", body["packages"]!.AsArray().Take(10).Select(p => p?.ToString())) } }, UserId: owner.ToString())); } catch (Exception) { }
      return Results.Json(body, statusCode: 201);
    }
    catch (Exception) { return Error("createFailed", 500, "Failed to create project"); }
  }
  static async Task<IResult> Update(HttpContext http, Store store, JsonObject input)
  {
    var project = Project(http);
    var body = project.Read();
    foreach (var key in new[] { "name", "sandboxId", "sandboxStatus", "framework", "projectType", "packages", "templateSlug", "brandingSpec" })
      if (input.ContainsKey(key)) body[key] = input[key]?.DeepClone();
    foreach (var key in new[] { "settings", "envVars" })
    {
      if (input[key] is not JsonObject patch) continue;
      var merged = body[key] as JsonObject ?? new JsonObject();
      foreach (var (name, value) in patch) merged[name] = value?.DeepClone();
      body[key] = merged;
    }
    project.UpdatedAt = DateTime.UtcNow;
    body["updatedAt"] = AccountDevice.Timestamp(project.UpdatedAt);
    project.Payload = body.ToJsonString();
    try { await store.SaveChangesAsync(); return Results.Ok(body); }
    catch (DbUpdateException) { return Error("updateFailed", 500, "Failed to update project"); }
  }
  static async Task<IResult> Delete(HttpContext http, Store store, Bonds bonds)
  {
    var project = Project(http); store.Projects.Remove(project);
    try { await store.SaveChangesAsync(); }
    catch (DbUpdateException) { return Error("deleteFailed", 500, "Failed to delete project"); }
    try { await bonds.GetAnalytics().Track(new("project.deleted", new Dictionary<string, object> { { "projectId", project.Id.ToString() } }, UserId: project.UserId.ToString())); } catch (Exception) { }
    return Results.NoContent();
  }
}
