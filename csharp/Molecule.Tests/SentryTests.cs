using System.Text.Json;
using System.Text.Json.Nodes;
using Molecule.Core;
using Sentry;

namespace Molecule.Tests;

public class SentryTests
{
  [Fact]
  public async Task PublishedContexts()
  {
    var data = JsonNode.Parse(await Published.Run("sentry.mjs"))!;
    var calls = data["calls"]!.AsArray(); Assert.Equal(53, calls.Count);
    var config = new Dictionary<string, string> { { "SENTRY_ENVIRONMENT", "unit" }, { "SENTRY_TRACES_SAMPLE_RATE", ".125" } };
    List<SentryEvent> events = [];
    int init = 0;
    using var provider = new SentryErrors(k => config.GetValueOrDefault(k), null, options =>
    {
      init++;
      var expected = calls[0]![1]!;
      Assert.Equal(expected["environment"]!.ToString(), options.Environment);
      Assert.Equal(expected["tracesSampleRate"]!.GetValue<double>(), options.TracesSampleRate);
      Assert.Equal(expected["dsn"]!.ToString(), options.Dsn);
    }, e => { events.Add(e); return null; });
    JsonArray disabled = [provider.CaptureMessage("ignored"), provider.CaptureException("ignored"), null, await provider.Flush(12)];
    provider.SetUser(new() { ["id"] = "ignored" });
    Assert.True(JsonNode.DeepEquals(data["disabled"], disabled)); Assert.Equal(0, init);
    config["SENTRY_DSN"] = "https://public@example.invalid/1";
    provider.SetUser(data["user"]!.AsObject());
    provider.CaptureMessage("scoped");
    Assert.Equal(calls[1]![1]!["ip_address"]!.ToString(), events.Single().User.IpAddress);
    Assert.Equal(calls[1]![1]!["id"]!.ToString(), events.Single().User.Id);
    events.Clear();
    provider.SetUser(null);
    foreach (var context in data["contexts"]!.AsArray())
    {
      foreach (var level in new string?[] { null, "info", "debug", "warning", "error", "fatal" }) provider.CaptureMessage("hello", level, context?.AsObject());
      provider.CaptureException("boom", context?.AsObject());
    }
    Assert.True(await provider.Flush(calls[^1]![1]!.GetValue<int>()));
    Assert.Equal(1, init); Assert.Equal(49, events.Count);
    for (int i = 0; i < events.Count; i++)
    {
      var expected = calls[i + 3]!; var ctx = expected[2]; var actual = events[i];
      if (expected[0]!.ToString() == "message")
      {
        Assert.Equal(expected[1]!.ToString(), actual.Message!.Formatted);
        Assert.Equal(ctx!["level"]!.ToString(), actual.Level.ToString()!.ToLowerInvariant());
      }
      else Assert.Equal(expected[1]!.ToString(), actual.Exception!.Message);
      Assert.Equal(ctx?["user"]?["id"]?.ToString(), actual.User.Id);
      Assert.Equal(ctx?["user"]?["ip_address"]?.ToString(), actual.User.IpAddress);
      Assert.Equal(ctx?["user"]?["email"]?.ToString(), actual.User.Email);
      Assert.Equal(ctx?["user"]?["username"]?.ToString(), actual.User.Username);
      foreach (var (key, value) in ctx?["tags"]?.AsObject() ?? new JsonObject()) Assert.Equal(value!.ToString(), actual.Tags[key]);
      foreach (var (key, value) in ctx?["extra"]?.AsObject() ?? new JsonObject()) Assert.True(JsonNode.DeepEquals(value, JsonSerializer.SerializeToNode(actual.Extra[key])));
    }
    foreach (var bad in new[] { "", "-1", "1.1", "NaN", "Infinity", "foo" }) Assert.Null(SentryErrors.Rate(bad));
    Assert.Equal(0, SentryErrors.Rate("0")); Assert.Equal(1, SentryErrors.Rate("1"));
  }
}
