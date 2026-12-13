using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class ForgeTests
{
  private sealed class Fixture(JsonArray list, bool wrapped) : IHttpProvider
  {
    internal JsonArray Calls = [];
    public Task<HttpResult> Request(string url, JsonObject? options = null, CancellationToken cancel = default) => throw new InvalidOperationException();
    public Task<HttpResult> Get(string url, JsonObject? options = null, CancellationToken cancel = default)
    {
      Calls.Add(new JsonArray(url, options));
      var index = Calls.Count;
      var info = new RequestInfo(url);
      var code = index switch { 6 => 404, 7 => 503, _ => 200 };
      JsonNode? data = index switch
      {
        1 => wrapped ? new JsonObject { ["repositories"] = list.DeepClone() } : list,
        3 => wrapped ? new JsonObject { ["repository"] = list[0]!.DeepClone() } : list[0],
        4 => list[2],
        5 => new JsonObject(),
        _ => null
      };
      var response = new HttpResult(code, "", new Dictionary<string, string>(), data, info);
      if (code != 200) throw new HttpFailure("unavailable", info, response);
      return Task.FromResult(response);
    }
  }
  [Fact]
  public async Task PublishedHostAndRepositoryContracts()
  {
    var expected = JsonNode.Parse(await Published.Run("forge.mjs"))!.AsArray();
    string[] ids = ["github", "gitlab", "gitea", "smolforge"];
    Assert.Equal(ids.Length, expected.Count);
    var config = new ConfigurationBuilder().AddInMemoryCollection(ids.Select((id, i) => new KeyValuePair<string, string?>("injected:" + i, "@molecule/api-git-provider-" + id))).Build();
    using var services = new ServiceCollection().AddMolecule().AddProviders(config).BuildServiceProvider();
    var providers = services.GetRequiredService<GitProviders>();
    var http = services.GetRequiredService<HttpApi>();
    foreach (var item in expected)
    {
      var sample = item!;
      var id = sample["meta"]!["id"]!.ToString();
      var p = Assert.IsAssignableFrom<IGitForge>(providers.RequireGitProvider(id));
      var fixture = new Fixture(sample["list"]!.AsArray(), id == "smolforge");
      http.SetClient(fixture);
      var meta = new { p.Id, p.Label, p.DefaultHost, p.Auth, p.BasicAuthUsername };
      void Compare(string field, object value)
      {
        var actual = JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);
        Assert.True(JsonNode.DeepEquals(sample[field], actual), $"{id} {field} expected {sample[field]}, got {actual}");
      }
      Compare("meta", meta);
      Compare("bases", sample["hosts"]!.AsArray().Select(h =>
      {
        try { return p.ApiBaseForHost(h!.ToString()); }
        catch (ArgumentException error) { return error.Message; }
      }));
      var input = sample["input"]!;
      var host = input["host"]!.ToString();
      var token = input["token"]!.ToString();
      List<object?> repos = [await p.ListRepositories(host, token, 23, 2), await p.ListRepositories(p.DefaultHost, null, 23, 2)];
      for (int i = 0; i < 5; i++)
      {
        try { repos.Add(await p.GetRepository(host, token, input["path"]!.ToString())); }
        catch (HttpFailure ex) { repos.Add(ex.Response!.Status); }
      }
      Compare("repos", repos);
      Compare("calls", fixture.Calls);
    }
  }
}
