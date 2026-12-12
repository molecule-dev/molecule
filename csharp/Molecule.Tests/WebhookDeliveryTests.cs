using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;

namespace Molecule.Tests;

public class WebhookDeliveryTests
{
  sealed class Handler(JsonArray statuses) : HttpMessageHandler
  {
    public JsonArray Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      int status = Calls.Count < statuses.Count ? statuses[Calls.Count]!.GetValue<int>() : 200;
      var headers = new JsonObject { ["content-type"] = req.Content!.Headers.ContentType!.ToString() };
      foreach (var pair in req.Headers) headers[pair.Key.ToLowerInvariant()] = pair.Value.Single();
      Calls.Add(JsonSerializer.SerializeToNode(new { url = req.RequestUri!.ToString(), method = req.Method.Method, headers, body = await req.Content.ReadAsStringAsync(cancel) }));
      if (status == 0) throw new HttpRequestException("offline");
      return new HttpResponseMessage((HttpStatusCode)status);
    }
  }
  static async Task<string> Error(Func<Task> run) => (await Assert.ThrowsAsync<InvalidOperationException>(run)).Message;
  [Fact]
  public async Task PublishedWebhookDeliveries()
  {
    var rows = JsonNode.Parse(await Published.Run("webhook.mjs"))!.AsArray();
    Assert.Equal(10, rows.Count);
    using var transport = Assert.IsType<SocketsHttpHandler>(WebhookTransport.CreateHandler());
    Assert.False(transport.AllowAutoRedirect);
    Assert.False(transport.UseProxy);
    Assert.NotNull(transport.ConnectCallback);
    using var safe = new HttpClient(transport);
    await Assert.ThrowsAsync<HttpRequestException>(() => safe.GetAsync("http://localhost:80/"));
    foreach (var item in rows)
    {
      var row = item!;
      bool queued = row["queued"]!.GetValue<bool>();
      foreach (var address in row["addresses"]!.AsArray())
      {
        Assert.Equal(address![1]!.GetValue<bool>(), WebhookTransport.IsPrivateAddress(address[0]!.ToString()));
      }
      var handler = new Handler(row["statuses"]!.AsArray());
      using var client = new HttpClient(handler);
      await using var provider = new WebhookDelivery(client, new(Queued: queued, RetryCount: 2, RetryDelay: 5, MaxDelay: 10, Concurrency: 1, SignatureHeader: "x-hmac"));
      var reg = await provider.Register(row["url"]!.ToString(), ["ready", "update"], row["options"]!.Deserialize<JsonElement>());
      var id = reg.GetProperty("id").GetString()!;
      var list = await provider.List();
      var empty = await provider.Dispatch("missing", JsonSerializer.SerializeToElement(new { }));
      var first = await provider.Dispatch("ready", row["payload"]!.Deserialize<JsonElement>());
      var deliveryId = Assert.Single(first).GetProperty("deliveryId").GetString()!;
      async Task<JsonElement[]> Wait(string delivery)
      {
        for (int i = 0; i < 200; i++)
        {
          var results = await provider.GetDeliveryLog(id);
          if (results.Any(d => d.GetProperty("id").GetString() == delivery)) return results;
          await Task.Delay(5);
        }
        throw new TimeoutException();
      }
      var before = await Wait(deliveryId);
      await Task.Delay(10);
      var retry = await provider.Retry(deliveryId);
      var after = await Wait(retry.GetProperty("deliveryId").GetString()!);
      var page = await provider.GetDeliveryLog(id, JsonSerializer.SerializeToElement(new { offset = 1, limit = 1 }));
      await provider.Unregister(id);
      string[] errors = [await Error(() => provider.Retry(deliveryId)), await Error(() => provider.Unregister(id)), await Error(() => provider.Retry("missing"))];
      var last = await provider.List();
      var actual = JsonSerializer.SerializeToNode(new { reg, list, empty, first, before, retry, after, page, errors, last, calls = handler.Calls })!.AsObject();
      var ids = new Dictionary<string, string>();
      void Align(JsonNode? reference, JsonNode? current)
      {
        if (reference is JsonArray array)
        {
          Assert.Equal(array.Count, current!.AsArray().Count);
          for (int i = 0; i < array.Count; i++) Align(array[i], current[i]);
        }
        if (reference is not JsonObject record) return;
        foreach (var key in record.Select(kv => kv.Key).ToArray())
        {
          if (key is "id" or "webhookId" or "deliveryId" or "deliveryKey" or "x-webhook-delivery-id")
          {
            var expected = record[key]!.ToString();
            var value = current![key]!.ToString();
            Assert.True(Guid.TryParse(value, out _));
            if (!ids.ContainsKey(expected)) { Assert.DoesNotContain(value, ids.Values); ids.Add(expected, value); }
            Assert.Equal(ids[expected], value);
            record[key] = value;
          }
          else if (key == "createdAt")
          {
            var timestamp = DateTimeOffset.Parse(current![key]!.ToString());
            Assert.InRange((timestamp - DateTimeOffset.Parse(record[key]!.ToString())).Duration(), TimeSpan.Zero, TimeSpan.FromSeconds(60));
            record[key] = current[key]!.DeepClone();
          }
          else if (key == "duration")
          {
            var duration = current![key]!.GetValue<long>();
            Assert.InRange(duration, 0L, 30000L);
            if (queued && record.ContainsKey("deliveryId")) Assert.Equal(0, duration);
            record[key] = duration;
          }
          else Align(record[key], current![key]);
        }
      }
      foreach (var call in row["calls"]!.AsArray())
      {
        Assert.Equal("manual", call!["redirect"]!.ToString()); call.AsObject().Remove("redirect");
      }
      foreach (var (key, value) in actual)
      {
        if (key == "errors") foreach (var (from, to) in ids) for (int i = 0; i < errors.Length; i++) row[key]![i] = row[key]![i]!.ToString().Replace(from, to, StringComparison.Ordinal);
        Align(row[key], value);
        Assert.True(JsonNode.DeepEquals(row[key], value), $"{rows.IndexOf(row)} {key} expected {row[key]} got {value}");
      }
    }
  }
}
