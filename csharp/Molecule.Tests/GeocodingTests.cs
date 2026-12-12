using Molecule.Core;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class GeocodingTests
{
  sealed class Handler(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Equal(HttpMethod.Get, req.Method);
      var headers = req.Headers.ToDictionary(h => h.Key, h => h.Value.Single());
      Calls.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.OriginalString, headers }));
      return Task.FromResult(new HttpResponseMessage((HttpStatusCode)row["status"]!.GetValue<int>()) { Content = JsonContent.Create(row["payload"]) });
    }
  }
  [Fact]
  public async Task PublishedPlaces()
  {
    var rows = JsonNode.Parse(await Published.Run("geocoding.mjs"))!.AsArray();
    Assert.Equal(162, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var handler = new Handler(row);
      using var client = new HttpClient(handler);
      var provider = new OpenGeocoding(client, row["photon"]!.GetValue<bool>(), row["config"]!.Deserialize<OpenGeoConfig>(JsonSerializerOptions.Web)!);
      var outcome = new JsonObject();
      try
      {
        var result = row["op"]!.ToString() switch
        {
          "geocode" => await provider.Geocode("a+b & café"),
          "reverseGeocode" => await provider.ReverseGeocode(46.5, -2.7),
          "autocomplete" => await provider.Autocomplete("a+b & café", row["opts"]!.Deserialize<JsonElement>()),
          _ => throw new InvalidOperationException()
        };
        outcome["result"] = JsonSerializer.SerializeToNode(result);
      }
      catch (HttpRequestException error) { outcome["error"] = error.Message; }
      var distance = provider.Distance(JsonSerializer.SerializeToElement(new { lat = 46.5, lng = -2.7 }), JsonSerializer.SerializeToElement(new { lat = -5, lng = 28 }), JsonSerializer.SerializeToElement(row["status"]!.GetValue<int>() == 200 ? "mi" : "km"));
      Assert.Equal(row["distance"]!.GetValue<double>(), distance, 9);
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"{rows.IndexOf(row)} expected {row["calls"]} got {handler.Calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"{rows.IndexOf(row)} expected {row["outcome"]} got {outcome}");
    }
  }
}
