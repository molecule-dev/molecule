using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Molecule.Api;
using Molecule.Core;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Tests;

public class LifecycleTests
{
  private sealed class Clock : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(123); }
  [Fact]
  public async Task PublishedHealthProbes()
  {
    var expected = JsonNode.Parse(await Published.Run("probes.mjs"))!.AsArray();
    Assert.Equal(7, expected.Count);
    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseTestServer();
    builder.Services.AddMolecule();
    await using var app = builder.Build();
    var provider = new LifecycleProvider(new Clock());
    app.InstallLifecycle(provider, _ => new Dictionary<string, string> { { "Retry-After", "5" } });
    await app.StartAsync();
    using var client = app.GetTestClient();
    for (var i = 0; i < expected.Count; i++)
    {
      if (i == 2) { provider.MarkReady(); await provider.RunWarmup(); }
      if (i == 4) provider.StartDraining("stop");
      if (i == 6) await provider.RunShutdownHooks();
      var sample = expected[i]!;
      using var response = await client.GetAsync(sample["path"]!.ToString());
      Assert.Equal(sample["code"]!.GetValue<int>(), (int)response.StatusCode);
      foreach (var key in new[] { "cache-control", "connection", "retry-after" })
        Assert.Equal(sample["headers"]![key]?.ToString(), response.Headers.TryGetValues(key, out var values) ? values.Single() : null);
      var body = JsonNode.Parse(await response.Content.ReadAsStringAsync());
      Assert.True(JsonNode.DeepEquals(sample["body"], body), $"{sample} versus {body}");
    }
  }

  [Fact]
  public async Task PublishedLifecycleAndRegistrations()
  {
    var expected = JsonNode.Parse(await Published.Run("lifecycle.mjs"))!.AsArray();
    var p = new ProcessLifecycle(new Bonds([]));
    List<object> result = [p.HasProvider(), Assert.Throws<InvalidOperationException>(p.GetProvider).Message];
    List<string?> trace = [];
    static LifecycleProvider Make() => new(new Clock());
    static Task Fail(string? _) => throw new Exception("offline");
    static Task<CheckResult> Offline() => throw new Exception("offline");
    p.RegisterReadinessCheck(new("cancel", Offline))();
    p.RegisterReadinessCheck(new("db", () => Task.FromResult(new CheckResult())));
    p.RegisterLivenessCheck(new("cache", Offline, Critical: false));
    p.RegisterWarmupStep(new("assets", Fail));
    p.RegisterDrainHook(new("last", reason => { trace.Add(reason); return Task.CompletedTask; }, 10));
    p.RegisterShutdownHook(new("second", Fail, 2));
    p.SetProvider(Make());
    var remove = p.RegisterReadinessCheck(new("disabled", Offline));
    var provider = Make();
    p.SetProvider(provider);
    remove(); remove();
    p.RegisterDrainHook(new("first", Fail));
    p.RegisterShutdownHook(new("first", _ => { trace.Add("shutdown"); return Task.CompletedTask; }));
    p.RegisterWarmupStep(new("config", _ => Task.CompletedTask));
    p.RegisterLivenessCheck(new("optional", () => new TaskCompletionSource<CheckResult>().Task, 2, false));
    result.AddRange([p.HasProvider(), ReferenceEquals(p.GetProvider(), provider), p.IsWarm(), await p.IsReady(), await p.IsLive()]);
    provider.MarkReady();
    result.AddRange([await p.RunWarmup(), p.IsWarm(), await p.IsReady(), await p.IsReady()]);
    var release = p.BeginRequest();
    var done = p.BeginRequest();
    release(); release();
    result.AddRange([p.InFlightRequests(), await provider.WaitForRequestsToDrain(1)]);
    var cancel = p.RegisterReadinessCheck(new("fail", () => Task.FromResult(new CheckResult(false, "unavailable"))));
    result.Add(await p.IsReady());
    cancel();
    result.AddRange([await p.IsReady(), await p.IsReady()]);
    p.StartDraining("restart");
    result.AddRange([p.IsDraining(), await p.IsReady(), await p.RunDrainHooks("drain"), await p.RunDrainHooks("again"), await p.RunShutdownHooks(), await p.RunShutdownHooks("again"), await p.IsLive()]);
    done();
    result.AddRange([await provider.WaitForRequestsToDrain(1), trace]);
    p.ResetRegistrationsForTests();
    p.SetProvider(Make());
    result.Add(await p.IsReady());
    var actual = JsonSerializer.SerializeToNode(result, new JsonSerializerOptions(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull })!.AsArray();
    Assert.Equal(expected.Count, actual.Count);
    for (int i = 0; i < actual.Count; i++) Assert.True(JsonNode.DeepEquals(expected[i], actual[i]), $"{i} expected {expected[i]}, got {actual[i]}");
  }
}
