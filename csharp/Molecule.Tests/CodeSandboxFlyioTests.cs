using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Molecule.Core;

namespace Molecule.Tests;

public class CodeSandboxFlyioTests
{
  private static void AssertJsonEqual(JsonNode? expected, JsonNode? actual, string label)
  {
    var normalized = actual is null ? null : JsonNode.Parse(actual.ToJsonString());
    Assert.True(
      JsonNode.DeepEquals(expected, normalized),
      $"{label}:\nexpected: {expected?.ToJsonString()}\nactual:   {normalized?.ToJsonString()}");
  }

  private static JsonObject CaptureSync(Func<JsonNode?> action)
  {
    try
    {
      return new JsonObject { ["ok"] = true, ["value"] = action() };
    }
    catch (Exception ex)
    {
      return FormatError(ex);
    }
  }

  private static JsonObject CaptureVoidSync(Action action)
  {
    try
    {
      action();
      return new JsonObject { ["ok"] = true };
    }
    catch (Exception ex)
    {
      return FormatError(ex);
    }
  }

  private static async Task<JsonObject> CaptureAsync(Func<Task<JsonNode?>> action)
  {
    try
    {
      return new JsonObject { ["ok"] = true, ["value"] = await action() };
    }
    catch (Exception ex)
    {
      return FormatError(ex);
    }
  }

  private static async Task<JsonObject> CaptureVoidAsync(Func<Task> action)
  {
    try
    {
      await action();
      return new JsonObject { ["ok"] = true };
    }
    catch (Exception ex)
    {
      return FormatError(ex);
    }
  }

  private static JsonObject FormatError(Exception ex)
  {
    var obj = new JsonObject
    {
      ["ok"] = false,
      ["error"] = ex.Message
    };
    if (ex.Data["code"] is string dataCode) obj["code"] = dataCode;
    switch (ex)
    {
      case FlyApiError fa:
        obj["status"] = fa.Status;
        break;
      case SpriteApiException sa:
        obj["status"] = sa.StatusCode;
        break;
    }
    return obj;
  }

  private static async IAsyncEnumerable<byte[]> BytesStream(byte[] bytes, [EnumeratorCancellation] CancellationToken cancel = default)
  {
    await Task.CompletedTask;
    cancel.ThrowIfCancellationRequested();
    yield return bytes;
  }

  private static JsonObject ToDirEntryJson(SandboxDirEntry e)
  {
    var obj = new JsonObject
    {
      ["name"] = e.Name,
      ["type"] = e.Type
    };
    if (e.Size.HasValue) obj["size"] = e.Size.Value;
    if (e.SymlinkTarget is not null) obj["symlinkTarget"] = e.SymlinkTarget;
    return obj;
  }

  private static JsonObject ToExecJson(SandboxExecResult r) => new()
  {
    ["stdout"] = r.Stdout,
    ["stderr"] = r.Stderr,
    ["exitCode"] = r.ExitCode
  };

  // ==========================================================================
  // Fly.io In-Memory ObjectStore & Kestrel Machines API Stub
  // ==========================================================================

  private sealed class InMemoryFlyObjectStore(
    string bucket = "mol-tpl-bucket",
    string prefix = "molecule-sandbox-templates") : IFlyObjectStore
  {
    public ConcurrentDictionary<string, (byte[] Body, string LastModified)> Objects { get; } = new(StringComparer.Ordinal);
    public string Describe => $"memory://{bucket}/{prefix}";
    public string Bucket => bucket;
    public string Prefix => prefix;
    public bool SupportsPutStream => true;

    public Task<IReadOnlyList<FlyStoredObject>> ListAsync(string pfx, CancellationToken cancel = default)
    {
      IReadOnlyList<FlyStoredObject> res = Objects
        .Where(kv => kv.Key.StartsWith(pfx, StringComparison.Ordinal))
        .OrderBy(kv => kv.Key, StringComparer.Ordinal)
        .Select(kv => new FlyStoredObject(kv.Key, kv.Value.Body.LongLength, kv.Value.LastModified))
        .ToArray();
      return Task.FromResult(res);
    }

    public Task<FlyStoredObject?> HeadAsync(string key, CancellationToken cancel = default) =>
      Task.FromResult(Objects.TryGetValue(key, out var e)
        ? new FlyStoredObject(key, e.Body.LongLength, e.LastModified)
        : null);

    public Task<string?> GetTextAsync(string key, CancellationToken cancel = default) =>
      Task.FromResult(Objects.TryGetValue(key, out var e) ? Encoding.UTF8.GetString(e.Body) : null);

    public Task PutTextAsync(string key, string body, string contentType, CancellationToken cancel = default)
    {
      Objects[key] = (Encoding.UTF8.GetBytes(body), DateTimeOffset.UtcNow.ToString("O"));
      return Task.CompletedTask;
    }

    public Task RemoveAsync(IReadOnlyList<string> keys, CancellationToken cancel = default)
    {
      foreach (var k in keys) Objects.TryRemove(k, out _);
      return Task.CompletedTask;
    }

    public Task<string> PresignPutAsync(string key, int expiresInSeconds, CancellationToken cancel = default) =>
      Task.FromResult($"https://s3.stub.test/{bucket}/{Uri.EscapeDataString(key)}?op=put&exp={expiresInSeconds}");

    public Task<string> PresignGetAsync(string key, int expiresInSeconds, CancellationToken cancel = default) =>
      Task.FromResult($"https://s3.stub.test/{bucket}/{Uri.EscapeDataString(key)}?op=get&exp={expiresInSeconds}");

    public async Task PutStreamAsync(string key, IAsyncEnumerable<byte[]> body, long length, CancellationToken cancel = default)
    {
      using var ms = new MemoryStream();
      await foreach (var chunk in body.WithCancellation(cancel)) ms.Write(chunk);
      Objects[key] = (ms.ToArray(), DateTimeOffset.UtcNow.ToString("O"));
    }
  }

  private sealed class StubFlyApp(string name, string orgSlug, string network)
  {
    public string Name { get; } = name;
    public string OrgSlug { get; } = orgSlug;
    public string Network { get; } = network;
    public Dictionary<string, StubFlyMachine> Machines { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, StubFlyVolume> Volumes { get; } = new(StringComparer.Ordinal);
    public List<JsonObject> Policies { get; } = [];
    public List<JsonObject> IpAssignments { get; } = [];
  }

  private sealed class StubFlyMachine(string id, string name, string region, string state, JsonObject config)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public string Region { get; } = region;
    public string State { get; set; } = state;
    public string InstanceId { get; set; } = $"inst-{id}-1";
    public JsonObject Config { get; set; } = config;
    public List<JsonObject> Events { get; } = [];
  }

