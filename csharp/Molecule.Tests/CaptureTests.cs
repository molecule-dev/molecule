using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using Molecule.Core.Delegates;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
namespace Molecule.Tests;

public class CaptureTests
{
  private sealed class Sink : IActivitySink
  {
    public readonly List<ActivityEvent> Events = [];
    public Task RecordAsync(ActivityEvent item) { Events.Add(item); return Task.CompletedTask; }
  }
  private sealed class Transport : ISmsProvider
  {
    public int Calls;
    public Task<JsonElement> Send(string to, string message, JsonElement? options = null)
    {
      Calls++;
      if (to == "two") throw new Exception("Rejected");
      return Task.FromResult(JsonSerializer.SerializeToElement(new { id = to, status = to == "three" ? "failed" : "sent", to }));
    }
    public Task<JsonElement> SendBulk(JsonElement[] messages) => throw new NotSupportedException();
    public Task<JsonElement> GetStatus(string messageId) => throw new NotSupportedException();
  }
  private sealed class Native : INativePush
  {
    public Task<JsonElement> Send(string token, JsonElement payload, JsonElement? options = null) => Task.FromResult(JsonSerializer.SerializeToElement(new { token, payload, options }));
  }
  private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
  private static JsonNode Normalize(string data)
  {
    Dictionary<string, int> ids = [];
    data = Regex.Replace(data, @"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", match =>
    {
      ids.TryAdd(match.Value, ids.Count);
      return "uuid-" + ids[match.Value];
    });
    return JsonNode.Parse(Regex.Replace(data, @"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", "date"))!;
  }
  [Fact]
  public async Task PublishedCaptureProviders()
  {
    var raw = await Published.Run("captures.mjs");
    var input = JsonSerializer.Deserialize<JsonElement>(raw);
    var sub = input.GetProperty("sub");
    var options = input.GetProperty("options");
    var payload = input.GetProperty("payload");
    var messages = input.GetProperty("messages").Deserialize<JsonElement[]>()!;
    using var services = new ServiceCollection().AddMolecule().BuildServiceProvider();
    var activity = services.GetRequiredService<Activity>();
    var sink = new Sink();
    activity.SetSink(sink);
    var sms = new SmsCapture(activity);
    var webhook = new WebhookCapture(activity);
    var channel = new ChannelCapture(activity);
    var push = services.GetRequiredService<PushNotifications>();
    List<object?> results = [await sms.Send("single", "hello"), await sms.SendBulk(messages), await sms.GetStatus("test"), await new SmsCapture(activity, new Transport()).SendBulk(messages)];
    results.AddRange([await webhook.Register("https://test.example", ["task"]), await webhook.Dispatch("task", payload), await webhook.List(), await webhook.GetDeliveryLog("a"), await webhook.Retry("b")]);
    await webhook.Unregister("a");
    results.AddRange([channel.Name, channel.ListSupportedFeatures(), channel.VerifyWebhookSignature(new Dictionary<string, string>(), ReadOnlyMemory<byte>.Empty), channel.ParseInbound(payload), await channel.SendMessage(JsonSerializer.SerializeToElement(new { id = "c" }), JsonSerializer.SerializeToElement(new { text = "hello" }))]);
    results.Add(push.HasProvider());
    results.Add(Assert.Throws<InvalidOperationException>(() => push.RequireProvider()).Message);
    push.SetProvider(new PushCapture(activity, publicKey: () => null));
    push.Configure();
    results.AddRange([push.HasProvider(), push.GetPublicKey(), await push.FetchPublicKey(), await push.Send(sub, payload, options), await push.SendMany([sub, sub], payload)]);
    results.Add(Assert.Throws<InvalidOperationException>(() => push.GenerateVapidKeys()).Message);
    push.SetNativeProvider("fcm", new Native());
    var targets = input.GetProperty("targets").Deserialize<JsonElement[]>()!;
    var device = (await push.SendToDevices(targets, payload, options)).Select(v => new { v.Platform, v.Result, error = v.Error?.Message }).ToArray();
    Assert.Equal(40, device.Length);
    Assert.Equal(15, sink.Events.Count);
    var actual = Normalize(JsonSerializer.Serialize(new { results, events = sink.Events, device }, Options));
    var expected = Normalize(raw);
    foreach (var key in new[] { "results", "events", "device" })
    {
      var list = expected[key]!.AsArray();
      Assert.Equal(list.Count, actual[key]!.AsArray().Count);
      for (int i = 0; i < list.Count; i++) Assert.True(JsonNode.DeepEquals(list[i], actual[key]![i]), $"{key} {i}: expected {list[i]}, observed {actual[key]![i]}");
    }
  }
  private sealed class SinkHttp : HttpMessageHandler
  {
    public List<JsonNode?> Events = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Events.Add(JsonNode.Parse(await req.Content!.ReadAsStringAsync(cancel)));
      return new(System.Net.HttpStatusCode.NoContent);
    }
  }
  [Fact]
  public async Task PublishedActivitySetup()
  {
    var expected = Normalize(await Published.Run("activity-setup.mjs")).AsArray();
    List<object> rows = [];
    foreach (var mode in new[] { "unset", "intercept", "tee" })
    {
      var sink = new SinkHttp();
      var registrations = new ServiceCollection().AddMolecule();
      registrations.AddHttpClient("molecule-http-manual").ConfigurePrimaryHttpMessageHandler(() => sink);
      using var services = registrations.BuildServiceProvider();
      var activity = services.GetRequiredService<Activity>();
      var bonds = services.GetRequiredService<Bonds>();
      var transport = new Transport();
      Dictionary<string, object> originals = new()
      {
        ["sms"] = transport,
        ["webhook"] = new WebhookCapture(activity),
        ["channel"] = new ChannelCapture(activity),
        ["email"] = new EmailCapture(activity, bonds)
      };
      foreach (var (key, provider) in originals) bonds.Bond(key, provider);
      services.GetRequiredService<ActivityCapture>().Setup(key => key switch { "MOLECULE_ACTIVITY_URL" when mode != "unset" => "https://invalid.example", "MOLECULE_ACTIVITY_MODE" => mode, _ => null });
      var result = await bonds.Require<ISmsProvider>("sms").Send("single", "hello");
      var wrapped = originals.Select(pair => bonds.Get<object>(pair.Key) != pair.Value).ToArray();
      rows.Add(new { mode, wrapped, hasSink = activity.HasSink(), calls = transport.Calls, result, posted = sink.Events, absent = !bonds.IsBonded("push-notifications") });
    }
    var actual = Normalize(JsonSerializer.Serialize(rows, Options));
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, observed {actual}");
  }
}
