using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Molecule.Api;

namespace Molecule.Tests;

public class DopplerTests
{
  private const string Key = "CS_DOPPLER_SAMPLE";
  private sealed class Endpoint : HttpMessageHandler
  {
    public List<object?[]> Requests { get; } = [];
    public int Status = 200;
    public object Body = new { CS_DOPPLER_SAMPLE = "initial", CS_DOPPLER_OTHER = "second" };
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      Assert.Equal("Bearer fixture", request.Headers.Authorization?.ToString());
      Requests.Add([request.Method.Method, request.RequestUri!.AbsoluteUri, request.Content == null ? null : JsonNode.Parse(await request.Content.ReadAsStringAsync(cancel))]);
      return new HttpResponseMessage((HttpStatusCode)Status) { Content = JsonContent.Create(Body, options: JsonSerializerOptions.Default) };
    }
  }
  [Fact]
  public async Task PublishedDopplerCacheInvalidationAndDenials()
  {
    var previous = Environment.GetEnvironmentVariable(Key);
    try
    {
      Environment.SetEnvironmentVariable(Key, "fallback");
      var handler = new Endpoint();
      using var client = new HttpClient(handler);
      Doppler Create(bool fallback = true) => new(client, new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
      {
        ["DOPPLER_PROJECT"] = "local",
        ["DOPPLER_CONFIG"] = "test",
        ["DOPPLER_TOKEN"] = "fixture",
        ["DOPPLER_FALLBACK_TO_ENV"] = fallback.ToString()
      }).Build(), NullLogger<Doppler>.Instance);
      var provider = Create();
      List<object?> values = [provider.Name, await provider.GetAsync(Key), await provider.GetManyAsync([Key, "CS_DOPPLER_OTHER"])];
      await provider.SetAsync(Key, "change");
      handler.Body = new { CS_DOPPLER_SAMPLE = "updated" };
      values.Add(await provider.GetAsync(Key));
      await provider.DeleteAsync(Key);
      handler.Body = new { CS_DOPPLER_SAMPLE = "after" };
      await provider.SyncToEnv([Key]);
      values.Add(Environment.GetEnvironmentVariable(Key));
      handler.Status = 403;
      values.Add(await provider.IsAvailable());
      async Task Reject(Doppler d) => values.Add((await Assert.ThrowsAsync<HttpRequestException>(() => d.GetAsync(Key))).Message);
      foreach (var code in new[] { 503, 401, 503 }) { handler.Status = code; await Reject(provider); }
      handler.Status = 200;
      values.Add(await provider.IsAvailable());
      handler.Status = 502;
      values.Add(await Create().GetAsync(Key));
      var strict = Create(false);
      await Reject(strict);
      handler.Status = 200;
      handler.Body = new { bad = 1 };
      await Reject(strict);
      var expected = JsonNode.Parse(await Published.Run("doppler.mjs"));
      var observed = JsonSerializer.SerializeToNode(new { values, requests = handler.Requests });
      Assert.True(JsonNode.DeepEquals(expected, observed), $"expected {expected}, got {observed}");
    }
    finally { Environment.SetEnvironmentVariable(Key, previous); }
  }
}
