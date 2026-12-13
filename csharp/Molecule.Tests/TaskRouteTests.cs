using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Tests;

public class TaskRouteTests
{
  [Fact]
  public async Task PublishedOwnerScopedTasks() => await RecoveryTests.WithAccountStores(Compare);

  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-resource-task"));

    static string Canonical(string path) => Regex.Replace(path, @"\{[^}]+\}|:[a-zA-Z0-9_]+", "{}");
    var expectedRoutes = File.ReadLines(Path.Combine(AppContext.BaseDirectory, "../../../../../go/app/testdata/typescript-routes.txt"))
      .Select(line => line.Split('\t')).Where(row => row[0] == "@molecule/api-resource-task")
      .Select(row => row[1] + " " + Canonical("/api" + row[2])).Order(StringComparer.Ordinal).ToArray();
    var actualRoutes = application.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
      .Where(e => e.RoutePattern.RawText?.StartsWith("/api/tasks", StringComparison.Ordinal) == true)
      .SelectMany(e => e.Metadata.GetRequiredMetadata<IHttpMethodMetadata>().HttpMethods.Select(m => m + " " + Canonical(e.RoutePattern.RawText!)))
      .Order(StringComparer.Ordinal).ToArray();
    Assert.Equal(6, expectedRoutes.Length);
    Assert.Equal(expectedRoutes, actualRoutes);

    using var client = application.CreateClient();
    using var second = application.CreateClient();
    using var anonymous = application.CreateClient();
    async Task<string> Signup(HttpClient http)
    {
      var response = await http.PostAsJsonAsync("/api/users", new { email = Guid.NewGuid() + "@example.org", password = Guid.NewGuid().ToString() });
      response.EnsureSuccessStatusCode();
      return (await response.Content.ReadFromJsonAsync<JsonNode>())!["user"]!["id"]!.ToString();
    }
    var user = await Signup(client);
    var other = await Signup(second);
    var fixture = JsonNode.Parse(await Published.Run("tasks.mjs", JsonSerializer.Serialize(new { user, other })))!;
    var rows = fixture["rows"]!.AsArray();
    Assert.Equal(69, rows.Count);
    var ids = new Dictionary<string, string>();
    var creation = new Dictionary<string, string>();
    var completion = new Dictionary<string, string>();
    string Remap(string input)
    {
      foreach (var (from, to) in ids) input = input.Replace(from, to, StringComparison.Ordinal);
      return input;
    }
    void CompareTask(JsonNode expected, JsonNode actual, bool added)
    {
      var original = expected["id"]!.ToString();
      if (added)
      {
        Assert.True(Guid.TryParse(actual["id"]!.ToString(), out _));
        ids.Add(original, actual["id"]!.ToString());
        creation.Add(original, actual["created_at"]!.ToString());
      }
      expected["id"] = ids[original];
      if (expected["parent_id"] is { } parent) expected["parent_id"] = ids[parent.ToString()];
      if (expected["completed_at"] is { } done)
      {
        var time = actual["completed_at"]!.ToString();
        Assert.InRange((DateTimeOffset.Parse(time) - DateTimeOffset.Parse(done.ToString())).Duration(), TimeSpan.Zero, TimeSpan.FromSeconds(60));
        completion.TryAdd(original, time); Assert.Equal(completion[original], time);
        expected["completed_at"] = time;
      }
      else completion.Remove(original);
      Assert.Equal(creation[original], actual["created_at"]!.ToString());
      foreach (var key in new[] { "created_at", "updated_at" })
      {
        var time = actual[key]!.ToString();
        Assert.InRange((DateTimeOffset.Parse(time) - DateTimeOffset.Parse(expected[key]!.ToString())).Duration(), TimeSpan.Zero, TimeSpan.FromSeconds(60));
        expected[key] = time;
      }
    }
    foreach (var row in rows)
    {
      var who = row!["who"]?.ToString();
      var http = who == null ? anonymous : who == user ? client : second;
      var path = "/api/tasks" + (row["id"] is { } id ? "/" + Remap(id.ToString()) : "");
      var rawInput = row["input"];
      JsonNode? input = rawInput == null ? null : JsonNode.Parse(Remap(rawInput.ToJsonString()));
      if (row["method"]!.ToString() == "GET" && input is JsonObject queryObj && queryObj.Count > 0)
      {
        var parts = new List<string>();
        foreach (var pair in queryObj)
        {
          if (pair.Value is JsonArray arr)
          {
            foreach (var v in arr) parts.Add(pair.Key + "=" + Uri.EscapeDataString(v!.ToString()));
          }
          else
          {
            parts.Add(pair.Key + "=" + Uri.EscapeDataString(pair.Value!.ToString()));
          }
        }
        path += "?" + string.Join("&", parts);
      }
      using var request = new HttpRequestMessage(new HttpMethod(row["method"]!.ToString()), path);
      if (request.Method == HttpMethod.Post || request.Method == HttpMethod.Put)
        request.Content = new StringContent(input?.ToJsonString() ?? "null", Encoding.UTF8, "application/json");
      using var response = await http.SendAsync(request);
      Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
      var text = await response.Content.ReadAsStringAsync();
      var actual = text == "" ? null : JsonNode.Parse(text);
      var expected = row["body"];
      Assert.True((int)response.StatusCode == row["status"]!.GetValue<int>(), $"{row["op"]} expected {row["status"]} got {response.StatusCode}: {text}");
      if (expected is JsonArray list)
      {
        Assert.Equal(list.Count, actual!.AsArray().Count);
        for (int i = 0; i < list.Count; i++) CompareTask(list[i]!, actual[i]!, false);
      }
      else if (expected?["id"] != null) CompareTask(expected, actual!, row["status"]!.GetValue<int>() == 201);
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }

