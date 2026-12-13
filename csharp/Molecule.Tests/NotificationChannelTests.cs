using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Tests;

public class NotificationChannelTests
{
  private sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.UnixEpoch; }
  private sealed class Capture : HttpMessageHandler
  {
    internal int Status = 200;
    internal List<object> Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      var headers = new Dictionary<string, string> { { "Content-Type", request.Content!.Headers.ContentType!.ToString() } };
      if (request.Headers.TryGetValues("X-Signature-256", out var values)) headers.Add("X-Signature-256", values.Single());
      Calls.Add(new { target = request.RequestUri!.OriginalString, method = request.Method.Method, headers, body = await request.Content.ReadAsStringAsync() });
      if (Status == -1) throw new HttpRequestException("offline");
      if (Status == -2) await Task.Delay(Timeout.Infinite, cancel);
      return new((System.Net.HttpStatusCode)Status);
    }
  }
  [Fact]
  public async Task PublishedMessagesAndSignatures()
  {
    var expected = JsonNode.Parse(await Published.Run("notification-channels.mjs"));
    var input = new Notification("Hello & <世界>", "line\n\"test\"", new Dictionary<string, object> { { "id", 5 } });
    List<object> results = [];
    foreach (bool slack in new[] { false, true })
    {
      using var capture = new Capture();
      using var http = new HttpClient(capture);
      INotificationsProvider Create(string? url, string? secret = null) => slack ? new SlackNotifications(http, url, 100) : new WebhookNotifications(http, url, secret, 100, new Clock());
      const string url = "https://example.invalid/incoming";
      var provider = Create(url, "fixture");
      List<NotificationResult> outcomes = [await Create(null).Send(input), await Create(url).Send(new("a", "b"))];
      foreach (int status in new[] { 201, 204, 400, 503, -1, -2 })
      {
        capture.Status = status;
        outcomes.Add(await provider.Send(input));
      }
      Assert.Equal(7, capture.Calls.Count);
      results.Add(new { provider.Name, capture.Calls, outcomes });
    }
    var actual = JsonSerializer.SerializeToNode(results, new JsonSerializerOptions(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull });
    Assert.True(JsonNode.DeepEquals(expected, actual), $"expected {expected}, got {actual}");
  }
}