  private sealed class StubFlyVolume(string id, string name, int sizeGb, string region)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public int SizeGb { get; } = sizeGb;
    public string Region { get; } = region;
    public string? AttachedMachineId { get; set; }
  }

  private sealed class FlyStubState
  {
    public Dictionary<string, StubFlyApp> Apps { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, string> Files { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, byte[]> Spools { get; } = new(StringComparer.Ordinal);
    public int MachineSeq;
    public int VolSeq;
    public int PolicySeq;
    public int UpdateCount;
    public int PolicyCreateCount;
    public int IpAssignmentCount;
    public bool FailNextExec412Transient { get; set; }
    public bool FailNextExec412Real { get; set; }
    public bool NextDirectExtractTooBig { get; set; }
    public string EgressMode { get; set; } = "filtered";
  }

  private sealed class StubSourceSandbox(string id, Func<string, SandboxArchiveExportOptions, Task<SandboxArchiveDownload>>? exporter)
    : IExpiringArchiveExportSandbox
  {
    public string Id => id;
    public string Status => "running";
    public string PreviewUrl => "";
    public Task StartAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task SleepAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task WakeAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default) =>
      Task.FromResult(new SandboxExecResult("", "", 0));
    public Task<string> ReadFileAsync(string path, CancellationToken cancel = default) => Task.FromResult("");
    public Task WriteFileAsync(string path, string content, CancellationToken cancel = default) => Task.CompletedTask;
    public Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default) =>
      Task.FromResult<IReadOnlyList<SandboxDirEntry>>([]);
    public Task DeleteFileAsync(string path, CancellationToken cancel = default) => Task.CompletedTask;
    public string GetPreviewUrl(int? port = null) => "";
    public Action OnFileChange(Action<FileChangeEvent> cb) => static () => { };
    public Task<SandboxArchiveDownload> ExportArchiveAsync(string path, SandboxArchiveExportOptions options, CancellationToken cancel = default) =>
      exporter is not null ? exporter(path, options) : throw new NotSupportedException();
  }

  private sealed class StubNoExportSandbox(string id) : ICodeSandbox
  {
    public string Id => id;
    public string Status => "running";
    public string PreviewUrl => "";
    public Task StartAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task StopAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task SleepAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task WakeAsync(CancellationToken cancel = default) => Task.CompletedTask;
    public Task<SandboxExecResult> ExecAsync(string command, SandboxExecOptions? opts = null, CancellationToken cancel = default) =>
      Task.FromResult(new SandboxExecResult("", "", 0));
    public Task<string> ReadFileAsync(string path, CancellationToken cancel = default) => Task.FromResult("");
    public Task WriteFileAsync(string path, string content, CancellationToken cancel = default) => Task.CompletedTask;
    public Task<IReadOnlyList<SandboxDirEntry>> ReadDirAsync(string path, CancellationToken cancel = default) =>
      Task.FromResult<IReadOnlyList<SandboxDirEntry>>([]);
    public Task DeleteFileAsync(string path, CancellationToken cancel = default) => Task.CompletedTask;
    public string GetPreviewUrl(int? port = null) => "";
    public Action OnFileChange(Action<FileChangeEvent> cb) => static () => { };
  }

  private static async Task<(WebApplication App, int Port, string BaseUrl, FlyStubState State)> StartFlyStubAsync(InMemoryFlyObjectStore objectStore)
  {
    var state = new FlyStubState();
    var builder = WebApplication.CreateSlimBuilder();
    builder.Logging.ClearProviders();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();

    static async Task WriteJsonAsync(HttpContext ctx, int status, JsonNode? body)
    {
      ctx.Response.StatusCode = status;
      ctx.Response.ContentType = "application/json";
      if (body is not null) await ctx.Response.WriteAsync(body.ToJsonString());
    }

    static JsonObject MachineToJson(StubFlyMachine m, string? appName = null)
    {
      var eventsArr = new JsonArray();
      foreach (var ev in m.Events) eventsArr.Add(ev.DeepClone());
      var obj = new JsonObject
      {
        ["id"] = m.Id,
        ["name"] = m.Name,
        ["state"] = m.State,
        ["region"] = m.Region,
        ["instance_id"] = m.InstanceId,
        ["created_at"] = "2026-01-05T00:00:00Z",
        ["updated_at"] = "2026-01-05T00:00:01Z",
        ["config"] = m.Config.DeepClone(),
        ["events"] = eventsArr
      };
      if (appName is not null) obj["app_name"] = appName;
      return obj;
    }

    app.Run(async ctx =>
    {
      var method = ctx.Request.Method;
      var rawPath = Regex.Replace(ctx.Request.Path.Value ?? "/", @"^/v1", "");
      using var bodyMs = new MemoryStream();
      await ctx.Request.Body.CopyToAsync(bodyMs);
      var bodyText = Encoding.UTF8.GetString(bodyMs.ToArray());
      JsonObject? bodyJson = null;
      if (bodyText.StartsWith('{')) bodyJson = JsonNode.Parse(bodyText) as JsonObject;

      if (method == "GET" && rawPath == "/test-archive/ok.tar.gz")
      {
        var bytes = Encoding.UTF8.GetBytes("FAKE-GZIP-ARCHIVE-OK");
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/gzip";
        ctx.Response.ContentLength = bytes.Length;
        await ctx.Response.Body.WriteAsync(bytes);
        return;
      }
      if (method == "GET" && rawPath == "/test-archive/too-big.tar.gz")
      {
        var bytes = Encoding.UTF8.GetBytes("FAKE-GZIP-ARCHIVE-TOOBIG");
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/gzip";
        ctx.Response.ContentLength = bytes.Length;
        await ctx.Response.Body.WriteAsync(bytes);
        return;
      }

      if (method == "GET" && rawPath == "/apps")
      {
        var orgSlug = ctx.Request.Query["org_slug"].ToString();
        var arr = new JsonArray();
        foreach (var a in state.Apps.Values)
        {
          if (!string.IsNullOrEmpty(orgSlug) && a.OrgSlug != orgSlug) continue;
          arr.Add(new JsonObject
          {
            ["id"] = a.Name,
            ["name"] = a.Name,
            ["network"] = a.Network,
            ["organization"] = new JsonObject { ["slug"] = a.OrgSlug }
          });
        }
        await WriteJsonAsync(ctx, 200, new JsonObject { ["total_apps"] = arr.Count, ["apps"] = arr });
        return;
      }

      if (method == "POST" && rawPath == "/apps")
      {
        var name = bodyJson?["name"]?.GetValue<string>() ?? bodyJson?["app_name"]?.GetValue<string>() ?? "";
        if (state.Apps.ContainsKey(name))
        {
          await WriteJsonAsync(ctx, 422, new JsonObject { ["error"] = $"App {name} already exists" });
          return;
        }
        var org = bodyJson?["org_slug"]?.GetValue<string>() ?? "test-org";
        var net = bodyJson?["network"]?.GetValue<string>() ?? name;
        state.Apps[name] = new StubFlyApp(name, org, net);
        await WriteJsonAsync(ctx, 201, new JsonObject { ["id"] = name, ["name"] = name, ["network"] = net });
        return;
      }

      var orgMach = Regex.Match(rawPath, @"^/orgs/([^/]+)/machines$");
      if (method == "GET" && orgMach.Success)
      {
        var org = Uri.UnescapeDataString(orgMach.Groups[1].Value);
        var arr = new JsonArray();
        foreach (var a in state.Apps.Values)
        {
          if (a.OrgSlug != org) continue;
          foreach (var m in a.Machines.Values)
          {
            if (m.State == "destroyed") continue;
            arr.Add(MachineToJson(m, a.Name));
          }
        }
        await WriteJsonAsync(ctx, 200, new JsonObject { ["machines"] = arr, ["next_cursor"] = "" });
        return;
      }

      var appMatch = Regex.Match(rawPath, @"^/apps/([^/]+)(?:/(.*))?$");
      if (appMatch.Success)
      {
        var appName = Uri.UnescapeDataString(appMatch.Groups[1].Value);
        var sub = appMatch.Groups[2].Success ? appMatch.Groups[2].Value : "";
        if (appName == "trigger-500")
        {
          await WriteJsonAsync(ctx, 500, new JsonObject { ["error"] = "internal server error" });
          return;
        }
        if (!state.Apps.TryGetValue(appName, out var flyApp))
        {
          await WriteJsonAsync(ctx, 404, new JsonObject { ["error"] = $"App {appName} not found" });
          return;
        }

        if (sub == "" && method == "GET")
        {
          await WriteJsonAsync(ctx, 200, new JsonObject
          {
            ["id"] = flyApp.Name,
            ["name"] = flyApp.Name,
            ["network"] = flyApp.Network,
            ["organization"] = new JsonObject { ["slug"] = flyApp.OrgSlug }
          });
          return;
        }
        if (sub == "" && method == "DELETE")
        {
          state.Apps.Remove(appName);
          ctx.Response.StatusCode = 202;
          return;
        }

        if (sub == "network_policies")
        {
          if (method == "GET")
          {
            if (state.EgressMode == "drift")
            {
              await WriteJsonAsync(ctx, 200, new JsonArray
              {
                new JsonObject
                {
                  ["id"] = "pol-drift",
                  ["name"] = FlyioCodeSandboxProvider.DefaultEgressPolicyName,
                  ["rules"] = new JsonArray
                  {
                    new JsonObject
                    {
                      ["action"] = "allow",
                      ["direction"] = "egress",
                      ["ports"] = new JsonArray
                      {
                        new JsonObject { ["protocol"] = "tcp", ["port"] = 443 },
                        new JsonObject { ["protocol"] = "tcp", ["port"] = 9999 }
                      }
                    }
                  }
                }
              });
              return;
            }
            var arr = new JsonArray();
            foreach (var p in flyApp.Policies) arr.Add(p.DeepClone());
            await WriteJsonAsync(ctx, 200, arr);
            return;
          }
          if (method == "POST")
          {
            var id = bodyJson?["id"]?.GetValue<string>() ?? $"pol-{++state.PolicySeq}";
            var pol = (JsonObject)(bodyJson?.DeepClone() ?? new JsonObject());
            pol["id"] = id;
            var name = pol["name"]?.GetValue<string>();
            var existingIdx = flyApp.Policies.FindIndex(p => p["id"]?.GetValue<string>() == id || p["name"]?.GetValue<string>() == name);
            if (existingIdx >= 0) flyApp.Policies[existingIdx] = pol;
            else flyApp.Policies.Add(pol);
            state.PolicyCreateCount++;
            await WriteJsonAsync(ctx, 200, pol.DeepClone());
            return;
          }
        }
        if (sub.StartsWith("network_policies/", StringComparison.Ordinal) && method == "DELETE")
        {
          var polId = Uri.UnescapeDataString(sub["network_policies/".Length..]);
          flyApp.Policies.RemoveAll(p => p["id"]?.GetValue<string>() == polId);
          ctx.Response.StatusCode = 204;
          return;
        }

        if (sub == "ip_assignments")
        {
          if (method == "GET")
          {
            var arr = new JsonArray();
            foreach (var ip in flyApp.IpAssignments) arr.Add(ip.DeepClone());
            await WriteJsonAsync(ctx, 200, new JsonObject { ["ips"] = arr });
            return;
          }
          if (method == "POST")
          {
            var ipType = bodyJson?["type"]?.GetValue<string>() ?? "private_v6";
            var ipObj = new JsonObject
            {
              ["ip"] = ipType == "private_v6" ? "fdaa:0:1::1" : "66.241.124.1",
              ["type"] = ipType,
              ["region"] = bodyJson?["region"]?.GetValue<string>() ?? "global"
            };
            if (bodyJson?["network"]?.GetValue<string>() is string nw) ipObj["network"] = nw;
            flyApp.IpAssignments.Add(ipObj);
            state.IpAssignmentCount++;
            await WriteJsonAsync(ctx, 201, ipObj.DeepClone());
            return;
          }
        }
        if (sub.StartsWith("ip_assignments/", StringComparison.Ordinal) && method == "DELETE")
        {
          var ip = Uri.UnescapeDataString(sub["ip_assignments/".Length..]);
          flyApp.IpAssignments.RemoveAll(x => x["ip"]?.GetValue<string>() == ip);
          ctx.Response.StatusCode = 204;
          return;
        }

        if (sub == "volumes")
        {
          if (method == "GET")
          {
            var arr = new JsonArray();
            foreach (var v in flyApp.Volumes.Values)
            {
              arr.Add(new JsonObject
              {
                ["id"] = v.Id,
                ["name"] = v.Name,
                ["state"] = "created",
                ["size_gb"] = v.SizeGb,
                ["region"] = v.Region,
                ["attached_machine_id"] = v.AttachedMachineId
              });
            }
            await WriteJsonAsync(ctx, 200, arr);
            return;
          }
          if (method == "POST")
          {
            var id = $"vol_{++state.VolSeq:D6}";
            var vol = new StubFlyVolume(
              id,
              bodyJson?["name"]?.GetValue<string>() ?? "vol",
              bodyJson?["size_gb"]?.GetValue<int>() ?? 10,
              bodyJson?["region"]?.GetValue<string>() ?? "iad");
            flyApp.Volumes[id] = vol;
            await WriteJsonAsync(ctx, 201, new JsonObject
            {
              ["id"] = vol.Id,
              ["name"] = vol.Name,
              ["state"] = "created",
              ["size_gb"] = vol.SizeGb,
              ["region"] = vol.Region,
              ["attached_machine_id"] = null
            });
            return;
          }
        }
        if (sub.StartsWith("volumes/", StringComparison.Ordinal))
        {
          var volId = Uri.UnescapeDataString(sub["volumes/".Length..]);
          if (method == "GET")
          {
            if (!flyApp.Volumes.TryGetValue(volId, out var v))
            {
              await WriteJsonAsync(ctx, 404, new JsonObject { ["error"] = "volume not found" });
              return;
            }
            await WriteJsonAsync(ctx, 200, new JsonObject
            {
              ["id"] = v.Id,
              ["name"] = v.Name,
              ["state"] = "created",
              ["size_gb"] = v.SizeGb,
              ["region"] = v.Region,
              ["attached_machine_id"] = v.AttachedMachineId
            });
            return;
          }
          if (method == "DELETE")
          {
            flyApp.Volumes.Remove(volId);
            await WriteJsonAsync(ctx, 200, new JsonObject { ["id"] = volId, ["state"] = "destroyed" });
            return;
          }
        }

        if (sub == "machines")
        {
          if (method == "GET")
          {
            var arr = new JsonArray();
            foreach (var m in flyApp.Machines.Values.Where(m => m.State != "destroyed"))
              arr.Add(MachineToJson(m));
            await WriteJsonAsync(ctx, 200, arr);
            return;
          }
          if (method == "POST")
          {
            var id = $"mach{++state.MachineSeq:D8}";
            var skipLaunch = bodyJson?["skip_launch"]?.GetValue<bool>() == true;
            var cfg = (JsonObject)(bodyJson?["config"]?.DeepClone() ?? new JsonObject());
            var m = new StubFlyMachine(
              id,
              bodyJson?["name"]?.GetValue<string>() ?? id,
              bodyJson?["region"]?.GetValue<string>() ?? "iad",
              skipLaunch ? "stopped" : "started",
              cfg);
            m.Events.Add(new JsonObject { ["type"] = "launch", ["status"] = "created", ["timestamp"] = 1700000000000L });
            if (!skipLaunch)
              m.Events.Add(new JsonObject { ["type"] = "start", ["status"] = "started", ["timestamp"] = 1700000001000L });
            if (cfg["mounts"] is JsonArray mounts)
            {
              foreach (var mt in mounts)
              {
                var vid = (mt as JsonObject)?["volume"]?.GetValue<string>();
                if (vid is not null && flyApp.Volumes.TryGetValue(vid, out var vol))
                  vol.AttachedMachineId = id;
              }
            }
            flyApp.Machines[id] = m;
            await WriteJsonAsync(ctx, 200, MachineToJson(m));
            return;
          }
        }

        var machMatch = Regex.Match(sub, @"^machines/([^/]+)(?:/(.*))?$");
        if (machMatch.Success)
        {
          var machineId = Uri.UnescapeDataString(machMatch.Groups[1].Value);
          var mSub = machMatch.Groups[2].Success ? machMatch.Groups[2].Value : "";
          if (machineId == "trigger-500")
          {
            await WriteJsonAsync(ctx, 500, new JsonObject { ["error"] = "machine backend error" });
            return;
          }
          if (!flyApp.Machines.TryGetValue(machineId, out var m))
          {
            await WriteJsonAsync(ctx, 404, new JsonObject { ["error"] = $"machine {machineId} not found" });
            return;
          }

          if (mSub == "" && method == "GET")
          {
            await WriteJsonAsync(ctx, 200, MachineToJson(m));
            return;
          }
          if (mSub == "" && method == "POST")
          {
            if (bodyJson?["config"] is JsonObject newCfg) m.Config = (JsonObject)newCfg.DeepClone();
            m.State = bodyJson?["skip_launch"]?.GetValue<bool>() == true ? "stopped" : "started";
            m.InstanceId = $"inst-{m.Id}-2";
            state.UpdateCount++;
            await WriteJsonAsync(ctx, 200, MachineToJson(m));
            return;
          }
          if (mSub == "" && method == "DELETE")
          {
            m.State = "destroyed";
            foreach (var v in flyApp.Volumes.Values)
              if (v.AttachedMachineId == m.Id) v.AttachedMachineId = null;
            await WriteJsonAsync(ctx, 200, new JsonObject { ["ok"] = true });
            return;
          }
          if (mSub == "start" && method == "POST")
          {
            m.State = "started";
            m.Events.Add(new JsonObject { ["type"] = "start", ["status"] = "started", ["timestamp"] = 1700000002000L });
            await WriteJsonAsync(ctx, 200, new JsonObject { ["ok"] = true });
            return;
          }
          if (mSub == "stop" && method == "POST")
          {
            m.State = "stopped";
            await WriteJsonAsync(ctx, 200, new JsonObject { ["ok"] = true });
            return;
          }
          if (mSub == "suspend" && method == "POST")
          {
            m.State = "suspended";
            await WriteJsonAsync(ctx, 200, new JsonObject { ["ok"] = true });
            return;
          }
          if (mSub == "wait" && method == "GET")
          {
            await WriteJsonAsync(ctx, 200, new JsonObject { ["ok"] = true });
            return;
          }
          if (mSub == "exec" && method == "POST")
          {
            if (state.FailNextExec412Transient)
            {
              state.FailNextExec412Transient = false;
              await WriteJsonAsync(ctx, 412, new JsonObject { ["error"] = "failed_precondition: exec request failed" });
              return;
            }
            if (state.FailNextExec412Real)
            {
              state.FailNextExec412Real = false;
              await WriteJsonAsync(ctx, 412, new JsonObject { ["error"] = "failed_precondition: invalid state" });
              return;
            }
            var cmdArr = (bodyJson?["command"] as JsonArray)?.Select(x => x?.GetValue<string>() ?? "").ToArray() ?? [];
            var rawCmd = cmdArr.Length >= 3 && cmdArr[0] == "sh" && cmdArr[1] == "-c" ? cmdArr[2] : string.Join(' ', cmdArr);
            string FileKey(string p) => $"{appName}:{machineId}:{p}";

            (int ExitCode, string Stdout, string Stderr) EvaluatePayload(string script)
            {
              if (script.Contains("net.createConnection", StringComparison.Ordinal) || script.Contains("net.connect", StringComparison.Ordinal))
              {
                var ec = state.EgressMode == "open" ? 9 : 0;
                return (ec, ec == 9 ? "reached 1.1.1.1:443\n" : "", "");
              }
              if (script.Contains("__REJECTION__", StringComparison.Ordinal))
                return (0, "", "Rejection([Some(\"timeout\")])");
              if (script.Contains("curl ", StringComparison.Ordinal) && script.Contains("?op=put", StringComparison.Ordinal))
              {
                var mKey = Regex.Match(script, @"https://s3\.stub\.test/[^/]+/([^?'""\s]+)\?op=put");
                if (mKey.Success)
                {
                  var decodedKey = Uri.UnescapeDataString(mKey.Groups[1].Value);
                  objectStore.Objects[decodedKey] = (Encoding.UTF8.GetBytes("FAKE-FLY-TEMPLATE-TAR-GZ"), DateTimeOffset.UtcNow.ToString("O"));
                }
                return (0, "", "");
              }
              if (script.Contains("curl ", StringComparison.Ordinal) && (script.Contains("?op=get", StringComparison.Ordinal) || script.Contains("/test-archive/", StringComparison.Ordinal)))
              {
                if (script.Contains("too-big.tar.gz", StringComparison.Ordinal) || state.NextDirectExtractTooBig)
                {
                  state.NextDirectExtractTooBig = false;
                  return (65, "", "archive too large");
                }
                return (0, "", "");
              }
              if (script.Contains("__ECHO_BOTH__", StringComparison.Ordinal))
                return (0, "fly-out\n", "fly-err\n");
              if (script.Contains("__ECHO_DETACHED__", StringComparison.Ordinal))
                return (0, "detached-out\n", "detached-err\n");
              var mCat = Regex.Match(script, @"^cat '([^']+)'$", RegexOptions.Multiline);
              if (mCat.Success)
              {
                var p = mCat.Groups[1].Value;
                if (state.Files.TryGetValue(FileKey(p), out var content))
                  return (0, content, "");
                return (1, "", $"cat: {p}: No such file or directory");
              }
              if (script.Contains("base64 -d > ", StringComparison.Ordinal))
              {
                var mWrite = Regex.Match(script, @"(?:printf %s|echo) '([^']*)' \| base64 -d > '([^']+)'");
                if (mWrite.Success)
                  state.Files[FileKey(mWrite.Groups[2].Value)] = Encoding.UTF8.GetString(Convert.FromBase64String(mWrite.Groups[1].Value));
                return (0, "", "");
              }
              if (script.Contains("ls -la --time-style=+%s ", StringComparison.Ordinal))
              {
                if (script.Contains("/missing", StringComparison.Ordinal))
                  return (2, "", "ls: cannot access '/missing/': No such file or directory");
                var listOut = string.Join('\n', [
                  "total 8",
                  "drwxr-xr-x 2 root root 4096 1700000000 .",
                  "drwxr-xr-x 3 root root 4096 1700000000 ..",
                  "drwxr-xr-x 2 root root 4096 1700000001 app",
                  "-rw-r--r-- 1 root root 11 1700000002 hello.txt",
                  "lrwxrwxrwx 1 root root 9 1700000003 sym.txt -> hello.txt"
                ]) + "\n";
                return (0, listOut, "");
              }
              if (script.Contains("rm -rf ", StringComparison.Ordinal))
              {
                var mRm = Regex.Match(script, @"rm -rf '([^']+)'");
                if (mRm.Success) state.Files.Remove(FileKey(mRm.Groups[1].Value));
                return (0, "", "");
              }
              return (0, "ok\n", "");
            }

            if (rawCmd.Contains("/tmp/.mol-exec/", StringComparison.Ordinal) && rawCmd.Contains("base64 -d", StringComparison.Ordinal))
            {
              var mTrunc = Regex.Match(rawCmd, @"printf %s '([^']*)' \| base64 -d > (/tmp/\.mol-exec/[^\s;&]+)");
              if (mTrunc.Success)
              {
                state.Spools[FileKey(mTrunc.Groups[2].Value)] = Convert.FromBase64String(mTrunc.Groups[1].Value);
                await WriteJsonAsync(ctx, 200, new JsonObject { ["exit_code"] = 0, ["stdout"] = "", ["stderr"] = "" });
                return;
              }
              var mApp = Regex.Match(rawCmd, @"printf %s '([^']*)' \| base64 -d >> (/tmp/\.mol-exec/[^\s;&]+)");
              if (mApp.Success)
              {
                var prev = state.Spools.GetValueOrDefault(FileKey(mApp.Groups[2].Value), []);
                var next = Convert.FromBase64String(mApp.Groups[1].Value);
                var combined = new byte[prev.Length + next.Length];
                Buffer.BlockCopy(prev, 0, combined, 0, prev.Length);
                Buffer.BlockCopy(next, 0, combined, prev.Length, next.Length);
                state.Spools[FileKey(mApp.Groups[2].Value)] = combined;
                await WriteJsonAsync(ctx, 200, new JsonObject { ["exit_code"] = 0, ["stdout"] = "", ["stderr"] = "" });
                return;
              }
            }

            if (rawCmd.Contains("nohup sh -c", StringComparison.Ordinal) && rawCmd.Contains("mol-exec-done", StringComparison.Ordinal))
            {
              var mLaunch = Regex.Match(rawCmd, @"sh (/tmp/\.mol-exec/([a-f0-9]+)\.sh) > (/tmp/\.mol-exec/[a-f0-9]+\.out) 2> (/tmp/\.mol-exec/[a-f0-9]+\.err)");
              if (mLaunch.Success)
              {
                var scriptBody = Encoding.UTF8.GetString(state.Spools.GetValueOrDefault(FileKey(mLaunch.Groups[1].Value), []));
                var runId = mLaunch.Groups[2].Value;
                var (ec, oStr, eStr) = EvaluatePayload(scriptBody);
                var oBuf = Encoding.UTF8.GetBytes(oStr);
                var eBuf = Encoding.UTF8.GetBytes(eStr);
                state.Spools[FileKey(mLaunch.Groups[3].Value)] = oBuf;
                state.Spools[FileKey(mLaunch.Groups[4].Value)] = eBuf;
                await WriteJsonAsync(ctx, 200, new JsonObject
                {
                  ["exit_code"] = 0,
                  ["stdout"] = $"{runId}\nmol-exec-done {ec} {oBuf.Length} {eBuf.Length}\n",
                  ["stderr"] = ""
                });
                return;
              }
            }

            var mTail = Regex.Match(rawCmd.Trim(), @"^tail -c \+(\d+) (/tmp/\.mol-exec/[^\s]+) 2>/dev/null \| head -c (\d+) \| base64 -w0$");
            if (mTail.Success)
            {
              var offset = int.Parse(mTail.Groups[1].Value) - 1;
              var buf = state.Spools.GetValueOrDefault(FileKey(mTail.Groups[2].Value), []);
              var want = int.Parse(mTail.Groups[3].Value);
              var len = Math.Max(0, Math.Min(want, buf.Length - offset));
              var b64 = Convert.ToBase64String(buf, offset, len);
              await WriteJsonAsync(ctx, 200, new JsonObject { ["exit_code"] = 0, ["stdout"] = b64, ["stderr"] = "" });
              return;
            }

            if (rawCmd.StartsWith("rm -f /tmp/.mol-exec/", StringComparison.Ordinal))
            {
              await WriteJsonAsync(ctx, 200, new JsonObject { ["exit_code"] = 0, ["stdout"] = "", ["stderr"] = "" });
              return;
            }

            var eval = EvaluatePayload(rawCmd);
            await WriteJsonAsync(ctx, 200, new JsonObject
            {
              ["exit_code"] = eval.ExitCode,
              ["stdout"] = eval.Stdout,
              ["stderr"] = eval.Stderr
            });
            return;
          }
        }
      }

      await WriteJsonAsync(ctx, 404, new JsonObject { ["error"] = $"Unhandled Fly stub route: {method} {rawPath}" });
    });

    await app.StartAsync();
    var uri = new Uri(app.Urls.First());
    return (app, uri.Port, $"http://127.0.0.1:{uri.Port}/v1", state);
  }

  [Fact]
  public async Task FlyioCodeSandboxMatchesPublishedContract()
  {
    var expected = await Published.RunJson("code-sandbox-flyio.mjs", "{\"mode\":\"flyio\"}");

    // 1. Pure helpers
    Assert.Equal(expected["ids"]!["encoded"]!.GetValue<string>(), FlyioCodeSandboxProvider.ToSandboxId("my-app", "mach123"));
    var parsedValid = FlyioCodeSandboxProvider.ParseSandboxId("my-app:mach123");
    Assert.Equal(expected["ids"]!["parsedValid"]!["app"]!.GetValue<string>(), parsedValid.App);
    Assert.Equal(expected["ids"]!["parsedValid"]!["machineId"]!.GetValue<string>(), parsedValid.MachineId);
    AssertJsonEqual(expected["ids"]!["parsedNoColon"], CaptureSync(() => { var p = FlyioCodeSandboxProvider.ParseSandboxId("invalid"); return new JsonObject { ["app"] = p.App, ["machineId"] = p.MachineId }; }), "ids.parsedNoColon");
    AssertJsonEqual(expected["ids"]!["parsedBadApp"], CaptureSync(() => { var p = FlyioCodeSandboxProvider.ParseSandboxId("../bad:mach123"); return new JsonObject { ["app"] = p.App, ["machineId"] = p.MachineId }; }), "ids.parsedBadApp");

    var ns = FlyioCodeSandboxProvider.AppNameNamespace("mol-sandbox");
    Assert.Equal(expected["ids"]!["namespaceValid"]!["prefix"]!.GetValue<string>(), ns.Prefix);
    Assert.Equal(expected["ids"]!["namespaceValid"]!["hashedPrefix"]!.GetValue<string>(), ns.HashedPrefix);
    AssertJsonEqual(expected["ids"]!["namespaceValid"]!["searchPrefixes"], JsonSerializer.SerializeToNode(ns.SearchPrefixes), "ids.searchPrefixes");
    Assert.Equal(expected["ids"]!["appShort"]!.GetValue<string>(), FlyioCodeSandboxProvider.AppNameForProject("mol-sandbox", "proj_42"));
    var appLong = FlyioCodeSandboxProvider.AppNameForProject("mol-sandbox", new string('a', 80));
    Assert.Equal(expected["ids"]!["appLong"]!.GetValue<string>(), appLong);
    Assert.Equal(expected["ids"]!["appLongLen"]!.GetValue<int>(), appLong.Length);
    var nsBad = FlyioCodeSandboxProvider.AppNameNamespace("!!!");
    Assert.Equal(expected["ids"]!["appBadPrefix"]!["value"]!["prefix"]!.GetValue<string>(), nsBad.Prefix);

    Assert.Equal(expected["ids"]!["states"]!["started"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("started"));
    Assert.Equal(expected["ids"]!["states"]!["suspended"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("suspended"));
    Assert.Equal(expected["ids"]!["states"]!["stopped"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("stopped"));
    Assert.Equal(expected["ids"]!["states"]!["created"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("created"));
    Assert.Equal(expected["ids"]!["states"]!["starting"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("starting"));
    Assert.Equal(expected["ids"]!["states"]!["failed"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("failed"));
    Assert.Equal(expected["ids"]!["states"]!["unknown"]!.GetValue<string>(), FlyioCodeSandboxProvider.MapMachineState("weird"));
    Assert.Equal(expected["ids"]!["isFailed"]!["failed"]!.GetValue<bool>(), FlyioCodeSandboxProvider.IsFailedState("failed"));
    Assert.Equal(expected["ids"]!["isFailed"]!["launchFailed"]!.GetValue<bool>(), FlyioCodeSandboxProvider.IsFailedState("launch_failed"));
    Assert.Equal(expected["ids"]!["isFailed"]!["stopped"]!.GetValue<bool>(), FlyioCodeSandboxProvider.IsFailedState("stopped"));

    // Utilities
    AssertJsonEqual(
      expected["utilities"]!["envExports"],
      JsonSerializer.SerializeToNode(FlyioCodeSandboxProvider.RenderEnvExports(new Dictionary<string, string> { ["GOOD_KEY"] = "a'b", ["NUM_1"] = "42" })),
      "utilities.envExports");
    AssertJsonEqual(
      expected["utilities"]!["envExportsBadKey"],
      CaptureSync(() => JsonSerializer.SerializeToNode(FlyioCodeSandboxProvider.RenderEnvExports(new Dictionary<string, string> { ["bad-key"] = "x" }))),
      "utilities.envExportsBadKey");
    Assert.Equal(expected["utilities"]!["normUrlNoPath"]!.GetValue<string>(), FlyApiClient.NormalizeApiUrl("https://api.machines.dev"));
    Assert.Equal(expected["utilities"]!["normUrlWithV1"]!.GetValue<string>(), FlyApiClient.NormalizeApiUrl("https://api.machines.dev/v1/"));
    Assert.Equal(expected["utilities"]!["normUrlInternal"]!.GetValue<string>(), FlyApiClient.NormalizeApiUrl("http://_api.internal:4280"));
    Assert.Equal(expected["utilities"]!["retryable"]!["s429"]!.GetValue<bool>(), FlyApiClient.IsRetryableStatus(429));
    Assert.Equal(expected["utilities"]!["retryable"]!["s500"]!.GetValue<bool>(), FlyApiClient.IsRetryableStatus(500));
    Assert.Equal(expected["utilities"]!["retryable"]!["s503"]!.GetValue<bool>(), FlyApiClient.IsRetryableStatus(503));
    Assert.Equal(expected["utilities"]!["retryable"]!["s404"]!.GetValue<bool>(), FlyApiClient.IsRetryableStatus(404));
    Assert.Equal(expected["utilities"]!["retryable"]!["s412"]!.GetValue<bool>(), FlyApiClient.IsRetryableStatus(412));
    Assert.Equal(expected["utilities"]!["retryDelay"]!["headerSeconds"]!.GetValue<int>(), FlyApiClient.RetryDelayMs(0, "5"));
    Assert.Equal(expected["utilities"]!["retryDelay"]!["headerZero"]!.GetValue<int>(), FlyApiClient.RetryDelayMs(0, "0"));
    Assert.Equal(expected["utilities"]!["retryDelay"]!["backoff0"]!.GetValue<int>(), FlyApiClient.RetryDelayMs(0, null));
    Assert.Equal(expected["utilities"]!["retryDelay"]!["backoff1"]!.GetValue<int>(), FlyApiClient.RetryDelayMs(1, null));

    Assert.Equal(
      expected["utilities"]!["execPrecondition"]!["transientDropped"]!.GetValue<bool>(),
      FlyioCodeSandboxProvider.IsTransientExecPrecondition(new FlyApiError("POST", "/exec", 412, "failed_precondition: exec request failed")));
    Assert.Equal(
      expected["utilities"]!["execPrecondition"]!["notRunningWarm"]!.GetValue<bool>(),
      FlyioCodeSandboxProvider.IsTransientExecPrecondition(new FlyApiError("POST", "/exec", 412, "failed_precondition: machine not running"), "started"));
    Assert.Equal(
      expected["utilities"]!["execPrecondition"]!["notRunningCold"]!.GetValue<bool>(),
      FlyioCodeSandboxProvider.IsTransientExecPrecondition(new FlyApiError("POST", "/exec", 412, "failed_precondition: machine not running"), "stopped"));
    Assert.Equal(expected["utilities"]!["execPrecondition"]!["warmingStarted"]!.GetValue<bool>(), FlyioCodeSandboxProvider.IsMachineWarmingUp("started"));
    Assert.Equal(expected["utilities"]!["execPrecondition"]!["warmingStopped"]!.GetValue<bool>(), FlyioCodeSandboxProvider.IsMachineWarmingUp("stopped"));

    AssertJsonEqual(expected["utilities"]!["toExecResultNormal"], ToExecJson(FlyioCodeSandboxProvider.ToExecResult(new FlySandboxExecResponse("hi", "", 0, null))), "utilities.toExecResultNormal");
    AssertJsonEqual(expected["utilities"]!["toExecResultRejection"], ToExecJson(FlyioCodeSandboxProvider.ToExecResult(new FlySandboxExecResponse("", "Rejection([Some(\"err\")])", 0, null))), "utilities.toExecResultRejection");
    Assert.Equal(
      expected["utilities"]!["buildScriptWithCwdAndEnv"]!.GetValue<string>(),
      FlyioCodeSandboxProvider.BuildScript("echo hi", new SandboxExecOptions(Cwd: "/workspace/app", Env: new Dictionary<string, string> { ["K"] = "v" }), "/workspace"));

    // Flycast helpers
    Assert.Equal(expected["flycast"]!["host"]!.GetValue<string>(), FlyioCodeSandboxProvider.FlycastHost("db-app"));
    var parsedSvc = FlyioCodeSandboxProvider.ParsePrivateServices("db-app:5432, db-app:5432, redis-app:6379")!;
    AssertJsonEqual(
      expected["flycast"]!["parsed"],
      new JsonArray(parsedSvc.Select(s => new JsonObject { ["app"] = s.App, ["port"] = s.Port }).ToArray()),
      "flycast.parsed");
    AssertJsonEqual(expected["flycast"]!["parsedBad"], CaptureSync(() => JsonSerializer.SerializeToNode(FlyioCodeSandboxProvider.ParsePrivateServices("bad-entry"))), "flycast.parsedBad");
    var mergedPorts = FlyioCodeSandboxProvider.MergeEgressPorts(
      [new FlyNetworkPolicyPort("tcp", 443)],
      [new FlyPrivateService("db-app", 5432), new FlyPrivateService("web", 443)])!;
    AssertJsonEqual(
      expected["flycast"]!["mergedPorts"],
      new JsonArray(mergedPorts.Select(p => new JsonObject { ["protocol"] = p.Protocol, ["port"] = p.Port }).ToArray()),
      "flycast.mergedPorts");
    var encodedRoutes = FlyioCodeSandboxProvider.EncodePrivateRoutes(new Dictionary<string, string> { ["db-app"] = "fdaa::1", ["redis-app"] = "fdaa::2" });
    Assert.Equal(expected["flycast"]!["encodedRoutes"]!.GetValue<string>(), encodedRoutes);
    AssertJsonEqual(expected["flycast"]!["decodedRoutes"], JsonSerializer.SerializeToNode(FlyioCodeSandboxProvider.DecodePrivateRoutes(encodedRoutes)), "flycast.decodedRoutes");
    AssertJsonEqual(
      expected["flycast"]!["assertEnvAllowed"],
      CaptureVoidSync(() => FlyioCodeSandboxProvider.AssertPrivateRoutesForEnv(new Dictionary<string, string> { ["DATABASE_URL"] = "postgres://db-app.flycast:5432/app" }, [new FlyPrivateService("db-app", 5432)])),
      "flycast.assertEnvAllowed");
    AssertJsonEqual(
      expected["flycast"]!["assertEnvUndeclared"],
      CaptureVoidSync(() => FlyioCodeSandboxProvider.AssertPrivateRoutesForEnv(new Dictionary<string, string> { ["DATABASE_URL"] = "postgres://secret-app.flycast:5432/app" }, [new FlyPrivateService("db-app", 5432)])),
      "flycast.assertEnvUndeclared");
    AssertJsonEqual(
      expected["flycast"]!["assertEnvPortMismatch"],
      CaptureVoidSync(() => FlyioCodeSandboxProvider.AssertPrivateRoutesForEnv(new Dictionary<string, string> { ["DATABASE_URL"] = "postgres://db-app.flycast:9999/app" }, [new FlyPrivateService("db-app", 5432)])),
      "flycast.assertEnvPortMismatch");

    // Egress helpers
    var parsedTargets = FlyioCodeSandboxProvider.ParseEgressProbeTargets("1.1.1.1:443,[2606:4700:4700::1111]:443");
    AssertJsonEqual(
      expected["egressHelpers"]!["targetsParsed"],
      new JsonArray(parsedTargets.Select(t => new JsonObject { ["host"] = t.Host, ["port"] = t.Port }).ToArray()),
      "egressHelpers.targetsParsed");
    Assert.Equal(expected["egressHelpers"]!["targetsFormatted"]!.GetValue<string>(), FlyioCodeSandboxProvider.FormatEgressProbeTarget(new FlyEgressProbeTarget("2606:4700:4700::1111", 443)));
    var parsedPorts = FlyioCodeSandboxProvider.ParseEgressAllowedPorts("tcp:443, udp:53, tcp:443")!;
    AssertJsonEqual(
      expected["egressHelpers"]!["portsParsed"],
      new JsonArray(parsedPorts.Select(p => new JsonObject { ["protocol"] = p.Protocol, ["port"] = p.Port }).ToArray()),
      "egressHelpers.portsParsed");
    var unexp = FlyioCodeSandboxProvider.UnexpectedPolicyPorts(
      [new FlyNetworkPolicyPort("tcp", 443), new FlyNetworkPolicyPort("tcp", 8080)],
      [new FlyNetworkPolicyPort("tcp", 443)]);
    AssertJsonEqual(
      expected["egressHelpers"]!["unexpectedPorts"],
      new JsonArray(unexp.Select(p => new JsonObject { ["protocol"] = p.Protocol, ["port"] = p.Port }).ToArray()),
      "egressHelpers.unexpectedPorts");
    Assert.Equal(
      expected["egressHelpers"]!["verdictBlocked"]!.GetValue<string>(),
      FlyioCodeSandboxProvider.VerdictForProbeExit(0, new FlyEgressProbeContext("mol-probe", [new("1.1.1.1", 443)], [new("tcp", 443)], [new("tcp", 443)])).State);
    Assert.Equal(
      expected["egressHelpers"]!["verdictOpen"]!.GetValue<string>(),
      FlyioCodeSandboxProvider.VerdictForProbeExit(9, new FlyEgressProbeContext("mol-probe", [new("1.1.1.1", 443)], [new("tcp", 443)], [new("tcp", 443)])).State);
    Assert.Equal(
      expected["egressHelpers"]!["verdictDrift"]!.GetValue<string>(),
      FlyioCodeSandboxProvider.VerdictForProbeExit(0, new FlyEgressProbeContext("mol-probe", [new("1.1.1.1", 443)], [new("tcp", 443)], [new("tcp", 443), new("tcp", 9999)])).State);

    // 2. Guards
    var noTokenErr = await CaptureVoidAsync(() =>
      new FlyioCodeSandboxProvider(new FlyioCodeSandboxConfig(ApiUrl: "http://127.0.0.1:1/v1", OrgSlug: "test-org"), env: _ => null)
        .ListAsync("u1"));
    AssertJsonEqual(expected["guards"]!["noTokenErr"], noTokenErr, "guards.noTokenErr");

    var sharedAppProdErr = await CaptureVoidAsync(() =>
      new FlyioCodeSandboxProvider(
        new FlyioCodeSandboxConfig(ApiToken: "tok", ApiUrl: "http://127.0.0.1:1/v1", OrgSlug: "test-org", AppPerProject: false, AppName: "shared-app"),
        env: key => key == "NODE_ENV" ? "production" : null)
        .CreateAsync(new SandboxConfig(ProjectId: "p1")));
    AssertJsonEqual(expected["guards"]!["sharedAppProdErr"], sharedAppProdErr, "guards.sharedAppProdErr");

    // 3. Full provider lifecycle against local Kestrel Fly Machines HTTP stub
    var store = new InMemoryFlyObjectStore();
    var (app, port, baseUrl, state) = await StartFlyStubAsync(store);
    try
    {
      FlyApiClient.ResetFlyPacerForTests();
      Func<string, string?> fastEnv = key => key == "FLY_API_MIN_REQUEST_GAP_MS" ? "0" : null;
      var apiClient = new FlyApiClient(
        token: () => "fly-test-token",
        baseUrl: baseUrl,
        sleep: (_, _) => Task.CompletedTask,
        env: fastEnv);

      var provider = new FlyioCodeSandboxProvider(
        new FlyioCodeSandboxConfig(
          ApiToken: "fly-test-token",
          ApiUrl: baseUrl,
          OrgSlug: "test-org",
          Region: "iad",
          AppPrefix: "mol-sbx",
          BaseImage: "registry.fly.io/molecule-sandbox:latest",
          EgressAllowedPorts: [new FlyNetworkPolicyPort("tcp", 443)],
          EgressProbeTargets: ["1.1.1.1:443"],
          Autostop: "off",
          AssignSharedIpv4: true,
          PrivateServices: [new FlyPrivateService("shared-db", 5432)],
          DetachedPollIntervalMs: 1),
        client: apiClient,
        store: store,
        storeExplicitlyProvided: true,
        env: fastEnv);

      Assert.Equal(expected["providerName"]!.GetValue<string>(), provider.Name);
      Assert.Equal(expected["hostingCapabilities"]!["longLived"]!.GetValue<bool>(), provider.HostingCapabilities.LongLived);
      Assert.Equal(expected["hostingCapabilities"]!["routable"]!.GetValue<bool>(), provider.HostingCapabilities.Routable);
      Assert.Equal(expected["defaultIdleAction"]!.GetValue<string>(), provider.DefaultIdleAction);

      state.Apps["shared-db"] = new StubFlyApp("shared-db", "test-org", "default");

      AssertJsonEqual(
        expected["missingTemplateErr"],
        await CaptureVoidAsync(() => provider.CreateAsync(new SandboxConfig(ProjectId: "proj-bad-tpl", TemplateId: "missing-tpl"))),
        "missingTemplateErr");
      AssertJsonEqual(
        expected["undeclaredFlycastErr"],
        await CaptureVoidAsync(() => provider.CreateAsync(new SandboxConfig(
          ProjectId: "proj-bad-env",
          Env: new Dictionary<string, string> { ["DATABASE_URL"] = "postgres://evil-app.flycast:5432/db" }))),
        "undeclaredFlycastErr");

      var sbx = await provider.CreateAsync(new SandboxConfig(
        ProjectId: "proj-fly-1",
        VolumeName: "mol_data",
        VolumeMountPath: "/workspace",
        Resources: new SandboxResources(Cpu: 2, MemoryMB: 2048, DiskMB: 12000),
        Env: new Dictionary<string, string> { ["DATABASE_URL"] = "postgres://shared-db.flycast:5432/app", ["APP_MODE"] = "dev" },
        Labels: new Dictionary<string, string> { ["plan"] = "pro" }));
      Assert.Equal(expected["sandboxId"]!.GetValue<string>(), sbx.Id);

      // Lookup
      Assert.Equal(expected["lookup"]!["fetchedStatus"]!.GetValue<string>(), (await provider.GetAsync(sbx.Id))?.Status);
      Assert.Null(await provider.GetAsync("no-such-app:mach0001"));
      Assert.Null(await provider.GetAsync("not-a-sandbox-id"));
      AssertJsonEqual(expected["lookup"]!["get500"], await CaptureVoidAsync(() => provider.GetAsync("trigger-500:mach0001")), "lookup.get500");
      Assert.Equal(expected["lookup"]!["listedCount"]!.GetValue<int>(), (await provider.ListAsync("u1")).Count);
      var foundAll = await provider.FindAsync(new SandboxQuery(ProjectId: "proj-fly-1"));
      Assert.Equal(expected["lookup"]!["foundAllCount"]!.GetValue<int>(), foundAll.Count);
      Assert.Equal(expected["lookup"]!["firstStartedAtNonNull"]!.GetValue<bool>(), foundAll[0].StartedAt is not null);
      Assert.Equal(expected["lookup"]!["foundByLabelCount"]!.GetValue<int>(), (await provider.FindAsync(new SandboxQuery(Labels: new Dictionary<string, string> { ["plan"] = "pro" }))).Count);

      // Preview URL
      Assert.Equal(expected["previewUrl"]!.GetValue<string>(), sbx.GetPreviewUrl(5173));

      // Lifecycle
      await sbx.SleepAsync();
      Assert.Equal(expected["lifecycle"]!["afterSleepStatus"]!.GetValue<string>(), (await provider.GetAsync(sbx.Id))?.Status);
      await sbx.WakeAsync();
      Assert.Equal(expected["lifecycle"]!["afterWakeStatus"]!.GetValue<string>(), (await provider.GetAsync(sbx.Id))?.Status);
      await sbx.StopAsync();
      Assert.Equal(expected["lifecycle"]!["afterStopStatus"]!.GetValue<string>(), (await provider.GetAsync(sbx.Id))?.Status);
      await sbx.StartAsync();

      var idleSbx = (IIdleActionSandbox)sbx;
      await idleSbx.SetIdleActionAsync("off");
      Assert.Equal(expected["lifecycle"]!["updatesAfterNoop"]!.GetValue<int>(), state.UpdateCount);
      await idleSbx.SetIdleActionAsync("suspend");
      Assert.Equal(expected["lifecycle"]!["updatesAfterChange"]!.GetValue<int>(), state.UpdateCount);
      AssertJsonEqual(
        expected["lifecycle"]!["activateEmptyCmdErr"],
        await CaptureVoidAsync(() => provider.ActivateAsync(sbx.Id, new SandboxActivateOptions([], "off"))),
        "lifecycle.activateEmptyCmdErr");
      await provider.ActivateAsync(sbx.Id, new SandboxActivateOptions(["node", "server.js"], "off"));

      // Exec
      AssertJsonEqual(expected["exec"]!["execNormal"], ToExecJson(await sbx.ExecAsync("echo __ECHO_BOTH__", new SandboxExecOptions(Timeout: 10_000))), "exec.normal");
      AssertJsonEqual(expected["exec"]!["execDetached"], ToExecJson(await sbx.ExecAsync("echo __ECHO_DETACHED__", new SandboxExecOptions(Timeout: 120_000))), "exec.detached");
      AssertJsonEqual(expected["exec"]!["execRejection"], ToExecJson(await sbx.ExecAsync("echo __REJECTION__", new SandboxExecOptions(Timeout: 10_000))), "exec.rejection");
      state.FailNextExec412Transient = true;
      AssertJsonEqual(expected["exec"]!["exec412Retried"], ToExecJson(await sbx.ExecAsync("echo after-412", new SandboxExecOptions(Timeout: 10_000))), "exec.412Retried");
      state.FailNextExec412Real = true;
      AssertJsonEqual(expected["exec"]!["exec412RealErr"], await CaptureVoidAsync(() => sbx.ExecAsync("echo real-412", new SandboxExecOptions(Timeout: 10_000))), "exec.412RealErr");

      // Files
      await sbx.WriteFileAsync("/workspace/hello.txt", "hello flyio");
      Assert.Equal(expected["files"]!["readBack"]!.GetValue<string>(), await sbx.ReadFileAsync("/workspace/hello.txt"));
      AssertJsonEqual(expected["files"]!["readMissing"], await CaptureAsync(async () => JsonValue.Create(await sbx.ReadFileAsync("/workspace/nope.txt"))), "files.readMissing");
      AssertJsonEqual(expected["files"]!["dirList"], new JsonArray((await sbx.ReadDirAsync("/workspace")).Select(ToDirEntryJson).ToArray()), "files.dirList");
      AssertJsonEqual(expected["files"]!["dirMissing"], await CaptureVoidAsync(() => sbx.ReadDirAsync("/missing")), "files.dirMissing");
      await sbx.DeleteFileAsync("/workspace/hello.txt");

      // importFiles & importFilesFrom
      await ((IArchiveImportSandbox)sbx).ImportFilesAsync("/workspace", BytesStream(Encoding.UTF8.GetBytes("TAR-BYTES")));
      var directSbx = (IDirectImportSandbox)sbx;
      Assert.Equal(
        expected["directImport"]!["directImportNoExport"]!.GetValue<bool>(),
        await directSbx.ImportFilesFromAsync("/workspace", new StubNoExportSandbox("src-no-export"), "/workspace", new SandboxDirectTransferOptions(1024 * 1024, 30_000)));
      var okSource = new StubSourceSandbox("src-e2b", (_, opts) => Task.FromResult(new SandboxArchiveDownload(
        $"http://127.0.0.1:{port}/v1/test-archive/ok.tar.gz",
        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Min(opts.TimeoutMs, 25_000),
        () => Task.CompletedTask)));
      Assert.Equal(
        expected["directImport"]!["directImportOk"]!.GetValue<bool>(),
        await directSbx.ImportFilesFromAsync("/workspace", okSource, "/workspace", new SandboxDirectTransferOptions(1024 * 1024, 30_000)));
      state.NextDirectExtractTooBig = true;
      var bigSource = new StubSourceSandbox("src-e2b", (_, opts) => Task.FromResult(new SandboxArchiveDownload(
        $"http://127.0.0.1:{port}/v1/test-archive/too-big.tar.gz",
        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Min(opts.TimeoutMs, 25_000),
        () => Task.CompletedTask)));
      AssertJsonEqual(
        expected["directImport"]!["directImportTooBig"],
        await CaptureVoidAsync(() => directSbx.ImportFilesFromAsync("/workspace", bigSource, "/workspace", new SandboxDirectTransferOptions(1024 * 1024, 30_000))),
        "directImport.tooBig");

      // Templates + live restore lease protection
      AssertJsonEqual(
        expected["templates"]!["commitEmptyErr"],
        await CaptureVoidAsync(() => provider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "tpl-empty", CapturePaths: []))),
        "templates.commitEmptyErr");
      var committed = await provider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "tpl-fly-1", CapturePaths: ["/workspace"], Label: "node"));
      Assert.Equal(expected["templates"]!["committedId"]!.GetValue<string>(), committed.Id);
      Assert.Equal(expected["templates"]!["committedRef"]!.GetValue<string>(), committed.Ref);
      Assert.Equal(expected["templates"]!["gotTplId"]!.GetValue<string>(), (await provider.GetTemplateAsync("tpl-fly-1"))?.Id);
      Assert.Null(await provider.GetTemplateAsync("tpl-nope"));
      Assert.Equal(expected["templates"]!["listedTplsCount"]!.GetValue<int>(), (await provider.ListTemplatesAsync()).Count);

      var leaseKey = FlyioCodeSandboxProvider.LeaseKey(store, "tpl-fly-1", "lease-1");
      await store.PutTextAsync(leaseKey, DateTimeOffset.UtcNow.ToString("O"), "text/plain");
      AssertJsonEqual(expected["templates"]!["removeLeasedErr"], await CaptureVoidAsync(() => provider.RemoveTemplateAsync("tpl-fly-1")), "templates.removeLeasedErr");
      await store.RemoveAsync([leaseKey]);
      await provider.RemoveTemplateAsync("tpl-fly-1");
      Assert.Null(await provider.GetTemplateAsync("tpl-fly-1"));

      // Egress verification (filtered, open, drift)
      state.EgressMode = "filtered";
      Assert.Equal(expected["egress"]!["filtered"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
      state.EgressMode = "open";
      Assert.Equal(expected["egress"]!["open"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
      state.EgressMode = "drift";
      Assert.Equal(expected["egress"]!["drift"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
      state.EgressMode = "filtered";

      // Destroy: without CancellationToken throws; with CancellationToken succeeds
      AssertJsonEqual(expected["lifecycle"]!["destroyNoSignalErr"], await CaptureVoidAsync(() => provider.DestroyAsync(sbx.Id, (CancellationToken?)null)), "lifecycle.destroyNoSignalErr");
      using var cts = new CancellationTokenSource();
      await provider.DestroyAsync(sbx.Id, cts.Token);
      Assert.Null(await provider.GetAsync(sbx.Id));

      // No template store error
      var noStoreProvider = new FlyioCodeSandboxProvider(
        new FlyioCodeSandboxConfig(ApiToken: "fly-test-token", ApiUrl: baseUrl, OrgSlug: "test-org"),
        client: apiClient,
        store: null,
        storeExplicitlyProvided: true,
        env: fastEnv);
      AssertJsonEqual(expected["templates"]!["noStoreErr"], await CaptureVoidAsync(() => noStoreProvider.GetTemplateAsync("any")), "templates.noStoreErr");

      Assert.Equal(expected["policyCreateCount"]!.GetValue<int>(), state.PolicyCreateCount);
      Assert.Equal(expected["ipAssignmentCount"]!.GetValue<int>(), state.IpAssignmentCount);
    }
    finally
    {
      await app.StopAsync();
      await app.DisposeAsync();
    }

    // 4. Native S3FlyObjectStore SigV4 presign + HTTP round-trip
    var s3Objects = new ConcurrentDictionary<string, byte[]>(StringComparer.Ordinal);
    var s3Builder = WebApplication.CreateSlimBuilder();
    s3Builder.Logging.ClearProviders();
    s3Builder.WebHost.UseUrls("http://127.0.0.1:0");
    var s3App = s3Builder.Build();
    s3App.Run(async ctx =>
    {
      var path = ctx.Request.Path.Value ?? "/";
      var key = path.TrimStart('/');
      if (ctx.Request.Method == "PUT")
      {
        using var ms = new MemoryStream();
        await ctx.Request.Body.CopyToAsync(ms);
        s3Objects[key] = ms.ToArray();
        ctx.Response.StatusCode = 200;
        return;
      }
      if (ctx.Request.Method == "HEAD")
      {
        if (!s3Objects.TryGetValue(key, out var data)) { ctx.Response.StatusCode = 404; return; }
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentLength = data.Length;
        return;
      }
      if (ctx.Request.Method == "GET" && ctx.Request.Query.ContainsKey("list-type"))
      {
        var pfx = ctx.Request.Query["prefix"].ToString();
        var sb = new StringBuilder("<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><IsTruncated>false</IsTruncated>");
        foreach (var kv in s3Objects)
        {
          var objKey = kv.Key.StartsWith("my-bucket/", StringComparison.Ordinal) ? kv.Key["my-bucket/".Length..] : kv.Key;
          if (!objKey.StartsWith(pfx, StringComparison.Ordinal)) continue;
          sb.Append($"<Contents><Key>{objKey}</Key><Size>{kv.Value.Length}</Size><LastModified>2026-01-05T00:00:00Z</LastModified></Contents>");
        }
        sb.Append("</ListBucketResult>");
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/xml";
        await ctx.Response.WriteAsync(sb.ToString());
        return;
      }
      if (ctx.Request.Method == "GET")
      {
        if (!s3Objects.TryGetValue(key, out var data)) { ctx.Response.StatusCode = 404; return; }
        ctx.Response.StatusCode = 200;
        await ctx.Response.Body.WriteAsync(data);
        return;
      }
      if (ctx.Request.Method == "POST" && ctx.Request.Query.ContainsKey("delete"))
      {
        s3Objects.Clear();
        ctx.Response.StatusCode = 200;
        await ctx.Response.WriteAsync("<DeleteResult/>");
        return;
      }
      ctx.Response.StatusCode = 404;
    });
    await s3App.StartAsync();
    try
    {
      var s3Store = new S3FlyObjectStore(new FlyTemplateStorageSettings(
        Bucket: "my-bucket",
        Endpoint: s3App.Urls.First(),
        Region: "auto",
        AccessKeyId: "AKIA_TEST",
        SecretAccessKey: "SECRET_TEST",
        SessionToken: null,
        ForcePathStyle: true,
        Prefix: "tpls"));
      await s3Store.PutTextAsync("tpls/a/manifest.json", "{\"ok\":true}", "application/json");
      Assert.Equal("{\"ok\":true}", await s3Store.GetTextAsync("tpls/a/manifest.json"));
      Assert.NotNull(await s3Store.HeadAsync("tpls/a/manifest.json"));
      Assert.Single(await s3Store.ListAsync("tpls/a/"));
      var signed = await s3Store.PresignGetAsync("tpls/a/manifest.json", 600);
      Assert.Contains("X-Amz-Signature=", signed, StringComparison.Ordinal);
      Assert.Contains("X-Amz-Expires=600", signed, StringComparison.Ordinal);
      await s3Store.RemoveAsync(["tpls/a/manifest.json"]);
      Assert.Null(await s3Store.GetTextAsync("tpls/a/manifest.json"));
    }
    finally
    {
      await s3App.StopAsync();
      await s3App.DisposeAsync();
    }
  }

  // ==========================================================================
  // Fly Sprites Fake Client + Real HTTP Client Stub Tests
  // ==========================================================================

  private sealed class FakeSpriteRecord(string name)
  {
    public string Name { get; } = name;
    public string Url { get; } = $"https://{name}.sprites.app";
    public string Status { get; set; } = "running";
    public Dictionary<string, byte[]> Files { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, SpriteServiceDefinition> Services { get; } = new(StringComparer.Ordinal);
    public IReadOnlyList<SpritesPolicyRule>? NetworkPolicy { get; set; }
    public List<string> TarExtracts { get; } = [];
  }

  private sealed class FakeSpritesClient : ISpritesClient
  {
    public Dictionary<string, FakeSpriteRecord> Sprites { get; } = new(StringComparer.Ordinal);
    public List<int> ResourceUpdates { get; } = [];
    public int ServiceCalls;
    public string EgressMode { get; set; } = "filtered";
    public HashSet<string> CreateConflictOnceFor { get; } = new(StringComparer.Ordinal);
    public bool ServiceReadbackMismatch { get; set; }

    public ISpriteHandle Sprite(string name, string? url = null, string? status = null)
    {
      if (!Sprites.TryGetValue(name, out var rec))
      {
        rec = new FakeSpriteRecord(name);
        if (status is not null) rec.Status = status;
        Sprites[name] = rec;
      }
      return new FakeSpriteHandle(this, rec);
    }

    public Task<ISpriteHandle> CreateSpriteAsync(string name, SpriteCreateOptions? options = null, CancellationToken cancel = default)
    {
      if (CreateConflictOnceFor.Remove(name))
        throw new SpriteApiException($"sprite \"{name}\" already exists", 409);
      var rec = new FakeSpriteRecord(name);
      Sprites[name] = rec;
      return Task.FromResult<ISpriteHandle>(new FakeSpriteHandle(this, rec));
    }

    public Task<ISpriteHandle> GetSpriteAsync(string name, CancellationToken cancel = default)
    {
      if (name == "trigger-500")
        throw new SpriteApiException("Sprites API 500 internal error", 500);
      if (!Sprites.TryGetValue(name, out var rec))
        throw new SpriteApiException($"404 sprite {name} not found", 404);
      return Task.FromResult<ISpriteHandle>(new FakeSpriteHandle(this, rec));
    }

    public Task<SpriteListPage> ListSpritesAsync(string? prefix = null, int? maxResults = null, string? continuationToken = null, CancellationToken cancel = default)
    {
      var pfx = prefix ?? "";
      var all = Sprites.Values
        .Where(s => s.Name.StartsWith(pfx, StringComparison.Ordinal))
        .OrderBy(s => s.Name, StringComparer.Ordinal)
        .ToArray();
      var offset = string.IsNullOrEmpty(continuationToken) ? 0 : int.Parse(continuationToken);
      var page = all.Skip(offset).Take(1).Select(s => new SpriteListItem(s.Name, s.Status)).ToArray();
      var next = offset + 1 < all.Length ? (offset + 1).ToString() : null;
      return Task.FromResult(new SpriteListPage(page, next is not null, next));
    }

    public Task DeleteSpriteAsync(string name, CancellationToken cancel = default)
    {
      if (!Sprites.Remove(name))
        throw new SpriteApiException($"404 sprite {name} not found", 404);
      return Task.CompletedTask;
    }

    private sealed class FakeSpriteHandle(FakeSpritesClient owner, FakeSpriteRecord rec) : ISpriteHandle
    {
      public string Name => rec.Name;
      public string? Url => rec.Url;
      public string? Status => rec.Status;

      public Task<SandboxExecResult> ExecFileAsync(
        string file,
        IReadOnlyList<string> args,
        SandboxExecOptions? options = null,
        CancellationToken cancel = default)
      {
        var cmd = file == "sh" && args.Count >= 2 && args[0] == "-c" ? args[1] : $"{file} {string.Join(' ', args)}";
        if (cmd.Contains("curl -sI ", StringComparison.Ordinal))
        {
          if (owner.EgressMode == "exec-error")
            throw new IOException("sprite exec transport failed");
          var isCanary = cmd.Contains("example.com", StringComparison.Ordinal);
          var output = owner.EgressMode switch
          {
            "filtered" => isCanary ? "BLOCKED\n" : "OK\n",
            "open" => "OK\n",
            _ => "BLOCKED\n"
          };
          return Task.FromResult(new SandboxExecResult(output, "", 0));
        }
        if (cmd.Contains("mkdir -p /etc/mol", StringComparison.Ordinal))
        {
          foreach (Match m in Regex.Matches(cmd, @"printf %s '([^']*)' \| base64 -d > ([^\s&]+)"))
            rec.Files[m.Groups[2].Value] = Convert.FromBase64String(m.Groups[1].Value);
          return Task.FromResult(new SandboxExecResult("", "", 0));
        }
        if (cmd.Contains("__EXIT_3__", StringComparison.Ordinal))
          throw new SpriteExecException(new SandboxExecResult("partial", "failed", 3));
        if (cmd.Contains("tar ", StringComparison.Ordinal) && cmd.Contains("mol-import-", StringComparison.Ordinal))
        {
          rec.TarExtracts.Add(cmd);
          return Task.FromResult(new SandboxExecResult("", "", 0));
        }
        return Task.FromResult(new SandboxExecResult($"ran:{cmd}", "", 0));
      }

      public ISpriteFilesystem Filesystem(string workingDir = "/") => new FakeSpriteFs(rec);

      public Task UpdateNetworkPolicyAsync(IReadOnlyList<SpritesPolicyRule> rules, CancellationToken cancel = default)
      {
        rec.NetworkPolicy = [.. rules];
        return Task.CompletedTask;
      }

      public Task UpdateResourcesPolicyAsync(int limitMB, bool? autoscale = null, CancellationToken cancel = default)
      {
        owner.ResourceUpdates.Add(limitMB);
        return Task.CompletedTask;
      }

      public Task<SpriteServiceDefinition> GetServiceAsync(string serviceName, CancellationToken cancel = default)
      {
        if (!rec.Services.TryGetValue(serviceName, out var svc))
          throw new SpriteApiException($"service {serviceName} not found", 404);
        return Task.FromResult(svc);
      }

      public Task<IAsyncEnumerable<string>> CreateServiceAsync(
        string serviceName,
        SpriteServiceDefinition config,
        string? duration = null,
        CancellationToken cancel = default)
      {
        owner.ServiceCalls++;
        var stored = owner.ServiceReadbackMismatch
          ? config with { Cmd = "/bin/wrong" }
          : config;
        rec.Services[serviceName] = stored;
        return Task.FromResult(SingleEventAsync());
      }

      private static async IAsyncEnumerable<string> SingleEventAsync()
      {
        await Task.CompletedTask;
        yield return "started";
      }

      public Task StopServiceAsync(string serviceName, string? timeout = null, CancellationToken cancel = default)
      {
        owner.ServiceCalls++;
        return Task.CompletedTask;
      }

      public Task DeleteServiceAsync(string serviceName, CancellationToken cancel = default)
      {
        owner.ServiceCalls++;
        rec.Services.Remove(serviceName);
        return Task.CompletedTask;
      }
    }

    private sealed class FakeSpriteFs(FakeSpriteRecord rec) : ISpriteFilesystem
    {
      public Task<string> ReadFileAsync(string path, CancellationToken cancel = default)
      {
        if (!rec.Files.TryGetValue(path, out var bytes))
        {
          var ex = new IOException($"ENOENT: {path}");
          ex.Data["code"] = "ENOENT";
          throw ex;
        }
        return Task.FromResult(Encoding.UTF8.GetString(bytes));
      }

      public Task WriteFileAsync(string path, string data, CancellationToken cancel = default)
      {
        rec.Files[path] = Encoding.UTF8.GetBytes(data);
        return Task.CompletedTask;
      }

      public Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default)
      {
        rec.Files[path] = data;
        return Task.CompletedTask;
      }

      public Task<IReadOnlyList<SpriteDirent>> ReadDirAsync(string path, CancellationToken cancel = default)
      {
        if (path == "/missing")
        {
          var ex = new IOException($"ENOENT: no such directory {path}");
          ex.Data["code"] = "ENOENT";
          throw ex;
        }
        IReadOnlyList<SpriteDirent> list =
        [
          new SpriteDirent("src", true),
          new SpriteDirent("README.md", false)
        ];
        return Task.FromResult(list);
      }

      public Task RmAsync(string path, CancellationToken cancel = default)
      {
        rec.Files.Remove(path);
        return Task.CompletedTask;
      }
    }
  }

  [Fact]
  public async Task FlyioSpritesCodeSandboxMatchesPublishedContract()
  {
    var expected = await Published.RunJson("code-sandbox-flyio.mjs", "{\"mode\":\"sprites\"}");

    // 1. Pure helpers & constants
    Assert.Equal(FlyioSpritesCodeSandboxProvider.SpritesAccessShimPath, expected["helpers"]!["shimPath"]!.GetValue<string>());
    Assert.Contains("accessSync", FlyioSpritesCodeSandboxProvider.SpritesAccessShimSource, StringComparison.Ordinal);
    Assert.Contains("EACCES", FlyioSpritesCodeSandboxProvider.SpritesAccessShimSource, StringComparison.Ordinal);
    Assert.Equal(expected["helpers"]!["nameShort"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.SpriteNameFor("mol-", "proj_123"));
    var longName = FlyioSpritesCodeSandboxProvider.SpriteNameFor("mol-", "Very_Long_Project_Identifier_" + new string('x', 60));
    Assert.Equal(expected["helpers"]!["nameLong"]!.GetValue<string>(), longName);
    Assert.Equal(expected["helpers"]!["nameLongLen"]!.GetValue<int>(), longName.Length);
    Assert.Equal(expected["helpers"]!["nameInvalidPrefix"]!["value"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.SpriteNameFor("!!!", "proj-1"));

    Assert.Equal(expected["helpers"]!["statusMap"]!["running"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.MapSpriteStatus("running"));
    Assert.Equal(expected["helpers"]!["statusMap"]!["warm"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.MapSpriteStatus("warm"));
    Assert.Equal(expected["helpers"]!["statusMap"]!["cold"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.MapSpriteStatus("cold"));
    Assert.Equal(expected["helpers"]!["statusMap"]!["booting"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.MapSpriteStatus("booting"));
    Assert.Equal(expected["helpers"]!["statusMap"]!["undef"]!.GetValue<string>(), FlyioSpritesCodeSandboxProvider.MapSpriteStatus(null));

    Assert.Equal(
      expected["helpers"]!["platformEnvPlain"]!.GetValue<string>(),
      FlyioSpritesCodeSandboxProvider.RenderPlatformEnv(new Dictionary<string, string> { ["FOO"] = "bar'baz" }));
    Assert.Equal(
      expected["helpers"]!["platformEnvWithNodeOpts"]!.GetValue<string>(),
      FlyioSpritesCodeSandboxProvider.RenderPlatformEnv(new Dictionary<string, string>
      {
        ["NODE_OPTIONS"] = "--max-old-space-size=1024",
        ["VITE_ALLOWED_HOSTS"] = ".custom.dev"
      }));
    AssertJsonEqual(
      expected["helpers"]!["platformEnvBadKey"],
      CaptureSync(() => JsonValue.Create(FlyioSpritesCodeSandboxProvider.RenderPlatformEnv(new Dictionary<string, string> { ["BAD-KEY"] = "1" }))),
      "helpers.platformEnvBadKey");

    // 2. Missing token guard
    var missingTokenErr = CaptureSync(() =>
    {
      _ = new FlyioSpritesCodeSandboxProvider(new SpritesCodeSandboxConfig(), env: _ => null);
      return null;
    });
    AssertJsonEqual(expected["missingTokenErr"], missingTokenErr, "missingTokenErr");

    // 3. Full provider with injectable ISpritesClient
    var fake = new FakeSpritesClient();
    var provider = new FlyioSpritesCodeSandboxProvider(
      new SpritesCodeSandboxConfig(
        Token: "spr_test_token",
        NamePrefix: "mol-",
        UrlAuth: "public",
        DefaultNetworkRules: [new SpritesPolicyRule("registry.npmjs.org", "allow")],
        ExtraViteAllowedHosts: [".preview.test"],
        EgressPropagationMs: 0),
      client: fake);

    Assert.Equal(expected["providerName"]!.GetValue<string>(), provider.Name);

    // templateId throws
    AssertJsonEqual(
      expected["templateIdErr"],
      await CaptureVoidAsync(() => provider.CreateAsync(new SandboxConfig(ProjectId: "proj-tpl", TemplateId: "any-tpl"))),
      "templateIdErr");

    // Create sprite
    var sbx1 = await provider.CreateAsync(new SandboxConfig(
      ProjectId: "proj-s1",
      Resources: new SandboxResources(Cpu: 2, MemoryMB: 2048, DiskMB: 10240),
      Env: new Dictionary<string, string> { ["APP_NAME"] = "widgets", ["NODE_OPTIONS"] = "--max-old-space-size=512" }));
    Assert.Equal(expected["created"]!["id1"]!.GetValue<string>(), sbx1.Id);
    var rec1 = fake.Sprites[sbx1.Id];
    Assert.Equal(FlyioSpritesCodeSandboxProvider.SpritesAccessShimSource, Encoding.UTF8.GetString(rec1.Files[FlyioSpritesCodeSandboxProvider.SpritesAccessShimPath]));
    Assert.Equal(expected["created"]!["envWritten"]!.GetValue<string>(), Encoding.UTF8.GetString(rec1.Files["/etc/mol/env"]));
    Assert.NotNull(rec1.NetworkPolicy);
    Assert.Single(rec1.NetworkPolicy);
    Assert.Equal("registry.npmjs.org", rec1.NetworkPolicy[0].Domain);

    // Adoption on conflict
    var sbx2Name = FlyioSpritesCodeSandboxProvider.SpriteNameFor("mol-", "proj-s2");
    fake.Sprites[sbx2Name] = new FakeSpriteRecord(sbx2Name) { Status = "warm" };
    fake.CreateConflictOnceFor.Add(sbx2Name);
    var sbx2 = await provider.CreateAsync(new SandboxConfig(ProjectId: "proj-s2"));
    Assert.Equal(expected["created"]!["id2"]!.GetValue<string>(), sbx2.Id);

    // Lookup
    Assert.Equal(expected["lookup"]!["got1Status"]!.GetValue<string>(), (await provider.GetAsync(sbx1.Id))?.Status);
    fake.Sprites[sbx2.Id].Status = "warm";
    Assert.Equal(expected["lookup"]!["got2WarmStatus"]!.GetValue<string>(), (await provider.GetAsync(sbx2.Id))?.Status);
    fake.Sprites[sbx2.Id].Status = "cold";
    Assert.Equal(expected["lookup"]!["got2ColdStatus"]!.GetValue<string>(), (await provider.GetAsync(sbx2.Id))?.Status);
    Assert.Null(await provider.GetAsync("mol-missing"));
    AssertJsonEqual(expected["lookup"]!["got500"], await CaptureVoidAsync(() => provider.GetAsync("trigger-500")), "lookup.got500");
    var listed = await provider.ListAsync("u1");
    AssertJsonEqual(expected["lookup"]!["listedIds"], JsonSerializer.SerializeToNode(listed.Select(s => s.Id).ToArray()), "lookup.listedIds");

    // No-ops, previewUrl, onFileChange
    await sbx1.StartAsync();
    await sbx1.StopAsync();
    await sbx1.SleepAsync();
    await sbx1.WakeAsync();
    Assert.Equal(expected["previewUrl"]!.GetValue<string>(), sbx1.GetPreviewUrl(5173));
    sbx1.OnFileChange(_ => { })();

    // Exec
    AssertJsonEqual(
      expected["exec"]!["execOk"],
      ToExecJson(await sbx1.ExecAsync("echo hello", new SandboxExecOptions(Cwd: "/workspace", Env: new Dictionary<string, string> { ["K"] = "V" }, Timeout: 5000))),
      "exec.ok");
    AssertJsonEqual(expected["exec"]!["execErr3"], ToExecJson(await sbx1.ExecAsync("echo __EXIT_3__")), "exec.err3");

    // Files
    await sbx1.WriteFileAsync("/workspace/a.txt", "hello sprite");
    Assert.Equal(expected["files"]!["readBack"]!.GetValue<string>(), await sbx1.ReadFileAsync("/workspace/a.txt"));
    AssertJsonEqual(expected["files"]!["dirList"], new JsonArray((await sbx1.ReadDirAsync("/workspace")).Select(ToDirEntryJson).ToArray()), "files.dirList");
    AssertJsonEqual(expected["files"]!["dirMissing"], await CaptureVoidAsync(() => sbx1.ReadDirAsync("/missing")), "files.dirMissing");
    await sbx1.DeleteFileAsync("/workspace/a.txt");

    // importFiles
    await ((IArchiveImportSandbox)sbx1).ImportFilesAsync("/workspace", BytesStream(Encoding.UTF8.GetBytes("SPRITE-TAR-GZ")));
    Assert.Equal(expected["tarExtractCount"]!.GetValue<int>(), rec1.TarExtracts.Count);

    // setResources
    var resSbx = (IResourceAdjustableSandbox)sbx1;
    await resSbx.SetResourcesAsync(new SandboxResources(MemoryMB: 4096));
    Assert.Equal(expected["resources"]!["lastUpdate"]!["memory"]!["limitMB"]!.GetValue<int>(), fake.ResourceUpdates[^1]);
    AssertJsonEqual(expected["resources"]!["setCpuErr"], await CaptureVoidAsync(() => resSbx.SetResourcesAsync(new SandboxResources(Cpu: 4))), "resources.cpuErr");
    AssertJsonEqual(expected["resources"]!["setDiskErr"], await CaptureVoidAsync(() => resSbx.SetResourcesAsync(new SandboxResources(DiskMB: 20480))), "resources.diskErr");

    // ensureService
    var rawSprite = fake.Sprite(sbx1.Id);
    await FlyioSpritesCodeSandboxProvider.EnsureServiceAsync(rawSprite, new SpriteServiceSpec("dev", "npm", ["run", "dev"], HttpPort: 5173));
    Assert.Equal(expected["ensureService"]!["svcCallsAfterCreate"]!.GetValue<int>(), fake.ServiceCalls);
    await FlyioSpritesCodeSandboxProvider.EnsureServiceAsync(rawSprite, new SpriteServiceSpec("dev", "npm", ["run", "dev"], HttpPort: 5173));
    Assert.Equal(expected["ensureService"]!["svcCallsAfterMatch"]!.GetValue<int>(), fake.ServiceCalls);
    await FlyioSpritesCodeSandboxProvider.EnsureServiceAsync(rawSprite, new SpriteServiceSpec("dev", "npm", ["run", "dev", "--port", "4000"], HttpPort: 4000));
    Assert.Equal(expected["ensureService"]!["svcCallsAfterChange"]!.GetValue<int>(), fake.ServiceCalls);
    fake.ServiceReadbackMismatch = true;
    AssertJsonEqual(
      expected["ensureService"]!["svcMismatchErr"],
      await CaptureVoidAsync(() => FlyioSpritesCodeSandboxProvider.EnsureServiceAsync(rawSprite, new SpriteServiceSpec("dev", "node", ["server.js"], HttpPort: 4000))),
      "ensureService.mismatchErr");
    fake.ServiceReadbackMismatch = false;

    // verifyEgress
    fake.EgressMode = "filtered";
    Assert.Equal(expected["egress"]!["filtered"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
    fake.EgressMode = "open";
    Assert.Equal(expected["egress"]!["open"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
    fake.EgressMode = "both-failed";
    Assert.Equal(expected["egress"]!["bothFailed"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
    fake.EgressMode = "exec-error";
    Assert.Equal(expected["egress"]!["execErr"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);

    var openProvider = new FlyioSpritesCodeSandboxProvider(
      new SpritesCodeSandboxConfig(Token: "spr_test_token", NamePrefix: "mol-", EgressPropagationMs: 0),
      client: fake);
    fake.EgressMode = "open";
    Assert.Equal(expected["egress"]!["noRules"]!.GetValue<string>(), (await openProvider.VerifyEgressAsync()).State);

    // Destroy + 404 idempotent
    await provider.DestroyAsync(sbx1.Id);
    await provider.DestroyAsync(sbx1.Id);
    await provider.DestroyAsync(sbx2.Id);

    // 4. Real HttpSpritesClient wire round-trip against local Kestrel HTTP stub
    var wireSprites = new ConcurrentDictionary<string, string>(StringComparer.Ordinal);
    var wireFiles = new ConcurrentDictionary<string, byte[]>(StringComparer.Ordinal);
    var wireBuilder = WebApplication.CreateSlimBuilder();
    wireBuilder.Logging.ClearProviders();
    wireBuilder.WebHost.UseUrls("http://127.0.0.1:0");
    var wireApp = wireBuilder.Build();
    wireApp.Run(async ctx =>
    {
      var path = ctx.Request.Path.Value ?? "/";
      var method = ctx.Request.Method;
      ctx.Response.ContentType = "application/json";
      if (method == "POST" && path == "/v1/sprites")
      {
        using var ms = new MemoryStream();
        await ctx.Request.Body.CopyToAsync(ms);
        var body = JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray())) as JsonObject;
        var name = body?["name"]?.GetValue<string>() ?? "mol-wire";
        wireSprites[name] = "running";
        ctx.Response.StatusCode = 201;
        await ctx.Response.WriteAsync($"{{\"name\":\"{name}\",\"url\":\"https://{name}.sprites.app\",\"status\":\"running\"}}");
        return;
      }
      if (method == "GET" && path == "/v1/sprites")
      {
        var arr = new JsonArray();
        foreach (var kv in wireSprites) arr.Add(new JsonObject { ["name"] = kv.Key, ["status"] = kv.Value });
        ctx.Response.StatusCode = 200;
        await ctx.Response.WriteAsync(new JsonObject { ["sprites"] = arr, ["has_more"] = false }.ToJsonString());
        return;
      }
      if (path.StartsWith("/v1/sprites/", StringComparison.Ordinal))
      {
        var rest = path["/v1/sprites/".Length..];
        var slash = rest.IndexOf('/');
        var name = slash < 0 ? rest : rest[..slash];
        var sub = slash < 0 ? "" : rest[(slash + 1)..];
        if (!wireSprites.ContainsKey(name))
        {
          ctx.Response.StatusCode = 404;
          await ctx.Response.WriteAsync("{\"error\":\"not found\"}");
          return;
        }
        if (sub == "" && method == "GET")
        {
          ctx.Response.StatusCode = 200;
          await ctx.Response.WriteAsync($"{{\"name\":\"{name}\",\"url\":\"https://{name}.sprites.app\",\"status\":\"running\"}}");
          return;
        }
        if (sub == "" && method == "DELETE")
        {
          wireSprites.TryRemove(name, out _);
          ctx.Response.StatusCode = 204;
          return;
        }
        if (sub == "fs/write" && method == "PUT")
        {
          var fPath = ctx.Request.Query["path"].ToString();
          using var ms = new MemoryStream();
          await ctx.Request.Body.CopyToAsync(ms);
          wireFiles[$"{name}:{fPath}"] = ms.ToArray();
          ctx.Response.StatusCode = 200;
          return;
        }
        if (sub == "fs/read" && method == "GET")
        {
          var fPath = ctx.Request.Query["path"].ToString();
          if (!wireFiles.TryGetValue($"{name}:{fPath}", out var data))
          {
            ctx.Response.StatusCode = 404;
            await ctx.Response.WriteAsync("{\"error\":\"ENOENT\"}");
            return;
          }
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/octet-stream";
          await ctx.Response.Body.WriteAsync(data);
          return;
        }
        if (sub == "fs/list" && method == "GET")
        {
          ctx.Response.StatusCode = 200;
          await ctx.Response.WriteAsync("{\"entries\":[{\"name\":\"hello.txt\",\"isDir\":false}]}");
          return;
        }
        if (sub == "fs/delete" && method == "DELETE")
        {
          using var ms = new MemoryStream();
          await ctx.Request.Body.CopyToAsync(ms);
          var delBody = JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray())) as JsonObject;
          var fPath = delBody?["path"]?.GetValue<string>() ?? "";
          wireFiles.TryRemove($"{name}:{fPath}", out _);
          ctx.Response.StatusCode = 204;
          return;
        }
        if (sub == "policy/network" && method == "POST")
        {
          ctx.Response.StatusCode = 200;
          await ctx.Response.WriteAsync("{}");
          return;
        }
      }
      ctx.Response.StatusCode = 404;
      await ctx.Response.WriteAsync("{\"error\":\"not found\"}");
    });
    await wireApp.StartAsync();
    try
    {
      using var wireHttp = new HttpClient();
      var wireClient = new HttpSpritesClient(wireHttp, "wire-token", wireApp.Urls.First());
      var created = await wireClient.CreateSpriteAsync("mol-wire-1");
      Assert.Equal("mol-wire-1", created.Name);
      var fs = created.Filesystem("/");
      await fs.WriteFileAsync("/workspace/hello.txt", "wire-ok");
      Assert.Equal("wire-ok", await fs.ReadFileAsync("/workspace/hello.txt"));
      Assert.Single(await fs.ReadDirAsync("/workspace"));
      await fs.RmAsync("/workspace/hello.txt");
      await created.UpdateNetworkPolicyAsync([new SpritesPolicyRule("registry.npmjs.org", "allow")]);
      Assert.Single((await wireClient.ListSpritesAsync("mol-wire")).Sprites);
      await wireClient.DeleteSpriteAsync("mol-wire-1");
      await Assert.ThrowsAsync<SpriteApiException>(() => wireClient.GetSpriteAsync("mol-wire-1"));
    }
    finally
    {
      await wireApp.StopAsync();
      await wireApp.DisposeAsync();
    }
  }
}
