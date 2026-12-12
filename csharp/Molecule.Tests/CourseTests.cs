using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using Molecule.Api;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CourseTests
{
  [Fact]
  public async Task PublishedCourseOperations() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var services = new ServiceCollection().AddMolecule().AddSqlStore(provider == "sqlite" ? SqlDialect.Sqlite : SqlDialect.PostgreSql, connection).BuildServiceProvider();
    var database = services.GetRequiredService<DatabaseApi>();
    await database.Query("CREATE TABLE courses(id TEXT PRIMARY KEY,org_id TEXT,title TEXT,description TEXT,slug TEXT,status TEXT,created_by TEXT,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)");
    await database.Query("CREATE TABLE course_modules(id TEXT PRIMARY KEY,course_id TEXT,title TEXT,sort_order INTEGER)");
    await database.Query("CREATE TABLE course_module_items(id TEXT PRIMARY KEY,module_id TEXT,kind TEXT,payload TEXT,sort_order INTEGER)");
    await database.Query("CREATE TABLE course_enrollments(id TEXT PRIMARY KEY,user_id TEXT,course_id TEXT,role TEXT,status TEXT,enrolled_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,UNIQUE(user_id,course_id))");
    var api = new Courses(database, e => e is Npgsql.PostgresException { SqlState: "23505" } or Microsoft.Data.Sqlite.SqliteException { SqliteExtendedErrorCode: 2067 });
    var expected = JsonNode.Parse(await Published.Run("courses.mjs"));
    var row = await api.CreateCourse("org", "Biographies", "owner");
    var course = row["id"]!.ToString();
    List<object?> output = [row["status"], row["description"], row["slug"], (await api.GetCourse(course))!["title"]];
    output.Add((await api.UpdateCourse(course, new JsonObject { ["status"] = "published" }))!["status"]);
    var page = await api.ListCourses("org", status: "published");
    output.Add(new object?[] { page["data"]!.AsArray().Count, page["total"], page["limit"], page["offset"] });
    output.Add((await api.ListCourses("other"))["total"]);
    var module = (await api.CreateModule(course, "M2", 2))["id"]!.ToString();
    await api.CreateModule(course, "M1", 1);
    output.Add((await api.ListModules(course)).Select(m => m!["title"]).ToArray());
    output.Add((await api.UpdateModule(module, new JsonObject { ["title"] = "updated" }))!["title"]);
    output.Add((await api.GetModule(module))!["title"]);
    var item = await api.CreateModuleItem(module, "text", "first", 2);
    string itemId = item["id"]!.ToString();
    output.Add(item["payload"]); output.Add((await api.GetModuleItem(itemId))!["kind"]);
    foreach (var payload in new JsonNode?[] { "text", true, 1, null }) output.Add((await api.UpdateModuleItem(itemId, new JsonObject { ["payload"] = payload }))!["payload"]);
    output.Add((await api.ListModuleItems(module)).Count);
    List<string> ids = [];
    foreach (var (user, role, status) in new[] { ("one", "student", "active"), ("two", "ta", "active"), ("three", "instructor", "active"), ("four", "ta", "inactive") })
    {
      var enrollment = await api.CreateEnrollment(user, course, role, status);
      ids.Add(enrollment["id"]!.ToString());
      output.Add(new object?[] { enrollment["role"], enrollment["status"], (await api.CreateEnrollment(user, course, "other"))["id"]!.ToString() == ids[^1] });
    }
    foreach (var user in new[] { "owner", "one", "two", "three", "four", "other" })
    {
      output.Add(await api.IsCourseStaff(user, course)); output.Add(await api.IsEnrolled(user, course));
      foreach (var method in new Func<string, string, Task>[] { api.AssertCourseStaff, api.AssertEnrolled })
      {
        try { await method(user, course); output.Add("ok"); }
        catch (CourseException e) { output.Add(new[] { e.GetType().Name, e.ErrorKey, e.Message.Replace(course, "COURSE") }); }
      }
    }
    output.Add((await api.ListEnrollments(course, "ta", "active")).Count);
    output.Add((await api.UpdateEnrollment(ids[0], new JsonObject { ["role"] = "ta" }))!["role"]);
    output.Add(await api.IsCourseStaff("one", course));
    output.Add(await api.DeleteEnrollment(ids[0]));
    output.Add(await api.DeleteModuleItem(itemId));
    output.Add(await api.DeleteModule(module));
    output.Add(await api.DeleteCourse(course));
    output.Add(await api.DeleteCourse(course));
    var missing = await Assert.ThrowsAsync<CourseNotFoundError>(() => api.RequireCourse("missing"));
    output.Add(new[] { missing.GetType().Name, missing.ErrorKey, missing.Message });
    var actual = JsonSerializer.SerializeToNode(output);
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected} got {actual}");
    var newId = (await api.CreateCourse("org", "Concurrent", "owner"))["id"]!.ToString();
    var race = await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => api.CreateEnrollment("same", newId, "student")));
    Assert.Single(race.Select(r => r["id"]!.ToString()).Distinct());
  }
}
