using Molecule.Core;
using System.Text.Json;

namespace Molecule.Api;

public sealed class Meilisearch(HttpClient client) : ISearch
{
  private static string IndexPath(string index) => "indexes/" + Uri.EscapeDataString(index);
  private async Task WaitAsync(HttpResponseMessage response)
  {
    using (response)
    {
      response.EnsureSuccessStatusCode();
      var job = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("taskUid").GetInt64();
      using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
      while (true)
      {
        var task = await client.GetFromJsonAsync<JsonElement>($"tasks/{job}", timeout.Token);
        switch (task.GetProperty("status").GetString())
        {
          case "succeeded": return;
          case "failed" or "canceled": throw new InvalidOperationException($"Meilisearch task {job} did not complete.");
          default: await Task.Delay(50, timeout.Token); break;
        }
      }
    }
  }
  public async Task CreateAsync(string index) => await WaitAsync(await client.PostAsJsonAsync("indexes", new { uid = index, primaryKey = "id" }));
  public async Task IndexAsync(string index, SearchDocument document) => await WaitAsync(await client.PostAsJsonAsync(IndexPath(index) + "/documents", new[] { document }));
  public async Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query)
  {
    using var response = await client.PostAsJsonAsync(IndexPath(index) + "/search", new { q = query });
    response.EnsureSuccessStatusCode();
    var result = await response.Content.ReadFromJsonAsync<JsonElement>();
    return result.GetProperty("hits").Deserialize<SearchDocument[]>(JsonSerializerOptions.Web)!;
  }
  public async Task DropAsync(string index) => await WaitAsync(await client.DeleteAsync(IndexPath(index)));
}

public sealed class Typesense(HttpClient client) : ISearch
{
  private static string IndexPath(string index) => "collections/" + Uri.EscapeDataString(index);
  public async Task CreateAsync(string index)
  {
    using var response = await client.PostAsJsonAsync("collections", new { name = index, fields = new[] { new { name = "title", type = "string" } } });
    response.EnsureSuccessStatusCode();
  }
  public async Task IndexAsync(string index, SearchDocument document)
  {
    using var response = await client.PostAsJsonAsync(IndexPath(index) + "/documents?action=upsert", document);
    response.EnsureSuccessStatusCode();
  }
  public async Task<IReadOnlyList<SearchDocument>> SearchAsync(string index, string query)
  {
    var result = await client.GetFromJsonAsync<JsonElement>(IndexPath(index) + "/documents/search?query_by=title&q=" + Uri.EscapeDataString(query));
    return result.GetProperty("hits").EnumerateArray().Select(hit => hit.GetProperty("document").Deserialize<SearchDocument>(JsonSerializerOptions.Web)!).ToArray();
  }
  public async Task DropAsync(string index)
  {
    using var response = await client.DeleteAsync(IndexPath(index));
    response.EnsureSuccessStatusCode();
  }
}
