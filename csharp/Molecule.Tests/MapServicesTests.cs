using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class MapServicesTests
{
  sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeSeconds(1750000000); }
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Equal(HttpMethod.Get, req.Method);

      Calls.Add(req.RequestUri!.OriginalString);
      return Task.FromResult(new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = JsonContent.Create(row["payload"]) });
    }
  }
  [Fact]
  public async Task PublishedPlaces()
  {
    var rows = JsonNode.Parse(await Published.Run("maps.mjs"))!.AsArray();
    Assert.Equal(210, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row);
      using var client = new HttpClient(handler);
      var provider = new MapServices(client, row["google"]!.GetValue<bool>(), row["config"]!.Deserialize<MapOptions>(JsonSerializerOptions.Web)!, new Clock());
      var outcome = new JsonObject();
      try
      {
        object result = row["op"]!.ToString() switch
        {
          "geocode" => await provider.Geocode("a+b & café"),
          "getTimezone" => await provider.GetTimezone(51.5, 3.1),
          "reverseGeocode" => await provider.ReverseGeocode(51.5, 3.1),
          "autocomplete" => await provider.Autocomplete("a+b & café", row["options"]!.Deserialize<JsonElement>()),
          _ => throw new InvalidOperationException()
        };
        outcome["result"] = JsonSerializer.SerializeToNode(result);
      }
      catch (HttpRequestException error) { outcome["error"] = error.Message; }
      var distance = provider.Distance(JsonSerializer.SerializeToElement(new { lat = 51.5, lng = 3.1 }), JsonSerializer.SerializeToElement(new { lat = 10, lng = -30 }), JsonSerializer.SerializeToElement(row["status"]!.GetValue<int>() == 200 ? "mi" : "km"));
      Assert.Equal(row["distance"]!.GetValue<double>(), distance, 9);
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {handler.Calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} got {outcome}");
    }
  }
}
