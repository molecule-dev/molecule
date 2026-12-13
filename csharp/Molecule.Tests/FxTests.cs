using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class FxTests
{
  sealed class TestCache(bool broken) : ICache
  {
    public JsonArray Calls = [];
    readonly Dictionary<string, string> saved = [];
    public Task<T?> GetAsync<T>(string key)
    {
      Calls.Add(new JsonArray("get", key)); if (broken) throw new IOException();
      return Task.FromResult(saved.TryGetValue(key, out var data) ? JsonSerializer.Deserialize<T>(data) : default);
    }
    public Task SetAsync<T>(string key, T value, int ttlSeconds = 0)
    {
      Calls.Add(new JsonArray("set", key, JsonSerializer.SerializeToNode(value), ttlSeconds)); if (broken) throw new IOException();
      saved[key] = JsonSerializer.Serialize(value); return Task.CompletedTask;
    }
    public Task<bool> DeleteAsync(string key) => Task.FromResult(saved.Remove(key));
    public Task<bool> HasAsync(string key) => Task.FromResult(saved.ContainsKey(key));
  }
  sealed class Feed(JsonArray requests) : HttpMessageHandler
  {
    public int Count;
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var expected = requests[Count++]!;
      Assert.Equal(HttpMethod.Get, req.Method);
      Assert.Equal(expected["url"]!.ToString(), req.RequestUri!.OriginalString);
      Assert.Equal(expected["accept"]!.ToString(), req.Headers.Accept.ToString());
      return Task.FromResult(new HttpResponseMessage((HttpStatusCode)expected["status"]!.GetValue<int>()) { Content = new StringContent(expected["body"]!.ToString()) });
    }
  }
  [Fact]
  public async Task PublishedRates()
  {
    var rows = JsonNode.Parse(await Published.Run("fx.mjs"))!.AsArray(); Assert.Equal(14, rows.Count);
    foreach (var row in rows)
    {
      bool ecb = row!["ecb"]!.GetValue<bool>(); string mode = row["mode"]!.ToString();
      var cache = new TestCache(mode == "broken");
      var requests = row["calls"]!.AsArray();
      var handler = new Feed(requests); using var client = new HttpClient(handler);
      var config = row["config"]!;
      var cases = row["cases"]!.AsArray(); Assert.Equal(90, cases.Count);
      foreach (var group in cases.GroupBy(item => item!["run"]!.GetValue<int>()))
      {
        var fx = new FxRates(client, ecb, config["appId"]!.ToString(), config["baseUrl"]!.ToString(), cacheTtlMs: config["cacheTtlMs"]!.GetValue<int>(), cache: mode is "remote" or "broken" ? cache : null);
        foreach (var test in group)
        {
          var args = test!["args"]!;
          var options = test["options"]?.Deserialize<JsonElement>();
          object? result = null;
          var error = await Record.ExceptionAsync(async () =>
          {
            result = test["op"]!.ToString() switch
            {
              "convert" => await fx.Convert(args[0]!.GetValue<double>(), args[1]!.ToString(), args[2]!.ToString(), options),
              "getRate" => await fx.GetRate(args[0]!.ToString(), args[1]!.ToString(), options),
              "getDailyRates" => await fx.GetDailyRates(options),
              "listSupportedCurrencies" => await fx.ListSupportedCurrencies(),
              _ => throw new NotSupportedException()
            };
          });
          Assert.Equal(test["error"]?.ToString(), error?.Message);
          Assert.True(JsonNode.DeepEquals(test["value"], JsonSerializer.SerializeToNode(result)), $"{ecb} {mode} {test} got {result}");
        }
      }
      Assert.Equal(requests.Count, handler.Count);
      Assert.True(JsonNode.DeepEquals(row["cache"], cache.Calls), $"{ecb} {mode} cache mismatch");
    }
  }
}
