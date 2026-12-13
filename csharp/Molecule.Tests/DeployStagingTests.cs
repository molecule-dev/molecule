using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class DeployStagingTests
{
  private static async Task<(WebApplication App, string Url)> StartStubAsync(Func<HttpContext, (int Status, string Body)> handler)
  {
    var builder = WebApplication.CreateSlimBuilder();
    builder.Logging.ClearProviders();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();
    app.Run(async ctx =>
    {
      var (status, body) = handler(ctx);
      ctx.Response.StatusCode = status;
      ctx.Response.ContentType = "application/json";
      if (!string.IsNullOrEmpty(body)) await ctx.Response.WriteAsync(body);
    });
    await app.StartAsync();
    return (app, app.Urls.First());
  }

  [Fact]
  public async Task DefaultDeployRolloutMatchesPublishedContract()
  {
    var expected = await Published.RunJson("deploy-staging.mjs", "{\"mode\":\"rollout-default\"}");
    var provider = new DefaultDeployRolloutProvider();

    Assert.Equal(DefaultDeployRolloutProvider.DefaultRolloutDrainMs, expected["constants"]!["drain"]!.GetValue<int>());
    Assert.Equal(DefaultDeployRolloutProvider.DefaultRolloutReadinessTimeoutMs, expected["constants"]!["readiness"]!.GetValue<int>());
    Assert.Equal(DefaultDeployRolloutProvider.DefaultSoakProbeMs, expected["constants"]!["soakProbe"]!.GetValue<int>());
    Assert.Equal(DefaultDeployRolloutProvider.DefaultMinHealthy, expected["constants"]!["minHealthy"]!.GetValue<int>());
    Assert.Equal(expected["constants"]!["providerName"]!.GetValue<string>(), provider.Name);

    static JsonNode PolicyJson(ResolvedRolloutPolicy p) => JsonSerializer.SerializeToNode(p, JsonSerializerOptions.Web)!;
    Assert.True(JsonNode.DeepEquals(expected["policies"]!["defaults"], PolicyJson(DefaultDeployRolloutProvider.ResolveRolloutPolicy(null, 3))));
    Assert.True(JsonNode.DeepEquals(expected["policies"]!["maxUnavail"], PolicyJson(DefaultDeployRolloutProvider.ResolveRolloutPolicy(new(MaxUnavailable: 1, SoakMs: 3000), 4))));
    Assert.True(JsonNode.DeepEquals(expected["policies"]!["explicit"], PolicyJson(DefaultDeployRolloutProvider.ResolveRolloutPolicy(new(Replicas: 2, MinHealthy: 2, DrainMs: 5000, Rollback: "none", Resume: false), 3))));

    Assert.Null(DefaultDeployRolloutProvider.DescribeRolloutResult(0, 1));
    Assert.Equal(expected["descriptions"]!["twoOne"]!.GetValue<string>(), DefaultDeployRolloutProvider.DescribeRolloutResult(1, 2));
    Assert.Equal(expected["descriptions"]!["threeTwo"]!.GetValue<string>(), DefaultDeployRolloutProvider.DescribeRolloutResult(2, 3));

    long clock = 1000;
    var events = new List<string>();
    var probeCalls = 0;
    var gtsHappy = await provider.RunGrowThenShrinkAsync(new RolloutOptions<BasicRolloutInstance>(
      Provider: new DelegateInstanceProvider<BasicRolloutInstance>(
        name: "fake",
        create: i => { events.Add($"create:{i}"); return Task.FromResult(new BasicRolloutInstance($"new-{i + 1}")); },
        waitReady: (inst, _) => { events.Add($"ready:{inst.Id}"); return Task.FromResult(true); },
        join: inst => { events.Add($"join:{inst.Id}"); return Task.CompletedTask; },
        leave: inst => { events.Add($"leave:{inst.Id}"); return Task.CompletedTask; },
        drain: (inst, ms) =>
        {
          events.Add($"drain:{inst.Id}:{ms}");
          if (inst.Id == "old-1") throw new InvalidOperationException("drain timeout");
          return Task.CompletedTask;
        },
        destroy: inst => { events.Add($"destroy:{inst.Id}"); return Task.CompletedTask; },
        isServing: inst =>
        {
          probeCalls++;
          if (inst.Id == "new-1" && probeCalls == 2) return Task.FromResult(false);
          return Task.FromResult(true);
        }),
      Current: [new BasicRolloutInstance("old-1"), new BasicRolloutInstance("old-2")],
      PrimaryServing: true,
      Policy: new(Replicas: 3, MinHealthy: 2, SoakMs: 2000, SoakProbeMs: 1000, SoakGraceMs: 10000, DrainMs: 500),
      Now: () => clock,
      Sleep: ms => { clock += ms; return Task.CompletedTask; },
      Log: line => { events.Add($"log:{line}"); return Task.CompletedTask; }));

    Assert.Equal(expected["gtsHappy"]!["status"]!.GetValue<string>(), gtsHappy.Status);
    Assert.True(JsonNode.DeepEquals(expected["gtsHappy"]!["created"], JsonSerializer.SerializeToNode(gtsHappy.Created.Select(x => x.Id).ToArray())));
    Assert.True(JsonNode.DeepEquals(expected["gtsHappy"]!["upstreams"], JsonSerializer.SerializeToNode(gtsHappy.Upstreams.Select(x => x.Id).ToArray())));
    Assert.True(JsonNode.DeepEquals(expected["gtsHappy"]!["retired"], JsonSerializer.SerializeToNode(gtsHappy.Retired.Select(x => x.Id).ToArray())));
    Assert.True(JsonNode.DeepEquals(expected["gtsHappy"]!["failureSteps"], JsonSerializer.SerializeToNode(gtsHappy.Failures.Select(f => $"{f.Instance.Id}:{f.Step}:{f.Error.Message}").ToArray())));
    Assert.True(JsonNode.DeepEquals(expected["gtsHappy"]!["events"], JsonSerializer.SerializeToNode(events)));

    var gtsResume = await provider.RunGrowThenShrinkAsync(new RolloutOptions<BasicRolloutInstance>(
      Provider: new DelegateInstanceProvider<BasicRolloutInstance>(
        name: "fake",
        create: _ => throw new InvalidOperationException("should not create"),
        waitReady: (_, _) => Task.FromResult(true),
        join: _ => Task.CompletedTask,
        leave: _ => Task.CompletedTask,
        drain: (_, _) => Task.CompletedTask,
        destroy: _ => Task.CompletedTask,
        isServing: _ => Task.FromResult(true),
        list: () => Task.FromResult(new[] { new BasicRolloutInstance("cur-1"), new BasicRolloutInstance("cur-2") })),
      Current: [new BasicRolloutInstance("old-1")],
      Policy: new(Replicas: 2, Resume: true)));
    Assert.Equal(expected["gtsResume"]!["status"]!.GetValue<string>(), gtsResume.Status);
    Assert.True(JsonNode.DeepEquals(expected["gtsResume"]!["upstreams"], JsonSerializer.SerializeToNode(gtsResume.Upstreams.Select(x => x.Id).ToArray())));

    var abortEvents = new List<string>();
    var abortEx = await Assert.ThrowsAsync<RolloutAbortedException>(() => provider.RunGrowThenShrinkAsync(new RolloutOptions<BasicRolloutInstance>(
      Provider: new DelegateInstanceProvider<BasicRolloutInstance>(
        name: "fake",
        create: i => { abortEvents.Add($"create:{i}"); return Task.FromResult(new BasicRolloutInstance($"new-{i + 1}")); },
        waitReady: (inst, _) => { abortEvents.Add($"ready:{inst.Id}"); return Task.FromResult(inst.Id == "new-1"); },
        join: inst => { abortEvents.Add($"join:{inst.Id}"); return Task.CompletedTask; },
        leave: inst => { abortEvents.Add($"leave:{inst.Id}"); return Task.CompletedTask; },
        drain: (_, _) => Task.CompletedTask,
        destroy: inst => { abortEvents.Add($"destroy:{inst.Id}"); return Task.CompletedTask; }),
      Current: [new BasicRolloutInstance("old-1")],
      Policy: new(Replicas: 3))));
    Assert.Equal(expected["gtsAbort"]!["message"]!.GetValue<string>(), abortEx.Message);
    Assert.Equal(expected["gtsAbort"]!["errorKey"]!.GetValue<string>(), abortEx.ErrorKey);
    Assert.Equal(expected["gtsAbort"]!["role"]!.GetValue<string>(), abortEx.Role);
    Assert.True(JsonNode.DeepEquals(expected["gtsAbort"]!["rolledBack"], JsonSerializer.SerializeToNode(abortEx.RolledBack)));
    Assert.True(JsonNode.DeepEquals(expected["abortEvents"], JsonSerializer.SerializeToNode(abortEvents)));

    var capEx = await Assert.ThrowsAsync<RolloutAbortedException>(() => provider.RunGrowThenShrinkAsync(new RolloutOptions<BasicRolloutInstance>(
      Provider: new DelegateInstanceProvider<BasicRolloutInstance>(
        name: "fake",
        create: i => Task.FromResult(new BasicRolloutInstance($"c-{i}")),
        waitReady: (_, _) => Task.FromResult(true),
        join: _ => Task.CompletedTask,
        leave: _ => Task.CompletedTask,
        drain: (_, _) => Task.CompletedTask,
        destroy: _ => Task.CompletedTask),
      Current: [new BasicRolloutInstance("old-1")],
      PrimaryServing: false,
      Policy: new(Replicas: 2, MinHealthy: 2))));
    Assert.Equal(expected["gtsCapRefusal"]!["message"]!.GetValue<string>(), capEx.Message);
    Assert.Equal(expected["gtsCapRefusal"]!["role"]!.GetValue<string>(), capEx.Role);

    var ipApplied = await provider.RunInPlaceAsync(new InPlaceRolloutOptions<BasicRolloutInstance>(
      Machines: [new BasicRolloutInstance("m1"), new BasicRolloutInstance("m2")],
      ProbeServing: _ => Task.FromResult(true),
      Apply: _ => Task.CompletedTask,
      Rollback: _ => Task.CompletedTask));
    Assert.True(JsonNode.DeepEquals(expected["ipApplied"]!["applied"], JsonSerializer.SerializeToNode(ipApplied.Applied)));

    var ipRollbackOrder = new List<string>();
    var ipAbortEx = await Assert.ThrowsAsync<RolloutAbortedException>(() => provider.RunInPlaceAsync(new InPlaceRolloutOptions<BasicRolloutInstance>(
      Machines: [new BasicRolloutInstance("m1"), new BasicRolloutInstance("m2")],
      ProbeServing: _ => Task.FromResult(true),
      Apply: m => m.Id == "m2" ? throw new InvalidOperationException("boom") : Task.CompletedTask,
      Rollback: m => { ipRollbackOrder.Add(m.Id); return Task.CompletedTask; })));
    Assert.Equal(expected["ipAbort"]!["message"]!.GetValue<string>(), ipAbortEx.Message);
    Assert.Equal(expected["ipAbort"]!["role"]!.GetValue<string>(), ipAbortEx.Role);
    Assert.Equal(expected["ipAbort"]!["failed"]!.GetValue<string>(), ipAbortEx.Failed);
    Assert.True(JsonNode.DeepEquals(expected["ipRollbackOrder"], JsonSerializer.SerializeToNode(ipRollbackOrder)));

    var ipCapEx = await Assert.ThrowsAsync<RolloutAbortedException>(() => provider.RunInPlaceAsync(new InPlaceRolloutOptions<BasicRolloutInstance>(
      Machines: [new BasicRolloutInstance("m1"), new BasicRolloutInstance("m2")],
      ProbeServing: _ => Task.FromResult(false),
      Apply: _ => Task.CompletedTask,
      Rollback: _ => Task.CompletedTask)));
    Assert.Equal(expected["ipCapRefusal"]!["message"]!.GetValue<string>(), ipCapEx.Message);

    var ipMissingEx = await Assert.ThrowsAsync<InvalidOperationException>(() => provider.RunInPlaceAsync(new InPlaceRolloutOptions<BasicRolloutInstance>(Machines: [])));
    Assert.Equal(expected["ipMissing"]!["message"]!.GetValue<string>(), ipMissingEx.Message);

    var ipDupEx = await Assert.ThrowsAsync<InvalidOperationException>(() => provider.RunInPlaceAsync(new InPlaceRolloutOptions<BasicRolloutInstance>(
      Machines: [new BasicRolloutInstance("m1"), new BasicRolloutInstance("m1")],
      ProbeServing: _ => Task.FromResult(true),
      Apply: _ => Task.CompletedTask,
      Rollback: _ => Task.CompletedTask)));
    Assert.Equal(expected["ipDup"]!["message"]!.GetValue<string>(), ipDupEx.Message);
  }

  [Fact]
  public async Task FlyDeployRolloutMatchesPublishedContract()
  {
    var expected = await Published.RunJson("deploy-staging.mjs", "{\"mode\":\"rollout-fly\"}");

    Assert.Equal(expected["durations"]!["empty"]!.GetValue<long>(), FlyDeployRollout.ParseFlyDurationMs(""));
    Assert.Equal(expected["durations"]!["spaced"]!.GetValue<long>(), FlyDeployRollout.ParseFlyDurationMs(" 5s"));
    Assert.Equal(expected["durations"]!["ms"]!.GetValue<long>(), FlyDeployRollout.ParseFlyDurationMs("500ms"));
    Assert.Equal(expected["durations"]!["combo"]!.GetValue<long>(), FlyDeployRollout.ParseFlyDurationMs("1h2m3s4ms"));
    Assert.Equal(expected["durations"]!["bad"]!.GetValue<long>(), FlyDeployRollout.ParseFlyDurationMs("5d"));

    var rawList = JsonSerializer.Serialize(new object[]
    {
      new
      {
        id = "0123456789abcd",
        state = "started",
        instance_id = "ver-1",
        config = new { image = "registry.fly.io/app:v1", services = new[] { new { checks = new[] { new { grace_period = "10s" }, new { grace_period = "1m5s" } } } } },
      },
      new
      {
        id = "fedcba98765432",
        state = "started",
        version = "ver-2",
        image_ref = new { registry = "registry.fly.io", repository = "app", tag = "v1" },
        config = new { services = new[] { new { checks = new[] { new { grace_period = "500ms" } } } } },
      },
    });
    var parsed = FlyDeployRollout.ParseFlyMachineList(rawList);
    Assert.Equal(2, parsed.Length);
    Assert.Equal(expected["parsed"]![0]!["imageRef"]!.GetValue<string>(), parsed[0].ImageRef);
    Assert.Equal(expected["parsed"]![0]!["gracePeriodMs"]!.GetValue<long>(), parsed[0].GracePeriodMs);
    Assert.Equal(expected["parsed"]![1]!["imageRef"]!.GetValue<string>(), parsed[1].ImageRef);
    Assert.Equal(expected["parsed"]![1]!["version"]!.GetValue<string>(), parsed[1].Version);
    Assert.Equal(expected["parsed"]![1]!["gracePeriodMs"]!.GetValue<long>(), parsed[1].GracePeriodMs);

    var digestParsed = FlyDeployRollout.ParseFlyMachineList(
      "[{\"id\":\"0123456789abcd\",\"state\":\"started\",\"instance_id\":\"v1\",\"image_ref\":{\"registry\":\"r.io\",\"repository\":\"a\",\"digest\":\"sha256:abc\"}}]");
    Assert.Equal(expected["digestImageRef"]!.GetValue<string>(), digestParsed[0].ImageRef);

    var homo = FlyDeployRollout.AssertHomogeneousFlyMachines(parsed, "demo-app");
    Assert.Equal(expected["homoOk"]!["imageRef"]!.GetValue<string>(), homo.ImageRef);
    Assert.True(JsonNode.DeepEquals(expected["homoOk"]!["ids"], JsonSerializer.SerializeToNode(homo.Ids)));
    Assert.True(JsonNode.DeepEquals(expected["homoOk"]!["machineVersions"], JsonSerializer.SerializeToNode(homo.MachineVersions)));

    Assert.Equal(expected["homoEmpty"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => FlyDeployRollout.AssertHomogeneousFlyMachines([], "demo-app")).Message);
    Assert.Equal(expected["homoStopped"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => FlyDeployRollout.AssertHomogeneousFlyMachines([parsed[0] with { State = "stopped" }], "demo-app")).Message);
    Assert.Equal(expected["homoMixed"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => FlyDeployRollout.AssertHomogeneousFlyMachines([parsed[0], parsed[1] with { ImageRef = "registry.fly.io/app:v2" }], "demo-app")).Message);
    Assert.Equal(expected["homoBadId"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => FlyDeployRollout.AssertHomogeneousFlyMachines([parsed[0] with { Id = "bad-id" }], "demo-app")).Message);
    Assert.Equal(expected["badJson"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => FlyDeployRollout.ParseFlyMachineList("{not-json")).Message);
    Assert.Equal(expected["notArray"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => FlyDeployRollout.ParseFlyMachineList("{}")).Message);

    var cmds = new List<string[]>();
    var pollTurn = 0;
    FlyCommandRunner runner = args =>
    {
      cmds.Add(args);
      if (args[1] == "list")
      {
        pollTurn++;
        var st = pollTurn == 1 ? "stopped" : "started";
        return Task.FromResult(new FlyCommandResult(0, $"[{{\"id\":\"0123456789abcd\",\"state\":\"{st}\",\"instance_id\":\"v1\",\"config\":{{\"image\":\"img:1\"}}}}]"));
      }
      return Task.FromResult(new FlyCommandResult(0, ""));
    };
    Assert.Equal(expected["restarted"]!.GetValue<bool>(), await FlyDeployRollout.RestartFlyMachineAsync("my-app", "0123456789abcd", runner, 5000, 1));
    Assert.True(JsonNode.DeepEquals(expected["cmds"], JsonSerializer.SerializeToNode(cmds)));

    var badAppEx = await Assert.ThrowsAsync<InvalidOperationException>(() => FlyDeployRollout.ListFlyMachinesAsync("Bad App!", runner));
    Assert.Equal(expected["badAppErr"]!["message"]!.GetValue<string>(), badAppEx.Message);

    var inPlaceProv = FlyDeployRollout.CreateFlyInPlaceProvider(new FlyInPlaceOptions("my-app", _ => Task.FromResult(true), runner));
    Assert.Equal(expected["inPlaceName"]!.GetValue<string>(), inPlaceProv.Name);
    var noRestoreEx = await Assert.ThrowsAsync<InvalidOperationException>(() => inPlaceProv.RestoreAsync(parsed[0]));
    Assert.Equal(expected["noRestoreErr"]!["message"]!.GetValue<string>(), noRestoreEx.Message);

    var gtsCmds = new List<string[]>();
    FlyCommandRunner gtsRunner = args =>
    {
      gtsCmds.Add(args);
      if (args[1] == "list")
        return Task.FromResult(new FlyCommandResult(0, "[{\"id\":\"0123456789abcd\",\"state\":\"stopped\",\"instance_id\":\"v1\",\"config\":{\"image\":\"img:1\"}}]"));
      return Task.FromResult(new FlyCommandResult(0, ""));
    };
    var gtsProv = FlyDeployRollout.CreateFlyInstanceProvider(new FlyInstanceOptions("my-app", _ => Task.FromResult(parsed[0]), _ => Task.FromResult(true), gtsRunner));
    Assert.Equal(expected["gtsName"]!.GetValue<string>(), gtsProv.Name);
    var created = await gtsProv.CreateAsync(0);
    Assert.Equal(expected["readyOk"]!.GetValue<bool>(), await gtsProv.WaitReadyAsync(created, 1000));
    await gtsProv.DrainAsync(created, 2000);
    await gtsProv.DestroyAsync(created);
    Assert.True(JsonNode.DeepEquals(expected["gtsCmds"], JsonSerializer.SerializeToNode(gtsCmds)));
  }

  private sealed class FakeSandboxHandle(Func<string, int, SandboxExecOutput> onExec) : IRolloutSandboxHandle
  {
    public string Id => "sb-1";
    public Task<SandboxExecOutput> ExecAsync(string command, int timeoutMs) => Task.FromResult(onExec(command, timeoutMs));
  }

  private sealed class FakeSandboxProvider(List<string> destroyed) : IRolloutSandboxProvider
  {
    public string Name => "docker";
    public Task DestroyAsync(string id) { destroyed.Add(id); return Task.CompletedTask; }
  }

  [Fact]
  public async Task SandboxDeployRolloutMatchesPublishedContract()
  {
    var expected = await Published.RunJson("deploy-staging.mjs", "{\"mode\":\"rollout-sandbox\"}");

    Assert.Equal(SandboxDeployRollout.DefaultSandboxReadinessTimeoutMs, expected["constants"]!["timeout"]!.GetValue<int>());
    Assert.Equal(SandboxDeployRollout.DefaultSandboxReadinessPollMs, expected["constants"]!["poll"]!.GetValue<int>());
    Assert.Equal(expected["sigterm500"]!.GetValue<string>(), SandboxDeployRollout.SigtermNodeProcessesCommand(500));
    Assert.Equal(expected["sigterm2500"]!.GetValue<string>(), SandboxDeployRollout.SigtermNodeProcessesCommand(2500));

    var mode = "ready200";
    var (app, url) = await StartStubAsync(ctx =>
    {
      if (mode == "ready200" && ctx.Request.Path == "/health/ready") return (200, "{\"ok\":true}");
      if (mode == "fallback404")
      {
        if (ctx.Request.Path == "/health/ready") return (404, "");
        if (ctx.Request.Path == "/health") return (200, "{\"ok\":true}");
      }
      if (mode == "notReady503") return (503, "");
      return (500, "");
    });
    await using var _ = app;
    using var http = new HttpClient();

    mode = "ready200";
    Assert.Equal(expected["probes"]!["probeReady"]!.GetValue<bool>(), await SandboxDeployRollout.ProbeSandboxReadinessAsync(new SandboxRolloutInstance("sb1", url, null), http));
    mode = "fallback404";
    Assert.Equal(expected["probes"]!["probeFallback"]!.GetValue<bool>(), await SandboxDeployRollout.ProbeSandboxReadinessAsync(new SandboxRolloutInstance("sb1", url, null), http));
    mode = "notReady503";
    Assert.Equal(expected["probes"]!["probe503"]!.GetValue<bool>(), await SandboxDeployRollout.ProbeSandboxReadinessAsync(new SandboxRolloutInstance("sb1", url, null), http));
    Assert.Equal(expected["probes"]!["probeEmpty"]!.GetValue<bool>(), await SandboxDeployRollout.ProbeSandboxReadinessAsync(new SandboxRolloutInstance("sb1", null, null), http));

    var execCalls = new JsonArray();
    var destroyed = new List<string>();
    var drainExit = 0;
    var handle = new FakeSandboxHandle((cmd, timeout) =>
    {
      execCalls.Add(new JsonObject { ["cmd"] = cmd, ["timeout"] = timeout });
      return new SandboxExecOutput(drainExit, "", drainExit == 0 ? "" : "failed drain");
    });
    var instProv = SandboxDeployRollout.CreateSandboxInstanceProvider(new SandboxInstanceOptions(
      Provider: new FakeSandboxProvider(destroyed),
      Launch: _ => Task.FromResult<(IRolloutSandboxHandle, string)>((handle, url)),
      ReadinessPollMs: 5,
      Http: http));
    Assert.Equal(expected["providerName"]!.GetValue<string>(), instProv.Name);
    mode = "ready200";
    var created = await instProv.CreateAsync(0);
    Assert.Equal(expected["waited"]!.GetValue<bool>(), await instProv.WaitReadyAsync(created, 500));
    await instProv.DrainAsync(created, 1500);
    drainExit = 1;
    var drainEx = await Assert.ThrowsAsync<InvalidOperationException>(() => instProv.DrainAsync(created, 1500));
    Assert.Equal(expected["drainErr"]!["message"]!.GetValue<string>(), drainEx.Message);
    await instProv.DestroyAsync(created);
    Assert.True(JsonNode.DeepEquals(expected["execCalls"], execCalls));
    Assert.True(JsonNode.DeepEquals(expected["destroyed"], JsonSerializer.SerializeToNode(destroyed)));
  }

  private sealed class InMemoryS3DeployClient : IS3DeployClient
  {
    public System.Collections.Concurrent.ConcurrentDictionary<string, (byte[] Body, string ContentType, string CacheControl)> Store { get; } = new(StringComparer.Ordinal);
    public List<JsonObject> Puts { get; } = [];
    public string? FailOnKey { get; set; }

    public Task HeadObjectAsync(string bucket, string key, CancellationToken cancel = default)
    {
      if (!Store.ContainsKey(key)) throw new S3StorageStatusException(404, "Not Found");
      return Task.CompletedTask;
    }

    public Task PutObjectAsync(string bucket, string key, byte[] body, string contentType, string cacheControl, string? ifNoneMatch, CancellationToken cancel = default)
    {
      if (FailOnKey == key) throw new InvalidOperationException("disk full");
      if (ifNoneMatch == "*")
      {
        if (!Store.TryAdd(key, (body, contentType, cacheControl)))
          throw new S3StorageStatusException(412, "Precondition Failed");
      }
      else
      {
        Store[key] = (body, contentType, cacheControl);
      }
      lock (Puts)
      {
        Puts.Add(new JsonObject
        {
          ["key"] = key,
          ["contentType"] = contentType,
          ["cacheControl"] = cacheControl,
          ["ifNoneMatch"] = ifNoneMatch,
        });
      }
      return Task.CompletedTask;
    }

    public Task<S3ListPage> ListObjectsV2Async(string bucket, string prefix, string? continuationToken, CancellationToken cancel = default)
    {
      var keys = Store.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).Order(StringComparer.Ordinal).ToArray();
      return Task.FromResult(new S3ListPage(keys, false, null));
    }

    public Task<S3DeleteError[]> DeleteObjectsAsync(string bucket, string[] keys, CancellationToken cancel = default)
    {
      foreach (var k in keys) Store.TryRemove(k, out _);
      return Task.FromResult(Array.Empty<S3DeleteError>());
    }
  }

  [Fact]
  public async Task S3DeployTargetMatchesPublishedContract()
  {
    var expected = await Published.RunJson("deploy-staging.mjs", "{\"mode\":\"deploy-target-s3\"}");

    Assert.Equal(expected["contentTypes"]!["html"]!.GetValue<string>(), S3DeployTarget.ContentTypeFor("/index.html"));
    Assert.Equal(expected["contentTypes"]!["mjs"]!.GetValue<string>(), S3DeployTarget.ContentTypeFor("/assets/app.mjs"));
    Assert.Equal(expected["contentTypes"]!["woff2"]!.GetValue<string>(), S3DeployTarget.ContentTypeFor("/fonts/inter.woff2"));
    Assert.Equal(expected["contentTypes"]!["unknown"]!.GetValue<string>(), S3DeployTarget.ContentTypeFor("/README"));
    Assert.Equal(expected["contentTypes"]!["given"]!.GetValue<string>(), S3DeployTarget.ContentTypeFor("/file.bin", " application/custom "));

    Assert.Null(S3DeployTarget.InvalidSitePath("/assets/app.js"));
    Assert.Equal(expected["pathChecks"]!["noSlash"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("index.html"));
    Assert.Equal(expected["pathChecks"]!["tooLong"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("/" + new string('a', 800)));
    Assert.Equal(expected["pathChecks"]!["dir"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("/assets/"));
    Assert.Equal(expected["pathChecks"]!["backslash"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("/a\\b"));
    Assert.Equal(expected["pathChecks"]!["ctrl"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("/a\nb"));
    Assert.Equal(expected["pathChecks"]!["dotdot"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("/a/../b"));
    Assert.Equal(expected["pathChecks"]!["emptySeg"]!.GetValue<string>(), S3DeployTarget.InvalidSitePath("/a//b"));

    Assert.Equal(expected["missingBucket"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => new S3DeployTarget(new S3DeployTargetConfig("", "https://cdn.example.com"))).Message);
    Assert.Equal(expected["missingUrl"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => new S3DeployTarget(new S3DeployTargetConfig("b", ""))).Message);

    var mock = new InMemoryS3DeployClient();
    var target = new S3DeployTarget(new S3DeployTargetConfig(
      Bucket: "static-bucket",
      PublicBaseUrl: "https://cdn.example.com/",
      KeyPrefix: "/my-sites/",
      Client: mock));

    var phases = new List<string>();
    var logs = new List<string>();
    var release = await target.DeployAsync(new DeployTargetRequest(
      SiteId: "site_1",
      ReleaseId: "rel_1",
      Files:
      [
        new DeployTargetFile("/index.html", Encoding.UTF8.GetBytes("<h1>Hello</h1>")),
        new DeployTargetFile("/assets/app.js", Encoding.UTF8.GetBytes("console.log(1)")),
      ],
      Routing: new DeployTargetRouting("/docs/", "spa-index"),
      OnPhase: p => { phases.Add(p); return Task.CompletedTask; },
      Log: l => { logs.Add(l); return Task.CompletedTask; }));

    Assert.True(JsonNode.DeepEquals(expected["release"], JsonSerializer.SerializeToNode(release, JsonSerializerOptions.Web)));
    Assert.True(JsonNode.DeepEquals(expected["phases"], JsonSerializer.SerializeToNode(phases)));
    Assert.True(JsonNode.DeepEquals(expected["logs"], JsonSerializer.SerializeToNode(logs)));
    var firstThreePuts = new JsonArray(mock.Puts.Take(3).OrderBy(p => p["key"]!.GetValue<string>(), StringComparer.Ordinal).Select(p => p.DeepClone()).ToArray());
    Assert.True(JsonNode.DeepEquals(expected["puts"], firstThreePuts));

    var manifestNode = JsonNode.Parse(Encoding.UTF8.GetString(mock.Store["my-sites/site_1/rel_1/manifest.json"].Body))!.AsObject();
    manifestNode.Remove("publishedAt");
    Assert.True(JsonNode.DeepEquals(expected["manifestRaw"], manifestNode));

    var dupEx = await Assert.ThrowsAsync<DeployTargetException>(() => target.DeployAsync(new DeployTargetRequest(
      "site_1", "rel_1", [new DeployTargetFile("/index.html", Encoding.UTF8.GetBytes("x"))], new DeployTargetRouting(null, "404"))));
    Assert.Equal(expected["dupReleaseErr"]!["code"]!.GetValue<string>(), dupEx.Code);
    Assert.Equal(expected["dupReleaseErr"]!["message"]!.GetValue<string>(), dupEx.Message);

    var noIdxEx = await Assert.ThrowsAsync<DeployTargetException>(() => target.DeployAsync(new DeployTargetRequest(
      "site_1", "rel_2", [new DeployTargetFile("/app.js", Encoding.UTF8.GetBytes("x"))], new DeployTargetRouting(null, "404"))));
    Assert.Equal(expected["noIndexErr"]!["code"]!.GetValue<string>(), noIdxEx.Code);
    Assert.Equal(expected["noIndexErr"]!["message"]!.GetValue<string>(), noIdxEx.Message);

    mock.FailOnKey = "my-sites/site_1/rel_fail/manifest.json";
    var abandonEx = await Assert.ThrowsAsync<InvalidOperationException>(() => target.DeployAsync(new DeployTargetRequest(
      "site_1", "rel_fail", [new DeployTargetFile("/index.html", Encoding.UTF8.GetBytes("hi"))], new DeployTargetRouting(null, "404"))));
    Assert.Equal(expected["abandonErr"]!["message"]!.GetValue<string>(), abandonEx.Message);
    mock.FailOnKey = null;
    Assert.True(JsonNode.DeepEquals(expected["remainingAfterAbandon"], JsonSerializer.SerializeToNode(mock.Store.Keys.Order(StringComparer.Ordinal).ToArray())));

    await target.DeployAsync(new DeployTargetRequest(
      "site_1", "rel_2", [new DeployTargetFile("/index.html", Encoding.UTF8.GetBytes("v2"))], new DeployTargetRouting(null, "404")));
    await target.RemoveAsync("site_1", ["rel_2"]);
    Assert.True(JsonNode.DeepEquals(expected["remainingAfterRemove"], JsonSerializer.SerializeToNode(mock.Store.Keys.Order(StringComparer.Ordinal).ToArray())));
  }

  [Fact]
  public async Task DockerComposeStagingMatchesPublishedContract()
  {
    var expected = await Published.RunJson("deploy-staging.mjs", "{\"mode\":\"staging-docker-compose\"}");

    Assert.Equal(DockerComposeStagingProvider.NodeDeploymentImage, expected["nodeImage"]!.GetValue<string>());
    var dockerCalls = new List<string[]>();
    var driver = new DockerComposeStagingProvider((_, args, _, _) =>
    {
      dockerCalls.Add(args);
      if (args.Length >= 2 && args[0] == "compose" && args[1] == "version") return Task.FromResult(("Docker Compose version v2.24.5\n", ""));
      if (args.Contains("ps")) return Task.FromResult(("{\"Service\":\"api\",\"State\":\"running\",\"Health\":\"healthy\"}\n{\"Service\":\"app\",\"State\":\"running\",\"Health\":\"healthy\"}\n", ""));
      if (args.Contains("logs")) return Task.FromResult(("line1\nline2\n", ""));
      return Task.FromResult(("", ""));
    });
    Assert.Equal(expected["providerName"]!.GetValue<string>(), driver.Name);

    var env = new StagingEnvironmentInfo("feat-login", "feat/login", "staging", "staging-feat-login", "2026-01-01T00:00:00.000Z", "docker-compose");
    var defArtifacts = DockerComposeStagingProvider.GenerateApiDeploymentArtifacts();
    Assert.Equal(expected["artifactsDefault"]!["Dockerfile"]!.GetValue<string>(), defArtifacts.Dockerfile);
    Assert.Equal(expected["artifactsDefault"]![".molecule/deploy/build.sh"]!.GetValue<string>(), defArtifacts.BuildScript);
    Assert.Equal(expected["artifactsDefault"]![".dockerignore"]!.GetValue<string>(), defArtifacts.Dockerignore);

    var customArtifacts = DockerComposeStagingProvider.GenerateApiDeploymentArtifacts(new ApiDeploymentArtifactOptions(
      RuntimeDirectory: "api",
      RuntimePaths: ["api", "app/dist"],
      RuntimeCommand: ["node", "dist/server.js"],
      BuildPackages: ["libvips-dev"],
      RuntimePackages: ["libvips"],
      Port: 8080));
    Assert.Equal(expected["artifactsCustom"]!["Dockerfile"]!.GetValue<string>(), customArtifacts.Dockerfile);
    Assert.Equal(expected["artifactsCustom"]![".molecule/deploy/build.sh"]!.GetValue<string>(), customArtifacts.BuildScript);

    var appDocker = DockerComposeStagingProvider.GenerateAppDockerfile(new Dictionary<string, string>
    {
      ["VITE_API_URL"] = "http://localhost:4010/api",
      ["VITE_APP_NAME"] = "Demo",
    });
    Assert.Equal(expected["appDocker"]!.GetValue<string>(), appDocker);
    Assert.Equal(expected["nginx"]!.GetValue<string>(), DockerComposeStagingProvider.GenerateNginxConf());
    var composeYaml = DockerComposeStagingProvider.GenerateComposeFile(env, new ComposeGeneratorConfig(4010, 5180, 5440));
    Assert.Equal(expected["composeYaml"]!.GetValue<string>(), composeYaml);

    var v224 = DockerComposeStagingProvider.ParseComposeVersion("Docker Compose version v2.24.5");
    Assert.Equal(expected["versions"]!["v224"]!["major"]!.GetValue<int>(), v224!.Major);
    Assert.Equal(expected["versions"]!["v224"]!["minor"]!.GetValue<int>(), v224.Minor);
    Assert.Null(DockerComposeStagingProvider.ParseComposeVersion("unknown"));
    Assert.Equal(expected["versions"]!["suff224"]!.GetValue<bool>(), DockerComposeStagingProvider.IsComposeVersionSufficient(new ComposeVersion(2, 24)));
    Assert.Equal(expected["versions"]!["suff223"]!.GetValue<bool>(), DockerComposeStagingProvider.IsComposeVersionSufficient(new ComposeVersion(2, 23)));
    Assert.Equal(expected["versions"]!["suff30"]!.GetValue<bool>(), DockerComposeStagingProvider.IsComposeVersionSufficient(new ComposeVersion(3, 0)));

    Assert.Equal(expected["ports"]!["p1"]!.GetValue<int>(), DockerComposeStagingProvider.FallbackPort(4001, "feat-login"));
    Assert.Equal(expected["ports"]!["p2"]!.GetValue<int>(), DockerComposeStagingProvider.FallbackPort(5174, "feat-login"));
    Assert.Equal(expected["ports"]!["p3"]!.GetValue<int>(), DockerComposeStagingProvider.FallbackPort(5433, "main"));

    var healthy = new ComposeContainerStatus("api", "running", "healthy");
    var unhealthy = new ComposeContainerStatus("api", "running", "unhealthy");
    var noHealth = new ComposeContainerStatus("api", "running", "");
    Assert.Equal(expected["containerChecks"]!["healthy"]![0]!.GetValue<bool>(), DockerComposeStagingProvider.IsContainerHealthy(healthy));
    Assert.Equal(expected["containerChecks"]!["healthy"]![1]!.GetValue<string>(), DockerComposeStagingProvider.ContainerStatus(healthy));
    Assert.Equal(expected["containerChecks"]!["unhealthy"]![0]!.GetValue<bool>(), DockerComposeStagingProvider.IsContainerHealthy(unhealthy));
    Assert.Equal(expected["containerChecks"]!["noHealthRunning"]![0]!.GetValue<bool>(), DockerComposeStagingProvider.IsContainerHealthy(noHealth));
    Assert.Equal(expected["containerChecks"]!["missing"]![1]!.GetValue<string>(), DockerComposeStagingProvider.ContainerStatus(null));

    Assert.Equal(expected["errors"]!["badImg"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => DockerComposeStagingProvider.GenerateApiDeploymentArtifacts(new(NodeImage: "node:22; rm -rf /"))).Message);
    Assert.Equal(expected["errors"]!["badPort"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => DockerComposeStagingProvider.GenerateApiDeploymentArtifacts(new(Port: 70000))).Message);
    Assert.Equal(expected["errors"]!["badPath"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => DockerComposeStagingProvider.GenerateApiDeploymentArtifacts(new(RuntimePaths: ["../etc"]))).Message);
    Assert.Equal(expected["errors"]!["dotPath"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => DockerComposeStagingProvider.GenerateApiDeploymentArtifacts(new(RuntimePaths: ["."]))).Message);
    Assert.Equal(expected["errors"]!["badPkg"]!["message"]!.GetValue<string>(), Assert.Throws<InvalidOperationException>(() => DockerComposeStagingProvider.GenerateApiDeploymentArtifacts(new(BuildPackages: ["Bad_Pkg!"]))).Message);
    Assert.Equal(expected["errors"]!["followErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => driver.LogsAsync(env, new StagingDriverConfig("/tmp"), follow: true))).Message);
    Assert.Equal(expected["errors"]!["badSlugErr"]!["message"]!.GetValue<string>(), (await Assert.ThrowsAsync<InvalidOperationException>(() => driver.UpAsync(env with { Slug = "bad/slug" }, new StagingDriverConfig("/tmp")))).Message);

    var tempDir = Path.Combine(Path.GetTempPath(), "mol-stage-cs-" + Guid.NewGuid().ToString("N"));
    try
    {
      var cfg = new StagingDriverConfig(tempDir);
      var prereqs = await driver.CheckPrerequisitesAsync();
      Assert.True(prereqs.Met);
      Assert.Empty(prereqs.Missing);

      var urls = await driver.UpAsync(env, cfg);
      Assert.StartsWith("http://localhost:", urls.Api, StringComparison.Ordinal);
      Assert.True(File.Exists(Path.Combine(tempDir, ".molecule/staging/Dockerfile.api")));
      Assert.True(File.Exists(Path.Combine(tempDir, ".molecule/staging/nginx.conf")));
      Assert.True(File.Exists(Path.Combine(tempDir, ".env.staging.feat-login")));

      var health = await driver.HealthAsync(env, cfg);
      Assert.True(health.Healthy);
      var logsRes = await driver.LogsAsync(env, cfg, service: "api", tail: 50);
      Assert.Equal(["line1", "line2"], logsRes.Lines);

      // Match published list() exactly on identical fixture directory
      var listDir = Path.Combine(tempDir, "list-fixture");
      Directory.CreateDirectory(Path.Combine(listDir, ".molecule/staging"));
      await File.WriteAllTextAsync(Path.Combine(listDir, ".molecule/staging/docker-compose.staging-feat-login.yml"), composeYaml);
      await File.WriteAllTextAsync(Path.Combine(listDir, ".molecule/staging/docker-compose.staging-raw-only.yml"), "services:\n  api: {}\n");
      var listed = await driver.ListAsync(new StagingDriverConfig(listDir));
      var listedJson = new JsonArray(listed.Select(e => new JsonObject
      {
        ["slug"] = e.Slug,
        ["branch"] = e.Branch,
        ["type"] = e.Type,
        ["name"] = e.Name,
        ["createdAt"] = e.CreatedAt,
        ["driver"] = e.Driver,
      }).ToArray());
      Assert.True(JsonNode.DeepEquals(expected["listed"], listedJson), $"expected {expected["listed"]} got {listedJson}");

      await driver.DownAsync(env, cfg);
      Assert.False(File.Exists(Path.Combine(tempDir, ".molecule/staging/docker-compose.staging-feat-login.yml")));
      Assert.False(File.Exists(Path.Combine(tempDir, ".molecule/staging/Dockerfile.api")));
    }
    finally
    {
      if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true);
    }
  }
}