    // Malformed JSON -> structured 400
    using (var badReq = new HttpRequestMessage(HttpMethod.Post, "/api/tasks") { Content = new StringContent("{bad", Encoding.UTF8, "application/json") })
    using (var badRes = await client.SendAsync(badReq))
    {
      Assert.Equal(HttpStatusCode.BadRequest, badRes.StatusCode);
      Assert.Equal("no-store", badRes.Headers.CacheControl?.ToString());
      var badJson = await badRes.Content.ReadFromJsonAsync<JsonObject>();
      Assert.NotNull(badJson);
      Assert.NotNull(badJson!["error"]);
      Assert.Equal("middleware.error.badRequest", badJson["errorKey"]?.ToString());
    }

    // Pure TaskService checks: parent_id: null filter + clearing description: null + ToTask
    using (var scope = application.Services.CreateScope())
    {
      var db = scope.ServiceProvider.GetRequiredService<Store>();
      var ownerGuid = Guid.Parse(user);
      var existingTop = await TaskService.ListTasksForOwner(db, ownerGuid, new TaskListOptions(FilterNullParent: true));
      Assert.Equal(fixture["service"]!["topLevelCount"]!.GetValue<int>(), existingTop.Length);
      var parentId = existingTop[0].Id.ToString();
      var sub = await TaskService.CreateTaskForOwner(db, ownerGuid, new TaskCreateInput("sub", Description: "temp", ParentId: parentId));
      Assert.Equal(existingTop.Length, (await TaskService.ListTasksForOwner(db, ownerGuid, new TaskListOptions(FilterNullParent: true))).Length);
      var cleared = await TaskService.UpdateTaskForOwner(db, sub.Id, ownerGuid, new TaskUpdatePatch { HasDescription = true, Description = null });
      Assert.NotNull(cleared);
      Assert.Null(cleared!.Description);
      Assert.Equal(fixture["service"]!["clearedDescription"]?.ToString(), cleared.Description);
      Assert.NotNull(await TaskService.GetTaskForOwner(db, sub.Id, ownerGuid));
      Assert.True(await TaskService.DeleteTaskForOwner(db, sub.Id, ownerGuid));
      Assert.Null(await TaskService.GetTaskForOwner(db, sub.Id, ownerGuid));
      var coerced = TaskService.ToTask(new TaskRecord { UserId = ownerGuid, Title = "x", Priority = 99 });
      Assert.Equal(4, coerced.Priority);
    }

    // Bonded I18n override
    var translation = application.Services.GetRequiredService<Translation>();
    translation.AddTranslations("en", new JsonObject
    {
      ["task.notFound"] = "Custom missing task",
      ["resource.error.unauthorized"] = "Custom login required"
    });
    var i18nRows = fixture["i18nRows"]!.AsArray();
    using (var missingRes = await client.GetAsync("/api/tasks/" + Guid.NewGuid()))
    {
      Assert.Equal(i18nRows[0]!["status"]!.GetValue<int>(), (int)missingRes.StatusCode);
      Assert.True(JsonNode.DeepEquals(i18nRows[0]!["body"], await missingRes.Content.ReadFromJsonAsync<JsonNode>()));
    }
    using (var unauthRes = await anonymous.GetAsync("/api/tasks"))
    {
      Assert.Equal(i18nRows[1]!["status"]!.GetValue<int>(), (int)unauthRes.StatusCode);
      Assert.True(JsonNode.DeepEquals(i18nRows[1]!["body"], await unauthRes.Content.ReadFromJsonAsync<JsonNode>()));
    }
  }
}
