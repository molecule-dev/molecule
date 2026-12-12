using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class EquityTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(1700000000123); }
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public int Count;
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var call = row["calls"]![Count++]!;
      Assert.Equal(HttpMethod.Get, req.Method);
      Assert.Equal(call["url"]!.ToString(), req.RequestUri!.OriginalString);
      Assert.Equal(call["accept"]!.ToString(), req.Headers.Accept.ToString());
      if (row["mode"]!.ToString() == "offline") throw new HttpRequestException("offline");
      var response = new HttpResponseMessage((HttpStatusCode)call["status"]!.GetValue<int>()) { Content = JsonContent.Create(call["body"]) };
      response.Headers.TryAddWithoutValidation("Retry-After", "1.4");
      return Task.FromResult(response);
    }
  }
  [Fact]
  public async Task PublishedMarkets()
  {
    var rows = JsonNode.Parse(await Published.Run("equities.mjs"))!.AsArray(); Assert.Equal(420, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row); using var client = new HttpClient(handler);
      var config = row["config"]!;
      var provider = new EquityPrices(client, row["kind"]!.ToString(), config["apiKey"]?.ToString(), config["baseUrl"]?.ToString(), new Clock());
      var args = row["args"]!.AsArray();
      JsonElement Arg(int n) => args[n]!.Deserialize<JsonElement>();
      object? result = null;
      var error = await Record.ExceptionAsync(async () =>
      {
        result = row["op"]!.ToString() switch
        {
          "getQuote" => await provider.GetQuote(Arg(0)),
          "getFundamentals" => await provider.GetFundamentals(Arg(0)),
          "getHistorical" => await provider.GetHistorical(Arg(0), Arg(1)),
          "searchSymbol" => await provider.SearchSymbol(args[0]!.ToString()),
          "listSupportedExchanges" => await provider.ListSupportedExchanges(),
          _ => throw new NotSupportedException()
        };
      });
      Assert.Equal(row["calls"]!.AsArray().Count, handler.Count);
      Assert.Equal(row["error"]?["message"]?.ToString(), error?.Message);
      if (error != null)
      {
        var feed = Assert.IsType<EquityError>(error);
        Assert.DoesNotContain("demo", feed.Message);
        Assert.Equal(row["error"]!["code"]!.ToString(), feed.Code);
        Assert.Equal(row["error"]!["retryAfterSeconds"]?.GetValue<double>(), feed.RetryAfterSeconds);
      }
      var actual = JsonSerializer.SerializeToNode(result);
      Assert.True(JsonNode.DeepEquals(row["value"], actual), $"{row["kind"]} {row["op"]}: expected {row["value"]} got {actual}");
    }
  }
}
