using Microsoft.Extensions.Configuration;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class AnalyticsVendorTests
{
  private sealed class Capture : HttpMessageHandler
  {
    internal List<(Uri Url, JsonNode Payload)> Calls = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
      Calls.Add((request.RequestUri!, JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancel))!));
      return new();
    }
  }
  [Fact]
  public async Task PublishedEventProperties()
  {
    var expected = JsonNode.Parse(await Published.Run("analytics-vendors.mjs"))!;
    var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
      ["POSTHOG_API_KEY"] = "fixture",
      ["POSTHOG_HOST"] = "https://local.invalid",
      ["POSTHOG_GROUP_TYPE"] = "team",
      ["MIXPANEL_TOKEN"] = "fixture",
      ["MIXPANEL_HOST"] = "local.invalid",
      ["MIXPANEL_GROUP_TYPE"] = "team"
    }).Build();
    foreach (bool ph in new[] { true, false })
    {
      using var capture = new Capture();
      using var client = new HttpClient(capture);
      IAnalytics api = ph ? new PostHog(client, config) : new Mixpanel(client, config);
      await api.Identify(new("abc", "a@example.invalid", "Alice", new Dictionary<string, object> { { "tier", 1 } }));
      await api.Track(new("test", new Dictionary<string, object> { { "x", true } }, DateTimeOffset.FromUnixTimeMilliseconds(1234567890123), AnonymousId: "anon"));
      await api.Track(new("test2", new Dictionary<string, object> { { "x", false } }, UserId: "abc", AnonymousId: "ignore"));
      await api.Track(new("empty"));
      await api.Page(new(null, "anon", "home", "test", "https://example.invalid/", "/", "source", new Dictionary<string, object> { { "page_name", "custom" } }));
      await api.Group("org", new Dictionary<string, object> { { "plan", "free" } });
      await api.Group("none");
      await api.Reset(); await api.Flush();
      var calls = expected[ph ? "posthog" : "mixpanel"]!.AsArray();
      Assert.Equal(7, capture.Calls.Count);
      Assert.Equal(ph ? 9 : 8, calls.Count);
      for (int i = 0; i < 7; i++)
      {
        var (url, payload) = capture.Calls[i];
        Assert.Equal(calls[0]![2]!["host"]!.ToString(), url.Host);
        Assert.Equal("https", url.Scheme);
        var call = calls[i + 1]!;
        static void Same(JsonNode? a, JsonNode? b) => Assert.True(JsonNode.DeepEquals(a, b), $"{a} versus {b}");
        if (ph)
        {
          Assert.Equal("/capture/", url.AbsolutePath);
          Same(calls[0]![1], payload["api_key"]);
          var args = call[1]!;
          var fields = payload["properties"];
          if (i >= 5)
          {
            Assert.Equal("$groupidentify", payload["event"]!.ToString());
            Same(args["groupType"], fields!["$group_type"]);
            Same(args["groupKey"], fields["$group_key"]);
            Same(args["properties"], fields["$group_set"]);
          }
          else
          {
            Same(args["distinctId"], payload["distinct_id"]);
            Same(args["timestamp"], payload["timestamp"]);
            if (i == 0)
            {
              Assert.Equal("$identify", payload["event"]!.ToString());
              Same(args["properties"], fields!["$set"]);
            }
            else
            {
              Same(args["event"], payload["event"]);
              Same(args["properties"], fields);
            }
          }
        }
        else
        {
          var item = Assert.Single(payload.AsArray())!;
          if (i == 0)
          {
            Assert.Equal("/engage", url.AbsolutePath);
            Same(calls[0]![1], item["$token"]);
            Same(call[1], item["$distinct_id"]); Same(call[2], item["$set"]);
          }
          else if (i >= 5)
          {
            Assert.Equal("/groups", url.AbsolutePath);
            Same(calls[0]![1], item["$token"]);
            Same(call[1], item["$group_key"]); Same(call[2], item["$group_id"]); Same(call[3], item["$set"]);
          }
          else
          {
            Assert.Equal("/track", url.AbsolutePath);
            Same(call[1], item["event"]);
            var props = item["properties"]!.AsObject();
            Same(calls[0]![1], props["token"]);
            props.Remove("token");
            Same(call[2], props);
          }
        }
      }
      if (!ph)
      {
        await new Mixpanel(client, new ConfigurationBuilder().Build()).Track(new("no"));
        Assert.Equal(7, capture.Calls.Count);
      }
    }
  }
}
