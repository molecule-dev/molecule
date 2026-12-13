using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.WebUtilities;
using Molecule.Core;

namespace Molecule.Tests;

public class SmsTests
{
  sealed class Handler(SmsConfig config, JsonArray steps) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var step = steps[Calls.Count]!;
      Assert.Equal("Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes(config.User + ":" + config.Password)), req.Headers.Authorization!.ToString());
      JsonNode? body = null;
      if (req.Content != null)
      {
        var text = await req.Content.ReadAsStringAsync(cancel);
        body = req.Content.Headers.ContentType!.MediaType switch
        {
          "application/json" => JsonNode.Parse(text),
          "application/x-www-form-urlencoded" => JsonSerializer.SerializeToNode(QueryHelpers.ParseQuery(text).ToDictionary(p => p.Key, p => p.Value.Single())),
          _ => throw new InvalidDataException()
        };
      }
      Calls.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.ToString(), method = req.Method.Method, body }));
      return new HttpResponseMessage((HttpStatusCode)step["status"]!.GetValue<int>()) { Content = JsonContent.Create(step["reply"]) };
    }
  }
  [Fact]
  public async Task PublishedMessagesAndReceipts()
  {
    var rows = JsonNode.Parse(await Published.Run("sms.mjs"))!.AsArray();
    Assert.Equal(41, rows.Count);
    foreach (var item in rows)
    {
      var row = item!;
      var config = row["opts"]!.Deserialize<SmsConfig>(JsonSerializerOptions.Web)!;
      var handler = new Handler(config, row["steps"]!.AsArray());
      using var client = new HttpClient(handler);
      SmsClient provider = row["vendor"]!.ToString() == "twilio" ? new TwilioSms(client, config) : new VonageSms(client, config);
      var args = row["args"]!.AsArray();
      var outcome = new JsonObject();
      try
      {
        var value = row["op"]!.ToString() switch
        {
          "send" => await provider.Send(args[0]!.ToString(), args[1]!.ToString(), args.Count > 2 ? args[2]!.Deserialize<JsonElement>() : null),
          "sendBulk" => await provider.SendBulk(args[0]!.Deserialize<JsonElement[]>()!),
          "getStatus" => await provider.GetStatus(args[0]!.ToString()),
          _ => throw new InvalidDataException()
        };
        outcome["value"] = value.Deserialize<JsonNode>();
      }
      catch (Exception e) when (e is InvalidOperationException or HttpRequestException) { outcome["error"] = e.Message; }
      Assert.True(JsonNode.DeepEquals(row["calls"], handler.Calls), $"expected {row["calls"]} got {handler.Calls}");
      Assert.True(JsonNode.DeepEquals(row["outcome"], outcome), $"expected {row["outcome"]} got {outcome}");
    }
  }
}
