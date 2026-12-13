using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Molecule.Api;
using Molecule.Core;
using Molecule.Core.Delegates;

namespace Molecule.Tests;

public class RealtimeSchedulerBondTests
{
  private sealed class ManualClock : TimeProvider
  {
    private long now = 1_700_000_000_000;
    private readonly List<FakeTimer> timers = [];

    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(now);
    public override long GetTimestamp() => now;
    public override long TimestampFrequency => 1000;

    private sealed class FakeTimer(ManualClock clock, TimerCallback callback, object? state) : ITimer
    {
      public long Due = long.MaxValue;
      private long period = -1;

      public void Tick()
      {
        Due = period <= 0 ? long.MaxValue : Due + period;
        callback(state);
      }

      public bool Change(TimeSpan delay, TimeSpan interval)
      {
        Due = delay == Timeout.InfiniteTimeSpan ? long.MaxValue : clock.now + (long)delay.TotalMilliseconds;
        period = interval == Timeout.InfiniteTimeSpan ? -1 : (long)interval.TotalMilliseconds;
        return true;
      }

      public void Dispose()
      {
        lock (clock.timers) clock.timers.Remove(this);
      }

      public ValueTask DisposeAsync()
      {
        Dispose();
        return ValueTask.CompletedTask;
      }
    }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan delay, TimeSpan interval)
    {
      var t = new FakeTimer(this, callback, state);
      lock (timers) timers.Add(t);
      t.Change(delay, interval);
      return t;
    }

