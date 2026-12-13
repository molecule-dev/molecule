using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class CoinTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(1700000000123); }
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public int Count;
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Count++; Assert.Equal(HttpMethod.Get, req.Method);
      Assert.Equal(row["url"]!.ToString(), req.RequestUri!.OriginalString);
      foreach (var (name, value) in row["headers"]!.AsObject()) Assert.Equal(value!.ToString(), req.Headers.GetValues(name).Single());
      Assert.Equal(row["headers"]!.AsObject().Count, req.Headers.Count());
      var response = new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = JsonContent.Create(row["body"]) };
      if (row["retry"] != null) response.Headers.TryAddWithoutValidation("Retry-After", row["retry"]!.ToString());
      return Task.FromResult(response);
    }
  }
  [Fact]
  public async Task PublishedMarkets()
  {
    var rows = JsonNode.Parse(await Published.Run("coins.mjs"))!.AsArray(); Assert.Equal(200, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row); using var client = new HttpClient(handler);
      var config = row["config"]!;
      var provider = new CoinPrices(client, row["cmc"]!.GetValue<bool>(), config["apiKey"]?.ToString(), config["baseUrl"]?.ToString(), new Clock());
      var args = row["args"]!.AsArray();
      string? Arg(int index) => args.ElementAtOrDefault(index)?.ToString();
      object? result = null;
      var error = await Record.ExceptionAsync(async () =>
      {
        result = row["op"]!.ToString() switch
        {
          "listCoins" => await provider.ListCoins(args.FirstOrDefault()?.Deserialize<JsonElement>()),
          "getPrice" => await provider.GetPrice(Arg(0)!, Arg(1)),
          "getMarketStats" => await provider.GetMarketStats(Arg(0)!, Arg(1)),
          "getHistorical" => await provider.GetHistorical(Arg(0)!, args[1]!.Deserialize<JsonElement>(), Arg(2)),
          "listSupportedSymbols" => await provider.ListSupportedSymbols(),
          _ => throw new NotSupportedException()
        };
      });
      Assert.Equal(1, handler.Count);
      Assert.Equal(row["error"]?["message"]?.ToString(), error?.Message);
      if (error is PriceFeedError feed)
      {
        Assert.Equal(row["error"]!["name"]!.ToString(), feed.Name);
        Assert.Equal(row["error"]!["status"]?.GetValue<int>(), feed.Status);
        Assert.Equal(row["error"]!["code"]?.ToString(), feed.Code);
        Assert.Equal(row["error"]!["retryAfterSeconds"]?.GetValue<double>(), feed.RetryAfterSeconds);
      }
      else if (error != null) Assert.Equal("Error", row["error"]!["name"]!.ToString());
      var actual = JsonSerializer.SerializeToNode(result);
      Assert.True(JsonNode.DeepEquals(row["value"], actual), $"{row["op"]}: expected {row["value"]} got {actual}");
    }
  }
}
