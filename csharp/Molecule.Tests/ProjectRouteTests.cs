using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ProjectRouteTests
{
  [Fact]
  public async Task PublishedOwnerScopedProjects() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-resource-project"));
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
    var rows = JsonNode.Parse(await Published.Run("projects.mjs", JsonSerializer.Serialize(new { user, other })))!.AsArray();
    Assert.Equal(26, rows.Count);
    var ids = new Dictionary<string, string>();
    var creation = new Dictionary<string, string>();
    void CompareProject(JsonNode expected, JsonNode actual, bool added)
    {
      var original = expected["id"]!.ToString();
      if (added)
      {
        Assert.True(Guid.TryParse(actual["id"]!.ToString(), out _));
        ids.Add(original, actual["id"]!.ToString());
        creation.Add(original, actual["createdAt"]!.ToString());
      }
      expected["id"] = ids[original];
      Assert.Equal(creation[original], actual["createdAt"]!.ToString());
      foreach (var key in new[] { "createdAt", "updatedAt" })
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
      var path = "/api/projects" + (row["id"] is { } id ? "/" + ids[id.ToString()] : "");
      using var request = new HttpRequestMessage(new HttpMethod(row["method"]!.ToString()), path);
      if (request.Method == HttpMethod.Post || request.Method == HttpMethod.Patch) request.Content = JsonContent.Create(row["input"]);
      using var response = await http.SendAsync(request);
      var text = await response.Content.ReadAsStringAsync();
      var actual = text == "" ? null : JsonNode.Parse(text);
      var expected = row["body"];
      Assert.True((int)response.StatusCode == row["status"]!.GetValue<int>(), $"{row["op"]} expected {row["status"]} got {response.StatusCode}");
      if (expected is JsonArray list)
      {
        Assert.Equal(list.Count, actual!.AsArray().Count);
        for (int i = 0; i < list.Count; i++) CompareProject(list[i]!, actual[i]!, false);
      }
      else if (expected?["id"] != null) CompareProject(expected, actual!, row["op"]!.ToString() == "create");
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
  }
}
