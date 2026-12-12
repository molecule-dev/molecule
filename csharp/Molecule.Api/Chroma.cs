using System.Text.Json;

namespace Molecule.Api;

public sealed class Chroma(HttpClient client)
{
  private const string Collections = "api/v2/tenants/default_tenant/databases/default_database/collections";
  public async Task<Guid> CreateAsync(string collection)
  {
    using var response = await client.PostAsJsonAsync(Collections, new { name = collection });
    response.EnsureSuccessStatusCode();
    return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid();
  }
  public async Task UpsertAsync(Guid id, string[] ids, float[][] embeddings)
  {
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/upsert", new { ids, embeddings });
    response.EnsureSuccessStatusCode();
  }
  public async Task<string[]> NearestAsync(Guid id, float[] vector, int limit)
  {
    using var response = await client.PostAsJsonAsync($"{Collections}/{id}/query", new { query_embeddings = new[] { vector }, n_results = limit, include = new[] { "distances" } });
    response.EnsureSuccessStatusCode();
    return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("ids")[0].Deserialize<string[]>()!;
  }
  public async Task DropAsync(string collection)
  {
    using var response = await client.DeleteAsync(Collections + "/" + Uri.EscapeDataString(collection));
    response.EnsureSuccessStatusCode();
  }
}
