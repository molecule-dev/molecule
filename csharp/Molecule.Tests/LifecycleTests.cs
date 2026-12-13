using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Api;
using Molecule.Core;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Molecule.Tests;

public class LifecycleTests
{
  private sealed class Clock(long ms = 123) : TimeProvider { public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(ms); }

  private sealed class ThrowingConfig : IConfigProvider
  {
    public string? Get(string key, string? fallback = null) => throw new InvalidOperationException("broken config");
    public string GetRequired(string key) => throw new InvalidOperationException("broken config");
    public bool Has(string key) => throw new InvalidOperationException("broken config");
  }

  private sealed class RecordingServer(List<string> events) : IClosableServer
  {
    public void CloseIdleConnections() => events.Add("closeIdle");
    public void Close(Action<Exception?>? callback = null) { events.Add("close"); callback?.Invoke(null); }
    public void CloseAllConnections() => events.Add("closeAll");
  }

  private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };

  [Fact]
  public async Task PublishedHealthProbes()
  {
    var data = JsonNode.Parse(await Published.Run("probes.mjs"))!;
    var expected = data["probes"]!.AsArray();
    Assert.Equal(7, expected.Count);
    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseTestServer();
    builder.Services.AddMolecule();
    await using var app = builder.Build();
    var provider = new LifecycleProvider(new Clock(1));
    app.InstallLifecycle(provider, _ => new Dictionary<string, string> { { "Retry-After", "5" } });

    var workEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var workGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    int inFlightDuringWork = -1;
    app.MapGet("/api/work", async () =>
    {
      inFlightDuringWork = provider.InFlightRequests();
      workEntered.TrySetResult();
      await workGate.Task;
      return Results.Ok(new { ok = true });
    });

    await app.StartAsync();
    using var client = app.GetTestClient();

    // Real non-probe route: counts in-flight request and drops back to 0 on completion; no Connection: close while active
    var traffic = data["trafficChecks"]!.AsObject();
    {
      var pending = client.GetAsync("/api/work");
      await workEntered.Task.WaitAsync(TimeSpan.FromSeconds(2));
      Assert.Equal(traffic["duringWork"]!.GetValue<int>(), inFlightDuringWork);
      Assert.Equal(traffic["beforeFinish"]!.GetValue<int>(), provider.InFlightRequests());
      workGate.SetResult();
      using var workResp = await pending;
      Assert.Equal(HttpStatusCode.OK, workResp.StatusCode);
      Assert.False(workResp.Headers.Contains("Connection"));
      Assert.Equal(traffic["afterFinish"]!.GetValue<int>(), provider.InFlightRequests());
    }

    for (var i = 0; i < expected.Count; i++)
    {
      if (i == 2) { provider.MarkReady(); await provider.RunWarmup(); }
      if (i == 4)
      {
        provider.StartDraining("stop");
        using var drainWorkResp = await client.GetAsync("/api/work");
        Assert.Equal(HttpStatusCode.OK, drainWorkResp.StatusCode);
        Assert.Equal(traffic["headersDraining"]!["connection"]!.ToString(), drainWorkResp.Headers.GetValues("Connection").Single());
        Assert.Equal(traffic["afterDrainingFinish"]!.GetValue<int>(), provider.InFlightRequests());
      }
      if (i == 6) await provider.RunShutdownHooks();
      var sample = expected[i]!;
      using var response = await client.GetAsync(sample["path"]!.ToString());
      Assert.Equal(sample["code"]!.GetValue<int>(), (int)response.StatusCode);
      foreach (var key in new[] { "cache-control", "connection", "retry-after" })
        Assert.Equal(sample["headers"]![key]?.ToString(), response.Headers.TryGetValues(key, out var values) ? values.Single() : null);
      var body = JsonNode.Parse(await response.Content.ReadAsStringAsync());
      Assert.True(JsonNode.DeepEquals(sample["body"], body), $"{sample} versus {body}");
    }

    // Modular helpers: ApplyDrainingResponseHeaders & CreateDrainHeaderMiddleware
    {
      var helpers = data["helperChecks"]!.AsObject();
      var hp = new LifecycleProvider(new Clock(1));
      var ctxBefore = new DefaultHttpContext();
      LifecycleRoutes.ApplyDrainingResponseHeaders(hp, ctxBefore.Response, new Dictionary<string, string> { ["X-Handoff"] = "1" });
      Assert.Empty(ctxBefore.Response.Headers);

      var drainMw = LifecycleRoutes.CreateDrainHeaderMiddleware(hp);
      var mwCtxBefore = new DefaultHttpContext();
      bool nextBefore = false;
      await drainMw(mwCtxBefore, _ => { nextBefore = true; return Task.CompletedTask; });
      Assert.Equal(helpers["mwBefore"]!["next"]!.GetValue<bool>(), nextBefore);
      Assert.Empty(mwCtxBefore.Response.Headers);

      hp.StartDraining("term");
      var ctxDraining = new DefaultHttpContext();
      LifecycleRoutes.ApplyDrainingResponseHeaders(hp, ctxDraining.Response, new Dictionary<string, string> { ["X-Handoff"] = "1" });
      Assert.Equal(helpers["applyDraining"]!["x-handoff"]!.ToString(), ctxDraining.Response.Headers["X-Handoff"].ToString());
      Assert.Equal(helpers["applyDraining"]!["connection"]!.ToString(), ctxDraining.Response.Headers.Connection.ToString());

      var mwCtxDraining = new DefaultHttpContext();
      bool nextDraining = false;
      await drainMw(mwCtxDraining, _ => { nextDraining = true; return Task.CompletedTask; });
      Assert.Equal(helpers["mwDraining"]!["next"]!.GetValue<bool>(), nextDraining);
      Assert.Equal(helpers["mwDraining"]!["headers"]!["connection"]!.ToString(), mwCtxDraining.Response.Headers.Connection.ToString());
    }

    // InstallExpressLifecycle options: wireProvider: false, mountRoutes: false, attachServer + stop + uninstall
    {
      var installExp = data["installChecks"]!.AsObject();
      var b2 = WebApplication.CreateBuilder();
      b2.WebHost.UseTestServer();
      b2.Services.AddMolecule();
      await using var app2 = b2.Build();
      var existing = new LifecycleProvider(new Clock(1));
      app2.Services.GetRequiredService<ProcessLifecycle>().SetProvider(existing);
      var custom = new LifecycleProvider(new Clock(1));
      List<int> exits = [];
      List<string> serverEvents = [];
      var handle = app2.InstallExpressLifecycle(new ExpressLifecycleOptions(
        Provider: custom,
        WireProvider: false,
        MountRoutes: false,
        FlipWaitMs: 0,
        DrainTimeoutMs: 50,
        Signals: [],
        Exit: code => exits.Add(code),
        Logger: LifecycleLogger.Quiet));
      Assert.Equal(installExp["keptExistingProvider"]!.GetValue<bool>(), ReferenceEquals(app2.Services.GetRequiredService<ProcessLifecycle>().GetProvider(), existing));
      await app2.StartAsync();
      using var c2 = app2.GetTestClient();
      Assert.Equal(HttpStatusCode.NotFound, (await c2.GetAsync("/health/live")).StatusCode);
      Assert.Equal(HttpStatusCode.NotFound, (await c2.GetAsync("/health/ready")).StatusCode);
      handle.MarkReady();
      Assert.Equal(installExp["stateAfterMarkReady"]!.ToString(), custom.State());
      handle.AttachServer(new RecordingServer(serverEvents));
      await handle.Stop("SIGTERM");
      handle.Uninstall();
      Assert.True(JsonNode.DeepEquals(installExp["serverEvents"], JsonSerializer.SerializeToNode(serverEvents)));
      Assert.True(JsonNode.DeepEquals(installExp["exits"], JsonSerializer.SerializeToNode(exits)));
      Assert.Equal(installExp["finalState"]!.ToString(), custom.State());
    }

    // LifecycleHosting: boot healthcheck warning, StartedAsync, StoppingAsync (drain + flipWait + request drain), StoppedAsync
    {
      var hostProvider = new LifecycleProvider(new Clock(1), logger: LifecycleLogger.Quiet);
      List<string> warnings = [];
      List<string> hostEvents = [];
      hostProvider.RegisterDrainHook(new("d1", reason =>
      {
        hostEvents.Add($"drain:{reason}");
        throw new InvalidOperationException("drain-fail");
      }));
      hostProvider.RegisterShutdownHook(new("s1", _ =>
      {
        hostEvents.Add("shutdown");
        return Task.CompletedTask;
      }));
      var envMap = new Dictionary<string, string?>
      {
        ["LB_HEALTHCHECK_INTERVAL_MS"] = "1000",
        ["LB_HEALTHCHECK_TIMEOUT_MS"] = "500",
      };
      var hosting = new LifecycleHosting(
        hostProvider,
        environment: key => envMap.GetValueOrDefault(key),
        flipWaitMs: 15,
        drainTimeoutMs: 100,
        logger: new LifecycleLogger((_, _) => { }, (m, _) => warnings.Add(m), (_, _) => { }, (_, _) => { }));
      await hosting.StartingAsync(CancellationToken.None);
      Assert.Single(warnings);
      Assert.Contains("Load-balancer health check mismatch", warnings[0], StringComparison.Ordinal);
      await hosting.StartAsync(CancellationToken.None);
      await hosting.StartedAsync(CancellationToken.None);
      Assert.Equal("ready", hostProvider.State());

      var releaseReq = hostProvider.BeginRequest();
      var stoppingTask = hosting.StoppingAsync(CancellationToken.None);
      await Task.Delay(5);
      Assert.True(hostProvider.IsDraining());
      releaseReq();
      await stoppingTask;
      Assert.Equal(0, hostProvider.InFlightRequests());
      await hosting.StopAsync(CancellationToken.None);
      await hosting.StoppedAsync(CancellationToken.None);
      Assert.Equal("stopped", hostProvider.State());
      Assert.Equal(new[] { "drain:shutdown", "shutdown" }, hostEvents);
    }
  }

  [Fact]
  public async Task PublishedLifecycleAndRegistrations()
  {
    var data = JsonNode.Parse(await Published.Run("lifecycle.mjs"))!;
    var expected = data["result"]!.AsArray();
    var p = new ProcessLifecycle(new Bonds([]));
    List<object> result = [p.HasProvider(), Assert.Throws<InvalidOperationException>(p.GetProvider).Message];
    List<string?> trace = [];
    static LifecycleProvider Make() => new(new Clock(), logger: LifecycleLogger.Quiet);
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
    var actual = JsonSerializer.SerializeToNode(result, Json)!.AsArray();
    Assert.Equal(expected.Count, actual.Count);
    for (int i = 0; i < actual.Count; i++) Assert.True(JsonNode.DeepEquals(expected[i], actual[i]), $"{i} expected {expected[i]}, got {actual[i]}");

    // 1. Hook timeouts & onHookError (drain & shutdown call onHookError; warmup does NOT)
    {
      var exp = data["hookTimeouts"]!.AsObject();
      List<JsonObject> hookErrors = [];
      var tp = new LifecycleProvider(
        time: new Clock(50),
        defaultHookTimeoutMs: 15,
        defaultWarmupStepTimeoutMs: 15,
        onHookError: (name, err) => hookErrors.Add(new JsonObject { ["name"] = name, ["message"] = err.Message }),
        logger: LifecycleLogger.Quiet);
      Task Slow(string? _) => new TaskCompletionSource().Task;
      tp.RegisterWarmupStep(new("warm-fail", Fail));
      tp.RegisterWarmupStep(new("warm-slow", Slow, TimeoutMs: 10));
      tp.RegisterDrainHook(new("drain-fail", Fail, Order: 1));
      tp.RegisterDrainHook(new("drain-slow", Slow, Order: 2, TimeoutMs: 10));
      tp.RegisterShutdownHook(new("shut-fail", Fail, Order: 1));
      tp.RegisterShutdownHook(new("shut-slow", Slow, Order: 2, TimeoutMs: 10));

      var warmup = await tp.RunWarmup();
      Assert.True(JsonNode.DeepEquals(exp["warmup"], JsonSerializer.SerializeToNode(warmup, Json)));
      Assert.True(JsonNode.DeepEquals(exp["errorsAfterWarmup"], new JsonArray(hookErrors.Select(e => e.DeepClone()).ToArray())));

      var drain = await tp.RunDrainHooks("term");
      Assert.True(JsonNode.DeepEquals(exp["drain"], JsonSerializer.SerializeToNode(drain, Json)));
      Assert.True(JsonNode.DeepEquals(exp["errorsAfterDrain"], new JsonArray(hookErrors.Select(e => e.DeepClone()).ToArray())));

      var shutdown = await tp.RunShutdownHooks("term");
      Assert.True(JsonNode.DeepEquals(exp["shutdown"], JsonSerializer.SerializeToNode(shutdown, Json)));
      Assert.True(JsonNode.DeepEquals(exp["errorsAfterShutdown"], new JsonArray(hookErrors.Select(e => e.DeepClone()).ToArray())));
    }

    // 2. WarmupGate standalone + generation guard on Reset()
    {
      var exp = data["warmupGate"]!.AsObject();
      Assert.Equal(WarmupGate.DefaultWarmupTimeoutMs, exp["defaults"]!["timeoutMs"]!.GetValue<int>());
      Assert.Equal(WarmupGate.DefaultConsecutiveReadyPasses, exp["defaults"]!["consecutivePasses"]!.GetValue<int>());
      List<string[]> logs = [];
      var gateLogger = new LifecycleLogger(
        warn: (m, _) => logs.Add(["warn", m]),
        error: (m, _) => logs.Add(["error", m]));
      var gate = LifecycleProvider.CreateWarmupGate(new WarmupGateOptions(ConsecutivePasses: 3, Time: new Clock(10), Logger: gateLogger));
      Assert.Equal(exp["initialSettled"]!.GetValue<bool>(), gate.IsSettled());
      Assert.Equal(exp["observeBeforeSettled"]!.GetValue<bool>(), gate.Observe(true));

      var unsub = gate.RegisterStep(new("dropped", Fail));
      unsub();
      gate.RegisterStep(new("dup", Fail));
      gate.RegisterStep(new("dup", _ => Task.CompletedTask));
      var pending = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      var pass1Task = gate.Run([new("pending", _ => pending.Task)]);
      Assert.Equal(exp["samePromise"]!.GetValue<bool>(), ReferenceEquals(gate.Run(), pass1Task));
      gate.Reset();
      pending.SetResult();
      var pass1 = await pass1Task;
      Assert.True(JsonNode.DeepEquals(exp["pass1Report"], JsonSerializer.SerializeToNode(pass1, Json)));
      Assert.Equal(exp["settledAfterStalePass"]!.GetValue<bool>(), gate.IsSettled());

      var pass2 = await gate.Run(
        [new("boom", Fail), new("hang", _ => new TaskCompletionSource().Task, TimeoutMs: 10)],
        new WarmupGateRunOptions(TimeoutMs: 25));
      Assert.True(JsonNode.DeepEquals(exp["pass2Report"], JsonSerializer.SerializeToNode(pass2, Json)));
      Assert.Equal(exp["settledAfterPass2"]!.GetValue<bool>(), gate.IsSettled());
      bool[] seq = [gate.Observe(true), gate.Observe(true), gate.Observe(false), gate.Observe(true), gate.Observe(true), gate.Observe(true)];
      Assert.True(JsonNode.DeepEquals(exp["observeSequence"], JsonSerializer.SerializeToNode(seq)));
      gate.Reset();
      Assert.Equal(exp["afterReset"]!["settled"]!.GetValue<bool>(), gate.IsSettled());
      Assert.Equal(exp["afterReset"]!["observe"]!.GetValue<bool>(), gate.Observe(true));
      gate.MarkSettled();
      Assert.Equal(exp["afterMarkSettled"]!["settled"]!.GetValue<bool>(), gate.IsSettled());
      Assert.Equal(exp["afterMarkSettled"]!["observe1"]!.GetValue<bool>(), gate.Observe(true));
      Assert.Equal(exp["afterMarkSettled"]!["observe2"]!.GetValue<bool>(), gate.Observe(true));
      Assert.Equal(exp["afterMarkSettled"]!["observe3"]!.GetValue<bool>(), gate.Observe(true));
      Assert.True(JsonNode.DeepEquals(exp["logs"], JsonSerializer.SerializeToNode(logs)));
    }

    // 3. Shutdown config & healthcheck helpers
    {
      var cfg = data["configChecks"]!.AsObject();
      Func<string, string?> EnvOf(Dictionary<string, string?> map) => k => map.GetValueOrDefault(k);
      var env1 = EnvOf(new() { ["SHUTDOWN_TIMEOUT_MS"] = "12000", ["NODE_ENV"] = "development" });
      Assert.Equal(cfg["envRead"]!.GetValue<double>(), LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_TIMEOUT_MS", environment: env1));
      Assert.Equal(cfg["envResolve"]!.GetValue<double>(), LifecycleShutdown.ResolveLifecycleNumber("SHUTDOWN_TIMEOUT_MS", 25000, environment: env1));
      Assert.Null(LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_LB_FLIP_WAIT_MS", environment: env1));
      Assert.Equal(cfg["missingResolve"]!.GetValue<double>(), LifecycleShutdown.ResolveLifecycleNumber("SHUTDOWN_LB_FLIP_WAIT_MS", 999, environment: env1));

      var bonds = new Bonds([]);
      bonds.Bond("config", new EnvironmentConfig(new Dictionary<string, string?> { ["SHUTDOWN_TIMEOUT_MS"] = "3333" }));
      Assert.Equal(cfg["bondedPrecedence"]!.GetValue<double>(), LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_TIMEOUT_MS", bonds, env1));
      bonds.Bond("config", new ThrowingConfig());
      Assert.Equal(cfg["throwingConfigFallsBackToEnv"]!.GetValue<double>(), LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_TIMEOUT_MS", bonds, env1));

      var envBad = EnvOf(new() { ["SHUTDOWN_TIMEOUT_MS"] = "   ", ["SHUTDOWN_LB_FLIP_WAIT_MS"] = "Infinity" });
      Assert.Null(LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_TIMEOUT_MS", environment: envBad));
      Assert.Null(LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_LB_FLIP_WAIT_MS", environment: envBad));
      var envZero = EnvOf(new() { ["SHUTDOWN_LB_FLIP_WAIT_MS"] = "0" });
      Assert.Equal(cfg["zeroPreserved"]!.GetValue<double>(), LifecycleShutdown.ReadLifecycleNumber("SHUTDOWN_LB_FLIP_WAIT_MS", environment: envZero));

      var hc = data["healthcheckChecks"]!.AsObject();
      Assert.True(JsonNode.DeepEquals(hc["emptyDecl"], JsonSerializer.SerializeToNode(LifecycleShutdown.ResolveHealthcheckDeclaration(environment: EnvOf(new())), Json)));
      Assert.True(JsonNode.DeepEquals(hc["intervalOnlyDecl"], JsonSerializer.SerializeToNode(LifecycleShutdown.ResolveHealthcheckDeclaration(environment: EnvOf(new() { ["LB_HEALTHCHECK_INTERVAL_MS"] = "15000" })), Json)));
      Assert.True(JsonNode.DeepEquals(hc["fullDecl"], JsonSerializer.SerializeToNode(LifecycleShutdown.ResolveHealthcheckDeclaration(environment: EnvOf(new() { ["LB_HEALTHCHECK_INTERVAL_MS"] = "15000", ["LB_HEALTHCHECK_TIMEOUT_MS"] = "5000" })), Json)));
      Assert.Equal(hc["derivedEmpty"]!.GetValue<double>(), LifecycleShutdown.DerivedFlipWaitMs(new()));
      Assert.Equal(hc["derivedIntervalOnly"]!.GetValue<double>(), LifecycleShutdown.DerivedFlipWaitMs(new(15000)));
      Assert.Equal(hc["derivedFull"]!.GetValue<double>(), LifecycleShutdown.DerivedFlipWaitMs(new(15000, 5000)));
      Assert.Equal(hc["flipExplicitOption"]!.GetValue<double>(), LifecycleShutdown.ResolveFlipWaitMs(0, environment: EnvOf(new() { ["SHUTDOWN_LB_FLIP_WAIT_MS"] = "9000", ["NODE_ENV"] = "production" })));
      Assert.Equal(hc["flipExplicitEnv"]!.GetValue<double>(), LifecycleShutdown.ResolveFlipWaitMs(environment: EnvOf(new() { ["SHUTDOWN_LB_FLIP_WAIT_MS"] = "9000", ["LB_HEALTHCHECK_INTERVAL_MS"] = "15000", ["NODE_ENV"] = "production" })));
      Assert.Equal(hc["flipDerived"]!.GetValue<double>(), LifecycleShutdown.ResolveFlipWaitMs(environment: EnvOf(new() { ["LB_HEALTHCHECK_INTERVAL_MS"] = "15000", ["LB_HEALTHCHECK_TIMEOUT_MS"] = "2000", ["NODE_ENV"] = "development" })));
      Assert.Equal(hc["flipProdDefault"]!.GetValue<double>(), LifecycleShutdown.ResolveFlipWaitMs(environment: EnvOf(new() { ["NODE_ENV"] = "production" })));
      Assert.Equal(hc["flipDevDefault"]!.GetValue<double>(), LifecycleShutdown.ResolveFlipWaitMs(environment: EnvOf(new() { ["NODE_ENV"] = "development" })));
      Assert.Null(LifecycleShutdown.CheckHealthcheckConsistency(new(), 0));
      Assert.Null(LifecycleShutdown.CheckHealthcheckConsistency(new(10000, 2000), 22000));
      Assert.Equal(hc["consistencyMismatch"]!.ToString(), LifecycleShutdown.CheckHealthcheckConsistency(new(10000, 2000), 5000));
    }

    // 4. InstallGracefulShutdown 7-step sequence, drain timeout + closeAllConnections, and 2nd signal exit(1)
    {
      var scenarios = data["shutdownScenarios"]!.AsObject();

      // 4a. Happy path with flipWaitMs & failing drain hook + boot mismatch warning
      {
        var exp = scenarios["happy"]!.AsObject();
        List<string> events = [];
        List<int> exits = [];
        List<string> warnings = [];
        var sdProvider = new LifecycleProvider(new Clock(10), logger: LifecycleLogger.Quiet);
        sdProvider.RegisterDrainHook(new("d1", r =>
        {
          events.Add($"drain:{r}:draining={sdProvider.IsDraining().ToString().ToLowerInvariant()}");
          throw new InvalidOperationException("drain boom");
        }));
        sdProvider.RegisterShutdownHook(new("s1", _ => { events.Add("shutdownHook"); return Task.CompletedTask; }));
        var env = new Dictionary<string, string?> { ["LB_HEALTHCHECK_INTERVAL_MS"] = "1000", ["LB_HEALTHCHECK_TIMEOUT_MS"] = "500" };
        var handle = LifecycleShutdown.InstallGracefulShutdown(new GracefulShutdownOptions(
          Server: new RecordingServer(events),
          Provider: sdProvider,
          FlipWaitMs: 15,
          DrainTimeoutMs: 50,
          Signals: [],
          Exit: code => { exits.Add(code); events.Add($"exit:{code}"); },
          Logger: new LifecycleLogger((_, _) => { }, (m, _) => warnings.Add(m), (_, _) => { }, (_, _) => { }),
          Environment: k => env.GetValueOrDefault(k)));
        await handle.Stop("SIGTERM");
        handle.Uninstall();
        Assert.True(JsonNode.DeepEquals(exp["events"], JsonSerializer.SerializeToNode(events)));
        Assert.True(JsonNode.DeepEquals(exp["exits"], JsonSerializer.SerializeToNode(exits)));
        Assert.Equal(exp["state"]!.ToString(), sdProvider.State());
        Assert.Equal(exp["bootWarning"]!.ToString(), warnings.Single());
      }

      // 4b. Drain timeout triggers CloseAllConnections & 2nd signal exits 1 immediately
      {
        var exp = scenarios["timeoutAndSecondSignal"]!.AsObject();
        List<string> events = [];
        List<int> exits = [];
        var sdProvider = new LifecycleProvider(new Clock(10), logger: LifecycleLogger.Quiet);
        var stuckRelease = sdProvider.BeginRequest();
        var drainEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var drainGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        sdProvider.RegisterDrainHook(new("wait", _ => { drainEntered.TrySetResult(); return drainGate.Task; }));
        sdProvider.RegisterShutdownHook(new("s1", _ => { events.Add("shutdownHook"); return Task.CompletedTask; }));
        var handle = LifecycleShutdown.InstallGracefulShutdown(new GracefulShutdownOptions(
          Server: new RecordingServer(events),
          Provider: sdProvider,
          FlipWaitMs: 0,
          DrainTimeoutMs: 15,
          Signals: [],
          Exit: code => { exits.Add(code); events.Add($"exit:{code}"); },
          Logger: LifecycleLogger.Quiet,
          Environment: _ => null));
        var firstStop = handle.Stop("SIGTERM");
        await drainEntered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await handle.Stop("SIGINT");
        drainGate.SetResult();
        await firstStop;
        stuckRelease();
        handle.Uninstall();
        Assert.True(JsonNode.DeepEquals(exp["events"], JsonSerializer.SerializeToNode(events)));
        Assert.True(JsonNode.DeepEquals(exp["exits"], JsonSerializer.SerializeToNode(exits)));
        Assert.Equal(exp["state"]!.ToString(), sdProvider.State());
      }
    }
  }
}
