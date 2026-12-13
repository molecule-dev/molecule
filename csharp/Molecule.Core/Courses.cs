using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public abstract class CourseException(string key, string message, string id, string? user = null) : Exception(message)
{
  public string ErrorKey => "resourceCourse.error." + key;
  public string CourseId => id;
  public string? UserId => user;
}
public sealed class CourseNotFoundError(string id) : CourseException("courseNotFound", $"Course not found: {id}", id);
public sealed class NotCourseStaffError(string user, string id) : CourseException("notCourseStaff", $"User {user} is not staff for course {id}", id, user);
public sealed class NotEnrolledError(string user, string id) : CourseException("notEnrolled", $"User {user} is not enrolled in course {id}", id, user);

public sealed class Courses(DatabaseApi db, Func<Exception, bool>? uniqueViolation = null)
{
  const string Course = "courses", Module = "course_modules", Item = "course_module_items", Enrollment = "course_enrollments";
  static JsonElement Filter(params (string Name, string? Value)[] fields) => JsonSerializer.SerializeToElement(fields.Where(x => x.Value != null).Select(x => new { field = x.Name, @operator = "=", value = x.Value }));
  async Task<JsonObject> Create(string table, object input) => (await db.Create(table, JsonSerializer.SerializeToNode(input)!.AsObject())).Data ?? throw new InvalidOperationException("No row returned");
  async Task<JsonObject?> Update(string table, string id, JsonObject patch) => (await db.UpdateById(table, id, patch)).Data;
  async Task<bool> Delete(string table, string id) => (await db.DeleteById(table, id)).Affected > 0;
  Task<JsonArray> Ordered(string table, JsonElement where, string field) => db.FindMany(table, JsonSerializer.SerializeToElement(new { where, orderBy = new[] { new { field, direction = "asc" } } }));
  public Task<JsonObject> CreateCourse(string orgId, string title, string createdBy, string? description = null, string? slug = null, string status = "draft") => Create(Course, new { org_id = orgId, title, description, slug, status, created_by = createdBy });
  public Task<JsonObject?> GetCourse(string id) => db.FindById(Course, id);
  public async Task<JsonObject> RequireCourse(string id) => await GetCourse(id) ?? throw new CourseNotFoundError(id);
  public Task<JsonObject?> UpdateCourse(string id, JsonObject patch) => Update(Course, id, patch);
  public Task<bool> DeleteCourse(string id) => Delete(Course, id);
  public async Task<JsonObject> ListCourses(string orgId, int limit = 20, int offset = 0, string? status = null)
  {
    var where = Filter(("org_id", orgId), ("status", string.IsNullOrEmpty(status) ? null : status));
    var data = await db.FindMany(Course, JsonSerializer.SerializeToElement(new { where, orderBy = new[] { new { field = "created_at", direction = "desc" } }, limit, offset }));
    return new JsonObject { ["data"] = data, ["total"] = await db.Count(Course, where), ["limit"] = limit, ["offset"] = offset };
  }
  public Task<JsonObject> CreateModule(string courseId, string title, int sortOrder) => Create(Module, new { course_id = courseId, title, sort_order = sortOrder });
  public Task<JsonObject?> GetModule(string id) => db.FindById(Module, id);
  public Task<JsonObject?> UpdateModule(string id, JsonObject patch) => Update(Module, id, patch);
  public Task<bool> DeleteModule(string id) => Delete(Module, id);
  public Task<JsonArray> ListModules(string courseId) => Ordered(Module, Filter(("course_id", courseId)), "sort_order");
  static JsonNode Payload(JsonNode? value) => value is JsonObject or JsonArray ? value.DeepClone() : JsonValue.Create(value?.ToJsonString() ?? "null")!;
  public Task<JsonObject> CreateModuleItem(string moduleId, string kind, JsonNode? payload, int sortOrder) => Create(Item, new { module_id = moduleId, kind, payload = Payload(payload), sort_order = sortOrder });
  public Task<JsonObject?> GetModuleItem(string id) => db.FindById(Item, id);
  public Task<JsonObject?> UpdateModuleItem(string id, JsonObject patch)
  {
    var copy = patch.DeepClone().AsObject();
    if (copy.ContainsKey("payload")) copy["payload"] = Payload(copy["payload"]);
    return Update(Item, id, copy);
  }
  public Task<bool> DeleteModuleItem(string id) => Delete(Item, id);
  public Task<JsonArray> ListModuleItems(string moduleId) => Ordered(Item, Filter(("module_id", moduleId)), "sort_order");
  public async Task<JsonObject> CreateEnrollment(string userId, string courseId, string role, string status = "active")
  {
    if (await GetEnrollment(userId, courseId) is { } prior) return prior;
    try { return await Create(Enrollment, new { user_id = userId, course_id = courseId, role, status }); }
    catch (Exception e) when (uniqueViolation?.Invoke(e) == true)
    {
      if (await GetEnrollment(userId, courseId) is { } winner) return winner;
      throw;
    }
  }
  public Task<JsonObject?> UpdateEnrollment(string id, JsonObject patch) => Update(Enrollment, id, patch);
  public Task<bool> DeleteEnrollment(string id) => Delete(Enrollment, id);
  public Task<JsonObject?> GetEnrollment(string userId, string courseId) => db.FindOne(Enrollment, Filter(("user_id", userId), ("course_id", courseId)));
  public Task<JsonArray> ListEnrollments(string courseId, string? role = null, string? status = null) => Ordered(Enrollment, Filter(("course_id", courseId), ("role", string.IsNullOrEmpty(role) ? null : role), ("status", string.IsNullOrEmpty(status) ? null : status)), "enrolled_at");
  Task<JsonObject?> Active(string userId, string courseId) => db.FindOne(Enrollment, Filter(("course_id", courseId), ("user_id", userId), ("status", "active")));
  public async Task<bool> IsCourseStaff(string userId, string courseId)
  {
    var course = await GetCourse(courseId);
    if (course == null) return false;
    return course["created_by"]?.ToString() == userId || (await Active(userId, courseId))?["role"]?.ToString() is "instructor" or "ta";
  }
  public async Task<bool> IsEnrolled(string userId, string courseId) => await Active(userId, courseId) != null;
  public async Task AssertCourseStaff(string userId, string courseId)
  {
    await RequireCourse(courseId);
    if (!await IsCourseStaff(userId, courseId)) throw new NotCourseStaffError(userId, courseId);
  }
  public async Task AssertEnrolled(string userId, string courseId)
  {
    await RequireCourse(courseId);
    if (!await IsEnrolled(userId, courseId)) throw new NotEnrolledError(userId, courseId);
  }
}