    public void Advance(long ms)
    {
      long end = now + ms;
      while (true)
      {
        FakeTimer? next;
        lock (timers) next = timers.Where(t => t.Due <= end).MinBy(t => t.Due);
        if (next is null) break;
        now = next.Due;
        next.Tick();
      }
      now = end;
    }
  }

  private sealed class YjsCollectorTransport : IYjsTransport
  {
    public List<YjsOutboundMessage> Sent { get; } = [];
    public void Send(YjsOutboundMessage message) => Sent.Add(message);
  }

  private sealed class CapturingLogger : ILogSink
  {
    public List<string> Lines { get; } = [];

    public void Write(Severity severity, params object?[] args)
    {
      var text = string.Join(" ", args.Select(a => a is null ? "" : a is string s ? s : a is Exception ex ? ex.Message : JsonSerializer.Serialize(a)));
      Lines.Add($"{severity}: {text}");
    }
  }

  private sealed class FakeAdvisoryClient(bool locked, bool failFirst = false) : IPostgresAdvisoryClient
  {
    private bool failed;
    public List<object> Queries { get; } = [];
    public List<object> LeaderQueries { get; } = [];
    public List<string> SqlHistory { get; } = [];
    public int Ended { get; private set; }

    public event Action<Exception>? OnError;
    public event Action? OnEnd;

    public void EmitLost() => OnError?.Invoke(new IOException("lost"));

    public Task<SqlResult> QueryAsync(string sql, object?[]? values = null, int? timeoutMs = null)
    {
      SqlHistory.Add(sql);
      Queries.Add(new { sql, @params = values ?? [] });
      LeaderQueries.Add(new { text = sql, values, timeout = timeoutMs });

      if (failFirst && !failed)
      {
        failed = true;
        throw new IOException("connection terminated");
      }

      if (sql.Contains("pg_try_advisory_lock", StringComparison.Ordinal))
      {
        var row = new JsonObject { ["locked"] = locked };
        return Task.FromResult(new SqlResult([row], 1));
      }

      return Task.FromResult(new SqlResult([], 0));
    }

    public ValueTask DisposeAsync()
    {
      Ended++;
      OnEnd?.Invoke();
      return ValueTask.CompletedTask;
    }
  }

  private sealed class CustomTaskRunLock(Func<bool> allowRun, Action<int?> onHoldSeen, TaskCompletionSource closedTcs) : ISchedulerTaskRunLock
  {
    public int ClosedCount { get; private set; }

    public async Task<bool> RunExclusiveAsync(string taskName, Func<Task> run, int? holdMs = null)
    {
      onHoldSeen(holdMs);
      if (!allowRun()) return false;
      await run();
      return true;
    }

    public Task CloseAsync()
    {
      ClosedCount++;
      closedTcs.TrySetResult();
      return Task.CompletedTask;
    }
  }

  private sealed class FakeLeaderSession(string name, Func<string?> getHolder, Action<string?> setHolder) : ILeaderLockSession
  {
    private Action? lostHandler;

    public Task<bool> TryLockAsync()
    {
      var current = getHolder();
      if (current is null || current == name)
      {
        setHolder(name);
        return Task.FromResult(true);
      }
      return Task.FromResult(false);
    }

    public Task ReleaseAsync()
    {
      if (getHolder() == name) setHolder(null);
      return Task.CompletedTask;
    }

    public void OnLost(Action handler) => lostHandler = handler;

    public void Drop()
    {
      if (getHolder() == name) setHolder(null);
      lostHandler?.Invoke();
    }
  }

  private static async Task ReplayRoomOperationsAsync(IRealtime provider, JsonArray operations)
  {
    foreach (var entry in operations)
    {
      var args = entry!["args"]!.AsArray();
      string Arg0() => args[0]!.ToString();
      string Arg1() => args[1]!.ToString();
      object? value = null;
      try
      {
        switch (entry["op"]!.ToString())
        {
          case "createRoom":
            value = await provider.CreateRoom(Arg0(), args[1]!.Deserialize<RoomOptions>(JsonSerializerOptions.Web));
            break;
          case "joinRoom":
            await provider.JoinRoom(Arg0(), Arg1());
            break;
          case "leaveRoom":
            await provider.LeaveRoom(Arg0(), Arg1());
            break;
          case "getRooms":
            value = await provider.GetRooms();
            break;
          case "getPresence":
            var members = await provider.GetPresence(Arg0());
            Assert.All(members, m => Assert.NotEqual(default, m.JoinedAt));
            value = members.Select(m => m.ClientId).ToArray();
            break;
          case "sendTo":
            await provider.SendTo(Arg0(), Arg1(), args[2]);
            break;
          case "broadcast":
            await provider.Broadcast(Arg0(), Arg1(), args[2]);
            break;
          default:
            throw new NotSupportedException($"Unknown operation: {entry["op"]}");
        }

        Assert.Null(entry["error"]);
        var actual = JsonSerializer.SerializeToNode(value, JsonSerializerOptions.Web);
        Assert.True(JsonNode.DeepEquals(entry["result"], actual), $"expected {entry}, got {actual}");
      }
      catch (InvalidOperationException ex)
      {
        Assert.Equal(entry["error"]?.ToString(), ex.Message);
      }
    }
  }

  [Fact]
  public async Task SseRealtimeMatchesPublished()
  {
    await using var provider = new SseRealtimeProvider(new SseRealtimeConfig(Path: "/sse"), logger: new CapturingLogger());
    provider.OnJoinRequest(req =>
    {
      if (req.Room == "boom") throw new InvalidOperationException("guard exploded");
      return Task.FromResult(
        req.Room == "public" &&
        req.Auth["token"]?.ToString() == "ok" &&
        req.Headers?["x-test"]?.ToString() == "allow");
    });
    provider.OnMessage((roomId, clientId, ev, data) =>
    {
      _ = ev == "direct" ? provider.SendTo(clientId, ev, data) : provider.Broadcast(roomId, ev, data);
    });

    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    await using var app = builder.Build();
    provider.MapEndpoints(app);
    await app.StartAsync();

    JsonNode result;
    try
    {
      var endpoint = app.Urls.Single() + "/sse";
      result = await Published.RunJson(
        "realtime-scheduler-bonds.mjs",
        JsonSerializer.Serialize(new { mode = "realtime-sse", endpoint }));
    }
    finally
    {
      await app.StopAsync();
    }

    Assert.True(
      JsonNode.DeepEquals(result["expected"], result["actual"]),
      $"expected {result["expected"]}, got {result["actual"]}");

    await using var opsProvider = new SseRealtimeProvider(logger: new CapturingLogger());
    await ReplayRoomOperationsAsync(opsProvider, result["operations"]!.AsArray());
    await opsProvider.Close();
    await opsProvider.Close();
    Assert.Empty(await opsProvider.GetRooms());

    // Production CORS defaults: APP_ORIGIN picked up, else warns and falls back to "*".
    await using var prodOrigin = new SseRealtimeProvider(
      logger: new CapturingLogger(),
      environment: k => k switch { "NODE_ENV" => "production", "APP_ORIGIN" => "https://app.example.com", _ => null });
    Assert.Equal("https://app.example.com", prodOrigin.ResolvedCorsOrigin);

    var warnLog = new CapturingLogger();
    await using var prodFallback = new SseRealtimeProvider(
      logger: warnLog,
      environment: k => k == "NODE_ENV" ? "production" : null);
    Assert.Equal("*", prodFallback.ResolvedCorsOrigin);
    Assert.Contains(warnLog.Lines, l => l.Contains("corsOrigin defaulted to", StringComparison.Ordinal));
  }

  [Fact]
  public async Task SocketIoRealtimeMatchesPublished()
  {
    await using var provider = new SocketIoRealtimeProvider(logger: new CapturingLogger());
    provider.OnJoinRequest(req =>
    {
      if (req.Room == "error") throw new InvalidOperationException("boom");
      return Task.FromResult(
        req.Room != "private" &&
        req.Auth["ticket"]?.ToString() == "ok" &&
        req.Headers?["x-test"]?.ToString() == "allow");
    });
    provider.OnMessage((roomId, clientId, ev, data) =>
    {
      _ = ev == "direct" ? provider.SendTo(clientId, ev, data) : provider.Broadcast(roomId, ev, data);
    });

    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    await using var app = builder.Build();
    app.UseWebSockets();
    provider.MapEndpoints(app);
    await app.StartAsync();

    JsonNode result;
    try
    {
      var endpoint = app.Urls.Single().Replace("http://", "ws://", StringComparison.Ordinal) + "/socket.io/?EIO=4&transport=websocket";
      result = await Published.RunJson(
        "realtime-scheduler-bonds.mjs",
        JsonSerializer.Serialize(new { mode = "realtime-socketio", endpoint }));
    }
    finally
    {
      await app.StopAsync();
    }

    Assert.True(
      JsonNode.DeepEquals(result["expected"], result["actual"]),
      $"expected {result["expected"]}, got {result["actual"]}");

    await using var opsProvider = new SocketIoRealtimeProvider(logger: new CapturingLogger());
    await ReplayRoomOperationsAsync(opsProvider, result["operations"]!.AsArray());
    await opsProvider.Close();
    await opsProvider.Close();
    Assert.Empty(await opsProvider.GetRooms());
  }

  [Fact]
  public async Task YjsRealtimeMatchesPublished()
  {
    var pub = await Published.RunJson(
      "realtime-scheduler-bonds.mjs",
      JsonSerializer.Serialize(new { mode = "realtime-yjs" }));

    var greek = new string([(char)0x03B1, (char)0x03B2, (char)0x03B3]);
    var actualHashes = new[] { "alice", "bob", "user:123", greek }
      .Select(YjsRealtimeProvider.ClientIdToAwarenessId)
      .ToArray();
    Assert.True(
      JsonNode.DeepEquals(pub["hashes"], JsonSerializer.SerializeToNode(actualHashes)),
      $"expected {pub["hashes"]}, got {JsonSerializer.Serialize(actualHashes)}");

    var inputs = pub["inputs"]!;
    var updateA = Convert.FromBase64String(inputs["updateA"]!.GetValue<string>());
    var updateB = Convert.FromBase64String(inputs["updateB"]!.GetValue<string>());
    var awUpdateA = Convert.FromBase64String(inputs["awUpdateA"]!.GetValue<string>());
    var awUpdateB = Convert.FromBase64String(inputs["awUpdateB"]!.GetValue<string>());

    var transport = new YjsCollectorTransport();
    var connections = new List<string>();
    var disconnections = new List<object>();
    var appMessages = new List<object>();

    await using var provider = new YjsRealtimeProvider(new YjsRealtimeConfig(Transport: transport));
    provider.OnConnection((cid, _) => connections.Add(cid));
    provider.OnDisconnection((cid, reason) => disconnections.Add(new { cid, reason }));
    provider.OnMessage((roomId, cid, ev, data) => appMessages.Add(new { roomId, cid, ev, data = data?.DeepClone() }));

    var room = await provider.CreateRoom("collab", new RoomOptions(MaxClients: 2, Persistent: true, Metadata: new JsonObject { ["kind"] = "doc" }));
    await provider.JoinRoom(room.Id, "alice");
    var aliceJoinEvents = transport.Sent.Select(m => new { roomId = m.RoomId, clientId = m.ClientId, @event = m.Event, isBinary = m.Data is byte[] }).ToArray();
    transport.Sent.Clear();

    provider.ApplyInbound(new YjsInboundMessage(room.Id, "alice", YjsRealtimeProvider.UpdateEvent, updateA));
    provider.ApplyInbound(new YjsInboundMessage(room.Id, "alice", YjsRealtimeProvider.AwarenessEvent, awUpdateA));
    transport.Sent.Clear();

    await provider.JoinRoom(room.Id, "bob");
    var bobJoinEvents = transport.Sent.Select(m => new { roomId = m.RoomId, clientId = m.ClientId, @event = m.Event, isBinary = m.Data is byte[] }).ToArray();
    transport.Sent.Clear();

    string? fullError = null;
    try
    {
      await provider.JoinRoom(room.Id, "charlie");
    }
    catch (InvalidOperationException ex)
    {
      fullError = ex.Message;
    }

    provider.ApplyInbound(new YjsInboundMessage(room.Id, "bob", YjsRealtimeProvider.UpdateEvent, updateB));
    var afterBobUpdateRelays = transport.Sent.Select(m => new { roomId = m.RoomId, clientId = m.ClientId, @event = m.Event }).ToArray();
    transport.Sent.Clear();

    provider.ApplyInbound(new YjsInboundMessage(room.Id, "bob", YjsRealtimeProvider.AwarenessEvent, awUpdateB));
    transport.Sent.Clear();

    var presenceBeforeLeave = (await provider.GetPresence(room.Id))
      .Select(p => new { clientId = p.ClientId, awareness = p.Metadata?["awareness"]?.DeepClone() })
      .ToArray();

    var aw = provider.GetAwareness(room.Id)!;
    var peerIdsBefore = aw.GetStates().Keys.Where(id => id != aw.ClientId).ToArray();
    var awBeforeBase64 = Convert.ToBase64String(aw.EncodeUpdate(peerIdsBefore));

    provider.ApplyInbound(new YjsInboundMessage(room.Id, "alice", "chat:msg", new JsonObject { ["text"] = "yo" }));
    await provider.Broadcast(room.Id, "cursor:ping", new JsonObject { ["x"] = 3 });
    var broadcastRelays = transport.Sent.Select(m => new { roomId = m.RoomId, clientId = m.ClientId, @event = m.Event, data = m.Data }).ToArray();
    transport.Sent.Clear();

    string? nonBinaryError = null;
    try
    {
      await provider.Broadcast(room.Id, YjsRealtimeProvider.UpdateEvent, JsonValue.Create("not-uint8array"));
    }
    catch (ArgumentException ex)
    {
      nonBinaryError = ex.Message;
    }

    await provider.SendTo("bob", "dm", new JsonObject { ["hi"] = 1 });
    var sendToRelays = transport.Sent.Select(m => new { roomId = m.RoomId, clientId = m.ClientId, @event = m.Event, data = m.Data }).ToArray();
    transport.Sent.Clear();

    string? sendMissingError = null;
    try
    {
      await provider.SendTo("nobody", "dm", new JsonObject());
    }
    catch (InvalidOperationException ex)
    {
      sendMissingError = ex.Message;
    }

    await provider.LeaveRoom(room.Id, "alice");
    var awRemovalBytes = Assert.IsType<byte[]>(Assert.Single(transport.Sent).Data);
    var awRemovalBase64 = Convert.ToBase64String(awRemovalBytes);
    var leaveRelays = transport.Sent.Select(m => new { roomId = m.RoomId, clientId = m.ClientId, @event = m.Event, isBinary = m.Data is byte[] }).ToArray();
    transport.Sent.Clear();

    var presenceAfterLeave = (await provider.GetPresence(room.Id))
      .Select(p => new { clientId = p.ClientId, awareness = p.Metadata?["awareness"]?.DeepClone() })
      .ToArray();

    var docUpdateBase64 = Convert.ToBase64String(provider.GetDoc(room.Id)!.EncodeStateAsUpdate());
    await provider.Close();

    // Verify C#'s merged binary Yjs document & awareness updates decode cleanly in real Node.js yjs!
    var verified = await Published.RunJson(
      "realtime-scheduler-bonds.mjs",
      JsonSerializer.Serialize(new
      {
        mode = "realtime-yjs",
        verifySnapshot = new { docUpdateBase64, awBeforeBase64, awRemovalBase64 },
      }));

    Assert.Equal(2, verified["countBefore"]!.GetValue<int>());
    Assert.Equal(1, verified["countAfter"]!.GetValue<int>());

    var actual = JsonSerializer.SerializeToNode(new
    {
      roomId = room.Id,
      aliceJoinEvents,
      bobJoinEvents,
      fullError,
      afterBobUpdateRelays,
      presenceBeforeLeave,
      appMessages,
      broadcastRelays,
      nonBinaryError,
      sendToRelays,
      sendMissingError,
      leaveRelays,
      presenceAfterLeave,
      finalText = verified["text"]!.GetValue<string>(),
      finalMeta = verified["meta"],
      connections,
      disconnections,
    });

    Assert.True(
      JsonNode.DeepEquals(pub["expected"], actual),
      $"expected {pub["expected"]}, got {actual}");
  }

  [Fact]
  public async Task BullMqCronMatchesPublished()
  {
    var expected = await Published.RunJson(
      "realtime-scheduler-bonds.mjs",
      JsonSerializer.Serialize(new { mode = "cron-bullmq" }));

    var connConfigs = new[]
    {
      new BullMqRedisConnectionOptions(Host: "localhost", Port: 6379),
      new BullMqRedisConnectionOptions(Host: "h", Port: 6379, Tls: true),
      new BullMqRedisConnectionOptions(Host: "h", Port: 6379, Tls: false),
      new BullMqRedisConnectionOptions(Host: "redis.internal", Port: 6380, RejectUnauthorized: false, ServerName: "redis.internal"),
      new BullMqRedisConnectionOptions(Url: "rediss://redis.example.com:6380"),
      new BullMqRedisConnectionOptions(Host: "ignored", Url: "redis://account:secret-val@redis.internal:6380/4"),
      new BullMqRedisConnectionOptions(Url: "rediss://redis.internal:6380", Ca: "ROOT_CA"),
    };

    var resolvedConns = connConfigs
      .Select(BullMqCronProvider.ResolveConnection)
      .Select(r => new
      {
        host = r.Host,
        port = r.Port,
        username = r.Username,
        password = r.Password,
        db = r.Db,
        useTls = r.UseTls,
      })
      .ToArray();

    string? badUrlError = null;
    try
    {
      _ = BullMqCronProvider.ResolveConnection(new BullMqRedisConnectionOptions(Url: "http://bad-scheme:6379"));
    }
    catch (ArgumentException ex)
    {
      badUrlError = ex.Message;
    }

    var logs = new CapturingLogger();
    var onErrors = new List<string>();
    var backend = new InMemoryBullMqCronBackend();
    await using var provider = new BullMqCronProvider(
      new BullMqCronConfig(
        Connection: new BullMqRedisConnectionOptions(Url: "redis://user:top-secret-pw@redis.internal:6380/2"),
        QueueName: "app-cron",
        Timezone: "UTC",
        OnError: ex => onErrors.Add(ex.Message)),
      backend: backend,
      logger: logs);

    backend.SimulateConnectionError("worker", new InvalidOperationException("top-secret-pw connection refused"));
    var errorLogLeakedSecret = logs.Lines.Any(line => line.Contains("top-secret-pw", StringComparison.Ordinal));

    int initRuns = 0;
    var jobId = await provider.Schedule(
      "cleanup",
      "0 3 * * *",
      () =>
      {
        initRuns++;
        return Task.CompletedTask;
      },
      JsonSerializer.SerializeToElement(new { runOnInit = true, maxRuns = 5 }));

    var listAfterInit = (await provider.List())
      .Select(j => new
      {
        id = j.GetProperty("id").GetString(),
        name = j.GetProperty("name").GetString(),
        cron = j.GetProperty("cron").GetString(),
        status = j.GetProperty("status").GetString(),
        runCount = j.GetProperty("runCount").GetInt32(),
        hasLastRun = j.TryGetProperty("lastRun", out _),
        hasNextRun = j.TryGetProperty("nextRun", out _),
      })
      .ToArray();

    await backend.SimulateTickAsync("cleanup");
    await provider.Pause("cleanup");
    var pauseKeyStored = backend.StoreSnapshot.GetValueOrDefault("app-cron:cron-paused:cleanup");
    await backend.SimulateTickAsync("cleanup");

    var listWhilePaused = (await provider.List())
      .Select(j => new
      {
        status = j.GetProperty("status").GetString(),
        runCount = j.GetProperty("runCount").GetInt32(),
        hasNextRun = j.TryGetProperty("nextRun", out _),
      })
      .ToArray();

    await provider.Resume("cleanup");
    var pauseKeyAfterResume = backend.StoreSnapshot.GetValueOrDefault("app-cron:cron-paused:cleanup");
    await provider.RunNow("cleanup");

    var listAfterRunNow = (await provider.List())
      .Select(j => new
      {
        status = j.GetProperty("status").GetString(),
        runCount = j.GetProperty("runCount").GetInt32(),
      })
      .ToArray();

    await provider.Schedule("flaky", "* * * * *", () => throw new InvalidOperationException("private-db-dsn"));
    string? workerThrowMsg = null;
    try
    {
      await backend.SimulateTickAsync("flaky");
    }
    catch (InvalidOperationException ex)
    {
      workerThrowMsg = ex.Message;
    }

    backend.SeedOrphanScheduler("orphan", new BullMqRepeatOptions("* * * * *"));
    await provider.Cancel("orphan");
    var orphanRemoved = !backend.RegisteredSchedulers.ContainsKey("orphan");

    var notFoundErrors = new Dictionary<string, string?>();
    foreach (var op in new[] { "cancel", "pause", "resume", "runNow" })
    {
      try
      {
        switch (op)
        {
          case "cancel": await provider.Cancel("ghost"); break;
          case "pause": await provider.Pause("ghost"); break;
          case "resume": await provider.Resume("ghost"); break;
          case "runNow": await provider.RunNow("ghost"); break;
        }
        notFoundErrors[op] = null;
      }
      catch (InvalidOperationException ex)
      {
        notFoundErrors[op] = ex.Message;
      }
    }

    await provider.Cancel("cleanup");
    await provider.Cancel("flaky");
    await provider.Close();

    var actual = JsonSerializer.SerializeToNode(new
    {
      resolvedConns,
      badUrlError,
      onErrors,
      errorLogLeakedSecret,
      jobId,
      initRuns,
      listAfterInit,
      pauseKeyStored,
      listWhilePaused,
      pauseKeyAfterResume,
      listAfterRunNow,
      workerThrowMsg,
      orphanRemoved,
      notFoundErrors,
      closedBoth = backend.Closed,
    });

    Assert.True(
      JsonNode.DeepEquals(expected, actual),
      $"expected {expected}, got {actual}");
  }

  [Fact]
  public async Task PostgresSchedulerMatchesPublished()
  {
    var expected = await Published.RunJson(
      "realtime-scheduler-bonds.mjs",
      JsonSerializer.Serialize(new { mode = "scheduler-postgresql" }));

    var uberTask = (char)0x00FC + "ber-task";
    var keySamples = new[] { "", "a", "cleanup", "billing", "nightly-sweep", uberTask }
      .Select(name => new { name, key = PostgresSchedulerProvider.AdvisoryKeyForTask(name) })
      .ToArray();

    var silent = new CapturingLogger();

    // 1. Lock acquired -> run -> unlock
    var c1 = new FakeAdvisoryClient(locked: true);
    var lock1 = new PostgresTaskRunLock(
      new PostgresTaskRunLockOptions(ConnectionString: "postgres://example/db", LockClassId: 9, Connect: _ => Task.FromResult<IPostgresAdvisoryClient>(c1)),
      logger: silent);
    int ran1 = 0;
    var ok1 = await lock1.RunExclusiveAsync("cleanup", () => { ran1++; return Task.CompletedTask; });
    await lock1.CloseAsync();
    var okAfterClose = await lock1.RunExclusiveAsync("cleanup", () => { ran1++; return Task.CompletedTask; });

    // 2. Lock held elsewhere -> skip without unlock
    var c2 = new FakeAdvisoryClient(locked: false);
    var lock2 = new PostgresTaskRunLock(
      new PostgresTaskRunLockOptions(ConnectionString: "postgres://example/db", Connect: _ => Task.FromResult<IPostgresAdvisoryClient>(c2)),
      logger: silent);
    int ran2 = 0;
    var ok2 = await lock2.RunExclusiveAsync("cleanup", () => { ran2++; return Task.CompletedTask; });
    await lock2.CloseAsync();

    // 3. Lock query error: default skip vs RunUncoordinatedOnLockError
    var c3 = new FakeAdvisoryClient(locked: true, failFirst: true);
    var lock3 = new PostgresTaskRunLock(
      new PostgresTaskRunLockOptions(ConnectionString: "postgres://example/db", Connect: _ => Task.FromResult<IPostgresAdvisoryClient>(c3)),
      logger: silent);
    var ok3 = await lock3.RunExclusiveAsync("cleanup", () => Task.CompletedTask);
    await lock3.CloseAsync();

    var c4 = new FakeAdvisoryClient(locked: true, failFirst: true);
    var lock4 = new PostgresTaskRunLock(
      new PostgresTaskRunLockOptions(ConnectionString: "postgres://example/db", RunUncoordinatedOnLockError: true, Connect: _ => Task.FromResult<IPostgresAdvisoryClient>(c4)),
      logger: silent);
    int ran4 = 0;
    var ok4 = await lock4.RunExclusiveAsync("cleanup", () => { ran4++; return Task.CompletedTask; });
    await lock4.CloseAsync();

    // 4. Handler throws -> still unlocks & rethrows
    var c5 = new FakeAdvisoryClient(locked: true);
    var lock5 = new PostgresTaskRunLock(
      new PostgresTaskRunLockOptions(ConnectionString: "postgres://example/db", Connect: _ => Task.FromResult<IPostgresAdvisoryClient>(c5)),
      logger: silent);
    string? throwMsg = null;
    try
    {
      await lock5.RunExclusiveAsync("cleanup", () => throw new InvalidOperationException("boom"));
    }
    catch (InvalidOperationException ex)
    {
      throwMsg = ex.Message;
    }
    await lock5.CloseAsync();

    // 5. Validation errors + provider with deterministic fake clock & custom lock
    string? badStaggerError = null;
    try
    {
      _ = new PostgresSchedulerProvider(new PostgresSchedulerOptions(StaggerMs: -1), logger: silent);
    }
    catch (ArgumentException ex)
    {
      badStaggerError = ex.Message;
    }

    var clock = new ManualClock();
    bool allowRun = false;
    int? holdSeen = null;
    var lockClosedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var customLock = new CustomTaskRunLock(() => allowRun, h => holdSeen = h, lockClosedTcs);
    using var sched = new PostgresSchedulerProvider(
      new PostgresSchedulerOptions(StaggerMs: 0, Lock: customLock),
      clock: clock,
      logger: silent);

    string? badIntervalError = null;
    try
    {
      sched.Schedule(new ScheduledTask("bad", 0, () => Task.CompletedTask));
    }
    catch (ArgumentException ex)
    {
      badIntervalError = ex.Message;
    }

    int taskCalls = 0;
    sched.Schedule(new ScheduledTask("job", 100, () =>
    {
      taskCalls++;
      if (taskCalls == 2) throw new InvalidOperationException("task-fail");
      return Task.CompletedTask;
    }));

    sched.Start();
    clock.Advance(0);
    var statusWhenSkipped = sched.GetStatus("job")!.Value;

    allowRun = true;
    clock.Advance(100);
    var statusAfterWin = sched.GetStatus("job")!.Value;

    clock.Advance(100);
    var statusAfterFail = sched.GetStatus("job")!.Value;

    var unscheduled = new[] { sched.Unschedule("job"), sched.Unschedule("job") };
    sched.Stop();
    await lockClosedTcs.Task.WaitAsync(TimeSpan.FromSeconds(5));

    var actual = JsonSerializer.SerializeToNode(new
    {
      keySamples,
      ok1,
      ran1,
      c1Queries = c1.Queries,
      c1Ended = c1.Ended,
      okAfterClose,
      ok2,
      ran2,
      c2Unlocked = c2.SqlHistory.Any(s => s.Contains("pg_advisory_unlock", StringComparison.Ordinal)),
      ok3,
      ok4,
      ran4,
      throwMsg,
      c5Unlocked = c5.SqlHistory.Any(s => s.Contains("pg_advisory_unlock", StringComparison.Ordinal)),
      badStaggerError,
      badIntervalError,
      holdSeen,
      skippedTotalRuns = statusWhenSkipped.GetProperty("totalRuns").GetInt32(),
      skippedLastRunAt = statusWhenSkipped.GetProperty("lastRunAt").ValueKind == JsonValueKind.Null
        ? null
        : statusWhenSkipped.GetProperty("lastRunAt").GetString(),
      wonTotalRuns = statusAfterWin.GetProperty("totalRuns").GetInt32() >= 1,
      wonHasLastSuccess = statusAfterWin.GetProperty("lastSuccessAt").ValueKind != JsonValueKind.Null,
      failTotalFailures = statusAfterFail.GetProperty("totalFailures").GetInt32() >= 1,
      failLastError = statusAfterFail.GetProperty("lastError").GetString(),
      unscheduled,
      lockClosed = customLock.ClosedCount >= 1,
    });

    Assert.True(
      JsonNode.DeepEquals(expected, actual),
      $"expected {expected}, got {actual}");
  }

  [Fact]
  public async Task PostgresInstanceLeadershipMatchesPublished()
  {
    var expected = await Published.RunJson(
      "realtime-scheduler-bonds.mjs",
      JsonSerializer.Serialize(new { mode = "instance-leadership-postgresql" }));

    var silent = new CapturingLogger();

    // Missing DATABASE_URL error
    string? missingUrlError = null;
    try
    {
      var factory = PostgresInstanceLeadershipProvider.CreatePostgresLockFactory(
        new PostgresLeaderLockOptions(LockId: 42),
        logger: silent,
        env: _ => null);
      await factory();
    }
    catch (InvalidOperationException ex)
    {
      missingUrlError = ex.Message;
    }

    // PgLeaderLockSession SQL contract
    var clock = new ManualClock();
    var cLeader = new FakeAdvisoryClient(locked: true);
    var sLeader = new PgLeaderLockSession(cLeader, 42, clock, silent);
    var leaderLocked = await sLeader.TryLockAsync();
    await sLeader.ReleaseAsync();

    var cFollower = new FakeAdvisoryClient(locked: false);
    var sFollower = new PgLeaderLockSession(cFollower, 42, clock, silent);
    var f1 = await sFollower.TryLockAsync();
    var f2 = await sFollower.TryLockAsync();
    await sFollower.ReleaseAsync();

    var cLost = new FakeAdvisoryClient(locked: true);
    var sLost = new PgLeaderLockSession(cLost, 7, clock, silent);
    int lostCount = 0;
    sLost.OnLost(() => lostCount++);
    await sLost.TryLockAsync();
    cLost.EmitLost();
    cLost.EmitLost();
    await sLost.ReleaseAsync();

    // Two competing providers state machine using deterministic fake clock
    string? holder = null;
    var sessions = new Dictionary<string, FakeLeaderSession>(StringComparer.Ordinal);
    LeaderLockFactory MakeFactory(string name) => () =>
    {
      var sess = new FakeLeaderSession(name, () => holder, v => holder = v);
      sessions[name] = sess;
      return Task.FromResult<ILeaderLockSession>(sess);
    };

    var events = new List<string>();
    var leadClock = new ManualClock();
    await using var p1 = new PostgresInstanceLeadershipProvider(
      new PostgresLeadershipProviderOptions(MakeFactory("p1"), () => 50, LockId: 100),
      leadClock,
      silent);
    await using var p2 = new PostgresInstanceLeadershipProvider(
      new PostgresLeadershipProviderOptions(MakeFactory("p2"), () => 50, LockId: 100),
      leadClock,
      silent);

    var initialStates = new object[] { p1.IsLeader(), p1.State(), p2.IsLeader(), p2.State() };
    p1.Acquire(new LeadershipOptions(
      OnAcquired: () => { events.Add("p1:acquired"); return Task.CompletedTask; },
      OnLost: () => { events.Add("p1:lost"); return Task.CompletedTask; }));
    var afterP1Acquire = new object[] { p1.IsLeader(), p1.State() };

    p2.Acquire(new LeadershipOptions(
      OnAcquired: () => { events.Add("p2:acquired"); return Task.CompletedTask; },
      OnLost: () => { events.Add("p2:lost"); return Task.CompletedTask; }));
    var afterP2Contend = new object[] { p2.IsLeader(), p2.State() };

    // Advance 10ms before dropping p1 so p2's retry fires strictly before p1's retry.
    leadClock.Advance(10);
    sessions["p1"].Drop();
    var p1ImmediateAfterDrop = new object[] { p1.IsLeader(), p1.State() };

    leadClock.Advance(40);
    var afterFailover = new object[] { p1.IsLeader(), p2.IsLeader(), p2.State() };

    await p1.Release();
    await p2.Release();
    var afterRelease = new object[] { p1.IsLeader(), p1.State(), p2.IsLeader(), p2.State() };

    var actual = JsonSerializer.SerializeToNode(new
    {
      missingUrlError,
      leaderLocked,
      cLeaderQueries = cLeader.LeaderQueries,
      cLeaderEnded = cLeader.Ended,
      followerResults = new[] { f1, f2 },
      followerSetIdleCount = cFollower.SqlHistory.Count(s => s.Contains("idle_session_timeout", StringComparison.Ordinal)),
      lostCount,
      cLostSkippedUnlock = !cLost.SqlHistory.Any(s => s.Contains("pg_advisory_unlock", StringComparison.Ordinal)),
      cLostEnded = cLost.Ended,
      initialStates,
      afterP1Acquire,
      afterP2Contend,
      p1ImmediateAfterDrop,
      afterFailover,
      afterRelease,
      events,
    });

    Assert.True(
      JsonNode.DeepEquals(expected, actual),
      $"expected {expected}, got {actual}");
  }
}
