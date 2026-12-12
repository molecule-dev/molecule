using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class TaskRouteTests
{
  [Fact]
  public async Task PublishedOwnerScopedTasks() => await RecoveryTests.WithAccountStores(Compare);
  static async Task Compare(string provider, string connection)
  {
    await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Development").UseSetting("DatabaseProvider", provider)
      .UseSetting("ConnectionStrings:Database", connection).UseSetting("injected:0", "@molecule/api-resource-task"));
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
    var rows = JsonNode.Parse(await Published.Run("tasks.mjs", JsonSerializer.Serialize(new { user, other })))!.AsArray();
    Assert.Equal(55, rows.Count);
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
      var input = JsonNode.Parse(Remap(row["input"]!.ToJsonString()))!.AsObject();
      if (row["method"]!.ToString() == "GET") path += "?" + string.Join("&", input.Select(pair => pair.Key + "=" + Uri.EscapeDataString(pair.Value!.ToString())));
      using var request = new HttpRequestMessage(new HttpMethod(row["method"]!.ToString()), path);
      if (request.Method == HttpMethod.Post || request.Method == HttpMethod.Put) request.Content = JsonContent.Create(input);
      using var response = await http.SendAsync(request);
      var text = await response.Content.ReadAsStringAsync();
      var actual = text == "" ? null : JsonNode.Parse(text);
      var expected = row["body"];
      Assert.True((int)response.StatusCode == row["status"]!.GetValue<int>(), $"{row["op"]} expected {row["status"]} got {response.StatusCode}");
      if (expected is JsonArray list)
      {
        Assert.Equal(list.Count, actual!.AsArray().Count);
        for (int i = 0; i < list.Count; i++) CompareTask(list[i]!, actual[i]!, false);
      }
      else if (expected?["id"] != null) CompareTask(expected, actual!, row["status"]!.GetValue<int>() == 201);
      Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
    }
  }
}
