using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class BreachTests
{
  private sealed class Fixture : HttpMessageHandler, IBreachCache
  {
    public List<object[]> Calls { get; } = [];
    private readonly Dictionary<string, string> cache = [];
    public Task<string?> Get(string key) { Calls.Add(["get", key]); return Task.FromResult(cache.GetValueOrDefault(key)); }
    public Task Set(string key, string body, int ttlMs) { Calls.Add(["set", key, body, ttlMs]); cache[key] = body; return Task.CompletedTask; }
    public bool Denied;
    public bool Slow;
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      if (Slow) await Task.Delay(Timeout.Infinite, cancel);
      if (Denied) return new(System.Net.HttpStatusCode.TooManyRequests);
      Calls.Add([request.Method.Method, request.RequestUri!.OriginalString, request.Headers.ToDictionary(h => h.Key, h => h.Value.Single())]);
      return new() { Content = new StringContent("bad\r\n" + BreachCheck.Sha1Split("synthetic test").Suffix.ToLowerInvariant() + ":21") };
    }
  }
  [Fact]
  public async Task PublishedRangeProtocol()
  {
    var expected = JsonNode.Parse(await Published.Run("breach.mjs"))!;
    Assert.Equal(4, expected["samples"]!.AsArray().Count);
    foreach (var sample in expected["samples"]!.AsArray())
    {
      var (prefix, suffix) = BreachCheck.Sha1Split(sample![0]!.ToString());
      Assert.Equal(sample[1]!["prefix"]!.ToString(), prefix);
      Assert.Equal(sample[1]!["suffix"]!.ToString(), suffix);
    }
    Assert.Equal(9, expected["counts"]!.AsArray().Count);
    foreach (var pair in expected["counts"]!.AsArray())
      Assert.Equal(pair![1]!.GetValue<double>(), BreachCheck.FindCountForSuffix("bad\r\n123:0\naBC:" + pair[0] + "\nABC:2", "ABC"));
    using var handler = new Fixture();
    using var client = new HttpClient(handler);
    var api = new BreachCheck(client);
    const string input = "synthetic test";
    var options = new BreachOptions(Cache: handler);
    BreachResult[] results = [await api.CheckPassword(input, options), await api.CheckPassword(input, options), await api.CheckPassword(input, new("https://test.invalid///", "custom", false, handler, 235)), await api.CheckPassword("missing")];
    var calls = JsonSerializer.SerializeToNode(handler.Calls);
    Assert.True(JsonNode.DeepEquals(expected["calls"], calls), $"{expected["calls"]} != {calls}");
    Assert.True(JsonNode.DeepEquals(expected["results"], JsonSerializer.SerializeToNode(results, JsonSerializerOptions.Web)));
    handler.Denied = true;
    Assert.Equal(expected["error"]!.ToString(), (await Assert.ThrowsAsync<HttpRequestException>(() => api.CheckPassword(input))).Message);
    handler.Slow = true;
    await Assert.ThrowsAnyAsync<OperationCanceledException>(() => api.CheckPassword(input, new(TimeoutMs: 5)));
  }
}
