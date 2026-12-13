using Microsoft.Extensions.Configuration;
using Molecule.Core;
using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Tests;

public class OAuthProfileTests
{
  private sealed class Wire(JsonNode row) : HttpMessageHandler
  {
    public JsonArray Requests = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      Assert.Equal(Requests.Count == 0 ? HttpMethod.Post : HttpMethod.Get, req.Method);
      var headers = new JsonObject();
      foreach (var pair in req.Headers) headers[pair.Key.ToLowerInvariant()] = string.Join(", ", pair.Value);
      var observed = new JsonObject { ["url"] = req.RequestUri!.OriginalString, ["options"] = new JsonObject { ["headers"] = headers } };
      if (req.Content != null)
      {
        headers["content-type"] = req.Content.Headers.ContentType!.ToString();
        observed["body"] = await req.Content.ReadAsStringAsync(cancel);
      }
      var payload = row[Requests.Count switch { 0 => "token", 1 => "user", _ => "emails" }]!;
      Requests.Add(observed);
      return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json") };
    }
  }

  private sealed class RecordingAnalytics : IAnalytics
  {
    public JsonArray Events { get; } = [];
    public Task TrackAsync(string name, string userId, IReadOnlyDictionary<string, object> properties, CancellationToken cancel = default)
    {
      Events.Add(new JsonObject
      {
        ["name"] = name,
        ["properties"] = JsonSerializer.SerializeToNode(properties, JsonSerializerOptions.Web)
      });
      return Task.CompletedTask;
    }
  }

  private sealed class RecordingLogger : ILogSink
  {
    public JsonArray Levels { get; } = [];
    public void Write(Severity level, params object?[] args) =>
      Levels.Add(level.ToString().ToLowerInvariant());
  }

  private sealed class StepWire(JsonArray steps, bool stripRelativeHost) : HttpMessageHandler
  {
    public JsonArray Requests { get; } = [];
    private int index;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken cancel)
    {
      var headers = new JsonObject();
      foreach (var pair in req.Headers) headers[pair.Key.ToLowerInvariant()] = string.Join(", ", pair.Value);
      var url = req.RequestUri!.OriginalString;
      if (stripRelativeHost && req.RequestUri.Host == "relative.local") url = req.RequestUri.PathAndQuery;
      var observed = new JsonObject
      {
        ["method"] = req.Method.Method,
        ["url"] = url,
        ["options"] = new JsonObject { ["headers"] = headers }
      };
      if (req.Content != null)
      {
        headers["content-type"] = req.Content.Headers.ContentType!.ToString();
        observed["body"] = await req.Content.ReadAsStringAsync(cancel);
      }
      Requests.Add(observed);

      var step = steps[index++]!.AsObject();
      int status = step["status"]?.GetValue<int>() ?? 200;
      if (step["throwMessage"]?.GetValue<string>() is { } throwMsg)
      {
        throw new HttpRequestException(throwMsg, null, step["status"] != null ? (HttpStatusCode)status : null);
      }
      if (step.TryGetPropertyValue("rawText", out var rawNode) && rawNode != null)
      {
        return new HttpResponseMessage((HttpStatusCode)status)
        {
          Content = new StringContent(rawNode.GetValue<string>(), Encoding.UTF8, "text/plain")
        };
      }
      var bodyJson = step["body"]?.ToJsonString() ?? "";
      return new HttpResponseMessage((HttpStatusCode)status)
      {
        Content = new StringContent(bodyJson, Encoding.UTF8, "application/json")
      };
    }
  }

  private static async Task<string> RunExtendedReference()
  {
    using var node = Process.Start(new ProcessStartInfo("node")
    {
      ArgumentList = { Path.Combine(AppContext.BaseDirectory, "../../../../reference", "oauth-verify.mjs"), "--extended" },
      RedirectStandardOutput = true
    })!;
    var output = await node.StandardOutput.ReadToEndAsync();
    await node.WaitForExitAsync();
    Assert.Equal(0, node.ExitCode);
    return output.Trim();
  }

  [Fact]
  public async Task PublishedProfiles()
  {
    var rows = JsonNode.Parse(await Published.Run("oauth-verify.mjs"))!.AsArray();
    Assert.Equal(112, rows.Count);
    foreach (var entry in rows)
    {
      var row = entry!;
      var name = row["name"]!.ToString();
      var prefix = "OAUTH_" + name.ToUpperInvariant() + "_";
      var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { [prefix + "CLIENT_ID"] = "fixture id", [prefix + "CLIENT_SECRET"] = "test&value" }).Build();
      var wire = new Wire(row);
      using var client = new HttpClient(wire);
      var api = new OAuthProfile(name, config, client);
      var observed = new JsonObject();
      try { observed["result"] = await api.Verify("code+1", "verifier", "https://app.example/callback"); }
      catch (InvalidOperationException e) { observed["error"] = e.Message; }
      Assert.True(JsonNode.DeepEquals(row["outcome"], observed), $"{name} expected {row["outcome"]} got {observed}");
      var requests = row["requests"]!.AsArray();
      foreach (var request in requests)
      {
        var options = request!["options"]!.AsObject();
        Assert.Equal("error", options["redirect"]!.ToString());
        Assert.Equal(15000, options["timeout"]!.GetValue<int>());
        options.Remove("redirect"); options.Remove("timeout");
      }
      Assert.True(JsonNode.DeepEquals(requests, wire.Requests), $"{name} expected {requests} got {wire.Requests}");
    }
  }

  [Fact]
  public async Task PublishedProfileEdgeCases()
  {
    var rows = JsonNode.Parse(await RunExtendedReference())!.AsArray();
    Assert.Equal(149, rows.Count);
    foreach (var entry in rows)
    {
      var row = entry!.AsObject();
      var name = row["name"]!.GetValue<string>();
      var label = row["label"]!.GetValue<string>();
      var cfgDict = row["config"]!.Deserialize<Dictionary<string, string?>>()!;
      var config = new ConfigurationBuilder().AddInMemoryCollection(cfgDict).Build();
      bool isRelativeUserUrl = cfgDict.TryGetValue("OAUTH_TWITTER_USER_URL", out var userUrl) && userUrl != null && userUrl.StartsWith('/');

      var bonds = new Bonds([]);
      var recorder = new RecordingAnalytics();
      bonds.Bond("analytics", recorder);
      var analytics = new AnalyticsApi(bonds);
      analytics.ResetBondFailureThrottleForTests();
      var logger = new RecordingLogger();

      var wire = new StepWire(row["steps"]!.AsArray(), isRelativeUserUrl);
      using var client = new HttpClient(wire);
      if (isRelativeUserUrl) client.BaseAddress = new Uri("https://relative.local");
      var api = new OAuthProfile(name, config, client, analytics, logger);

      var code = row["code"]!.GetValue<string>();
      var verifier = row["verifier"]?.GetValue<string>();
      var redirectUri = row["redirectUri"]?.GetValue<string>();
      bool matchMessage = row["matchMessage"]!.GetValue<bool>();

      var observed = new JsonObject();
      try
      {
        observed["result"] = await api.Verify(code, verifier, redirectUri);
      }
      catch (OAuthHttpException e)
      {
        observed["error"] = e.Message;
        observed["status"] = e.Status;
      }

      var expectedOutcome = row["outcome"]!.AsObject();
      if (matchMessage)
      {
        Assert.True(JsonNode.DeepEquals(expectedOutcome, observed), $"{name}/{label} expected outcome {expectedOutcome} got {observed}");
      }
      else
      {
        Assert.NotNull(observed["error"]);
        Assert.True(JsonNode.DeepEquals(expectedOutcome["status"], observed["status"]), $"{name}/{label} status mismatch");
      }

      var expectedRequests = row["requests"]!.AsArray();
      foreach (var request in expectedRequests)
      {
        var options = request!["options"]!.AsObject();
        Assert.Equal("error", options["redirect"]!.GetValue<string>());
        Assert.Equal(15000, options["timeout"]!.GetValue<int>());
        options.Remove("redirect");
        options.Remove("timeout");
      }
      Assert.True(JsonNode.DeepEquals(expectedRequests, wire.Requests), $"{name}/{label} requests expected {expectedRequests} got {wire.Requests}");
      Assert.True(JsonNode.DeepEquals(row["failures"], recorder.Events), $"{name}/{label} failures expected {row["failures"]} got {recorder.Events}");
      Assert.True(JsonNode.DeepEquals(row["logLevels"], logger.Levels), $"{name}/{label} logs expected {row["logLevels"]} got {logger.Levels}");
    }
  }
}
