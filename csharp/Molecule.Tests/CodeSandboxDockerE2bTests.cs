using System.Buffers.Binary;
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

public class CodeSandboxDockerE2bTests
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
    switch (ex)
    {
      case DockerApiException dk:
        obj["status"] = dk.Status;
        break;
      case E2bFileNotFoundException ef:
        obj["code"] = ef.Code;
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

  private static byte[] EncodeDockerMux(string stdoutText, string stderrText)
  {
    using var ms = new MemoryStream();
    if (!string.IsNullOrEmpty(stdoutText))
    {
      var buf = Encoding.UTF8.GetBytes(stdoutText);
      var hdr = new byte[8];
      hdr[0] = 1;
      BinaryPrimitives.WriteUInt32BigEndian(hdr.AsSpan(4, 4), (uint)buf.Length);
      ms.Write(hdr);
      ms.Write(buf);
    }
    if (!string.IsNullOrEmpty(stderrText))
    {
      var buf = Encoding.UTF8.GetBytes(stderrText);
      var hdr = new byte[8];
      hdr[0] = 2;
      BinaryPrimitives.WriteUInt32BigEndian(hdr.AsSpan(4, 4), (uint)buf.Length);
      ms.Write(hdr);
      ms.Write(buf);
    }
    return ms.ToArray();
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

  private static JsonObject ToHibernationJson(HibernationOutcome h)
  {
    var obj = new JsonObject
    {
      ["processesPreserved"] = h.ProcessesPreserved,
      ["mechanism"] = h.Mechanism
    };
    if (h.Detail is not null) obj["detail"] = h.Detail;
    return obj;
  }

  private static JsonObject ToExecJson(SandboxExecResult r) => new()
  {
    ["stdout"] = r.Stdout,
    ["stderr"] = r.Stderr,
    ["exitCode"] = r.ExitCode
  };

  private static JsonObject ToVerdictJson(EgressVerdict v)
  {
    var obj = new JsonObject
    {
      ["state"] = v.State,
      ["detail"] = v.Detail
    };
    if (v.Remediation is not null) obj["remediation"] = v.Remediation;
    return obj;
  }

  private sealed class DockerStubState
  {
    public Dictionary<string, JsonObject> Networks { get; } = new(StringComparer.Ordinal)
    {
      ["bridge"] = new JsonObject
      {
        ["Name"] = "bridge",
        ["Driver"] = "bridge",
        ["IPAM"] = new JsonObject
        {
          ["Config"] = new JsonArray { new JsonObject { ["Gateway"] = "172.17.0.1" } }
        },
        ["Options"] = new JsonObject()
      }
    };
    public Dictionary<string, StubContainer> Containers { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, StubVolume> Volumes { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, StubImage> Images { get; } = new(StringComparer.Ordinal)
    {
      ["node:22-slim"] = new StubImage(
        "sha256:baseimage111",
        ["node:22-slim"],
        "2026-01-01T00:00:00Z",
        120_000_000,
        new Dictionary<string, string>(StringComparer.Ordinal))
    };
    public Dictionary<string, StubExec> Execs { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, string> Checkpoints { get; } = new(StringComparer.Ordinal);
    public List<JsonObject> CreatedPayloads { get; } = [];
    public List<JsonObject> UpdatePayloads { get; } = [];
    public List<JsonObject> NetworkCreatePayloads { get; } = [];
    public List<(string Id, string Path, int Bytes)> ArchivePutCalls { get; } = [];
    public Dictionary<string, string> Files { get; } = new(StringComparer.Ordinal);
    public HashSet<string> FailFirstExec409For { get; } = new(StringComparer.Ordinal);
    public bool PushErrorNext { get; set; }
    public bool PullNotFoundNext { get; set; }
    public bool CriuUnsupported { get; set; }
    public bool DanglingQueryFails { get; set; }
    public string HostGatewayIp { get; set; } = "172.17.0.1";
    public string EgressMode { get; set; } = "filtered";
    public int ContainerSeq;
    public int ExecSeq;
    public int ImageSeq;
    public byte[] TarPayload { get; } = Encoding.UTF8.GetBytes("FAKE-TAR-ARCHIVE-BYTES");
  }

  private sealed class StubContainer(string id, string name, string image)
  {
    public string Id { get; } = id;
    public string Name { get; } = name;
    public string Image { get; } = image;
    public Dictionary<string, string> Labels { get; } = new(StringComparer.Ordinal);
    public List<string> Env { get; } = [];
    public Dictionary<string, List<string>> PortBindings { get; } = new(StringComparer.Ordinal);
    public string NetworkMode { get; set; } = "molecule-sandbox";
    public string State { get; set; } = "created";
    public string CreatedAt { get; } = "2026-01-02T03:04:05Z";
    public string StartedAt { get; set; } = "0001-01-01T00:00:00Z";
    public string? ProbeKind { get; set; }
  }

  private sealed class StubVolume(string name)
  {
    public string Name { get; } = name;
    public bool Dangling { get; set; } = true;
  }

  private sealed class StubImage(
    string id,
    List<string> repoTags,
    string created,
    long size,
    Dictionary<string, string> labels)
  {
    public string Id { get; } = id;
    public List<string> RepoTags { get; } = repoTags;
    public string Created { get; } = created;
    public long Size { get; } = size;
    public Dictionary<string, string> Labels { get; } = labels;
  }

  private sealed class StubExec(string shellCmd)
  {
    public string ShellCmd { get; } = shellCmd;
    public int? ExitCode { get; set; } = 0;
  }

  private static async Task<(WebApplication App, int Port, DockerStubState State)> StartDockerStubAsync()
  {
    var state = new DockerStubState();
    var builder = WebApplication.CreateSlimBuilder();
    builder.Logging.ClearProviders();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();

    static JsonObject MakeInspect(StubContainer c)
    {
      var portsObj = new JsonObject();
      foreach (var (spec, hostIps) in c.PortBindings)
      {
        var portNum = int.Parse(spec.Split('/')[0]);
        var arr = new JsonArray();
        for (var i = 0; i < hostIps.Count; i++)
        {
          arr.Add(new JsonObject
          {
            ["HostIp"] = hostIps[i],
            ["HostPort"] = (32000 + i + (portNum % 1000)).ToString()
          });
        }
        portsObj[spec] = arr;
      }
      var labelsObj = new JsonObject();
      foreach (var (k, v) in c.Labels) labelsObj[k] = v;
      var envArr = new JsonArray();
      foreach (var e in c.Env) envArr.Add(e);

      return new JsonObject
      {
        ["Id"] = c.Id,
        ["Name"] = $"/{c.Name}",
        ["Created"] = c.CreatedAt,
        ["Config"] = new JsonObject
        {
          ["Image"] = c.Image,
          ["Labels"] = labelsObj,
          ["Env"] = envArr
        },
        ["State"] = new JsonObject
        {
          ["Status"] = c.State,
          ["Running"] = c.State == "running",
          ["Paused"] = c.State == "paused",
          ["StartedAt"] = c.StartedAt
        },
        ["NetworkSettings"] = new JsonObject
        {
          ["Ports"] = portsObj,
          ["Networks"] = new JsonObject
          {
            [c.NetworkMode] = new JsonObject { ["IPAddress"] = "172.28.0.2" }
          }
        }
      };
    }

    static async Task WriteJsonAsync(HttpContext ctx, int status, JsonNode? body)
    {
      ctx.Response.StatusCode = status;
      ctx.Response.ContentType = "application/json";
      if (body is not null) await ctx.Response.WriteAsync(body.ToJsonString());
    }

    app.Run(async ctx =>
    {
      var method = ctx.Request.Method;
      var rawPath = Regex.Replace(ctx.Request.Path.Value ?? "/", @"^/v\d+\.\d+", "");
      using var bodyMs = new MemoryStream();
      await ctx.Request.Body.CopyToAsync(bodyMs);
      var bodyBytes = bodyMs.ToArray();
      var bodyText = Encoding.UTF8.GetString(bodyBytes);
      JsonObject? bodyJson = null;
      if (bodyText.StartsWith('{'))
        bodyJson = JsonNode.Parse(bodyText) as JsonObject;

      if (method == "GET" && rawPath == "/info")
      {
        await WriteJsonAsync(ctx, 200, new JsonObject
        {
          ["DockerRootDir"] = "/var/lib/docker",
          ["HostGatewayIP"] = state.EgressMode == "no-gateway" ? "" : state.HostGatewayIp
        });
        return;
      }

      if (method == "GET" && rawPath.StartsWith("/networks/", StringComparison.Ordinal))
      {
        var name = Uri.UnescapeDataString(rawPath["/networks/".Length..]);
        if (name == "bridge" && state.EgressMode == "no-gateway")
        {
          await WriteJsonAsync(ctx, 200, new JsonObject
          {
            ["Name"] = "bridge",
            ["IPAM"] = new JsonObject { ["Config"] = new JsonArray() }
          });
          return;
        }
        if (!state.Networks.TryGetValue(name, out var net))
        {
          await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"network {name} not found" });
          return;
        }
        await WriteJsonAsync(ctx, 200, net.DeepClone());
        return;
      }

      if (method == "POST" && rawPath == "/networks/create")
      {
        if (bodyJson is not null) state.NetworkCreatePayloads.Add((JsonObject)bodyJson.DeepClone());
        var name = bodyJson?["Name"]?.GetValue<string>() ?? "molecule-sandbox";
        state.Networks[name] = new JsonObject
        {
          ["Id"] = $"net-{name}",
          ["Name"] = name,
          ["Driver"] = bodyJson?["Driver"]?.GetValue<string>() ?? "bridge",
          ["Options"] = bodyJson?["Options"]?.DeepClone() ?? new JsonObject()
        };
        await WriteJsonAsync(ctx, 201, new JsonObject { ["Id"] = $"net-{name}" });
        return;
      }

      if (method == "GET" && rawPath == "/volumes")
      {
        var filtersParam = ctx.Request.Query["filters"].ToString();
        if (!string.IsNullOrEmpty(filtersParam))
        {
          if (state.DanglingQueryFails)
          {
            await WriteJsonAsync(ctx, 500, new JsonObject { ["message"] = "dangling filter error" });
            return;
          }
          var filters = JsonNode.Parse(filtersParam) as JsonObject;
          if (filters?["dangling"] is JsonArray dArr && dArr.Any(x => x?.GetValue<string>() == "true"))
          {
            var arr = new JsonArray();
            foreach (var v in state.Volumes.Values.Where(v => v.Dangling))
            {
              arr.Add(new JsonObject { ["Name"] = v.Name, ["Driver"] = "local", ["CreatedAt"] = "2026-01-01T00:00:00Z" });
            }
            await WriteJsonAsync(ctx, 200, new JsonObject { ["Volumes"] = arr });
            return;
          }
        }
        var allArr = new JsonArray();
        foreach (var v in state.Volumes.Values)
        {
          allArr.Add(new JsonObject { ["Name"] = v.Name, ["Driver"] = "local", ["CreatedAt"] = "2026-01-01T00:00:00Z" });
        }
        await WriteJsonAsync(ctx, 200, new JsonObject { ["Volumes"] = allArr });
        return;
      }

      if (method == "POST" && rawPath == "/volumes/create")
      {
        var name = bodyJson?["Name"]?.GetValue<string>() ?? "";
        if (state.Volumes.ContainsKey(name))
        {
          await WriteJsonAsync(ctx, 409, new JsonObject { ["message"] = $"volume {name} already exists" });
          return;
        }
        state.Volumes[name] = new StubVolume(name);
        await WriteJsonAsync(ctx, 201, new JsonObject { ["Name"] = name, ["Driver"] = "local" });
        return;
      }

      if (rawPath.StartsWith("/volumes/", StringComparison.Ordinal))
      {
        var name = Uri.UnescapeDataString(rawPath["/volumes/".Length..]);
        if (method == "GET")
        {
          if (!state.Volumes.ContainsKey(name))
          {
            await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"no such volume: {name}" });
            return;
          }
          await WriteJsonAsync(ctx, 200, new JsonObject { ["Name"] = name, ["Driver"] = "local" });
          return;
        }
        if (method == "DELETE")
        {
          if (!state.Volumes.Remove(name))
          {
            await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"no such volume: {name}" });
            return;
          }
          ctx.Response.StatusCode = 204;
          return;
        }
      }

      if (method == "POST" && rawPath == "/containers/create")
      {
        var seq = ++state.ContainerSeq;
        var name = ctx.Request.Query["name"].ToString();
        if (string.IsNullOrEmpty(name)) name = $"ctr-{seq}";
        var image = bodyJson?["Image"]?.GetValue<string>() ?? "";
        if (!state.Images.ContainsKey(image))
        {
          await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"No such image: {image}" });
          return;
        }
        var id = $"ctr{seq:D12}";
        var ctr = new StubContainer(id, name, image);
        if (bodyJson?["Labels"] is JsonObject lObj)
        {
          foreach (var kv in lObj)
            if (kv.Value is not null) ctr.Labels[kv.Key] = kv.Value.GetValue<string>();
        }
        if (bodyJson?["Env"] is JsonArray eArr)
        {
          foreach (var item in eArr)
            if (item is not null) ctr.Env.Add(item.GetValue<string>());
        }
        if (bodyJson?["HostConfig"] is JsonObject hc)
        {
          if (hc["NetworkMode"]?.GetValue<string>() is string nm) ctr.NetworkMode = nm;
          if (hc["PortBindings"] is JsonObject pb)
          {
            foreach (var kv in pb)
            {
              var list = new List<string>();
              if (kv.Value is JsonArray bArr)
              {
                foreach (var b in bArr)
                  list.Add((b as JsonObject)?["HostIp"]?.GetValue<string>() ?? "127.0.0.1");
              }
              ctr.PortBindings[kv.Key] = list;
            }
          }
          if (hc["Binds"] is JsonArray binds)
          {
            foreach (var b in binds)
            {
              var bindStr = b?.GetValue<string>() ?? "";
              var volName = bindStr.Split(':')[0];
              if (state.Volumes.TryGetValue(volName, out var vol)) vol.Dangling = false;
            }
          }
        }
        ctr.ProbeKind = name.StartsWith("mol-egress-probe-l-", StringComparison.Ordinal)
          ? "listener"
          : name.StartsWith("mol-egress-probe-c-", StringComparison.Ordinal)
            ? "host-client"
            : name.StartsWith("mol-egress-probe-", StringComparison.Ordinal)
              ? "internet"
              : null;
        state.Containers[id] = ctr;
        if (ctr.ProbeKind is null && bodyJson is not null)
          state.CreatedPayloads.Add((JsonObject)bodyJson.DeepClone());
        await WriteJsonAsync(ctx, 201, new JsonObject { ["Id"] = id, ["Warnings"] = new JsonArray() });
        return;
      }

      if (method == "GET" && rawPath == "/containers/json")
      {
        var filtersParam = ctx.Request.Query["filters"].ToString();
        var labelFilters = new List<string>();
        if (!string.IsNullOrEmpty(filtersParam))
        {
          var fObj = JsonNode.Parse(filtersParam) as JsonObject;
          if (fObj?["label"] is JsonArray lfArr)
          {
            foreach (var item in lfArr)
              if (item is not null) labelFilters.Add(item.GetValue<string>());
          }
        }
        var rows = new JsonArray();
        foreach (var c in state.Containers.Values)
        {
          if (c.ProbeKind is not null) continue;
          var match = true;
          foreach (var lf in labelFilters)
          {
            var eq = lf.IndexOf('=');
            if (eq == -1)
            {
              if (!c.Labels.ContainsKey(lf)) match = false;
            }
            else
            {
              var k = lf[..eq];
              var v = lf[(eq + 1)..];
              if (!c.Labels.TryGetValue(k, out var actual) || actual != v) match = false;
            }
          }
          if (!match) continue;
          var lObj = new JsonObject();
          foreach (var (k, v) in c.Labels) lObj[k] = v;
          rows.Add(new JsonObject
          {
            ["Id"] = c.Id,
            ["Names"] = new JsonArray { $"/{c.Name}" },
            ["Image"] = c.Image,
            ["Labels"] = lObj,
            ["State"] = c.State,
            ["Status"] = c.State
          });
        }
        await WriteJsonAsync(ctx, 200, rows);
        return;
      }

      var ctrMatch = Regex.Match(rawPath, @"^/containers/([^/]+)(?:/(.*))?$");
      if (ctrMatch.Success)
      {
        var cref = Uri.UnescapeDataString(ctrMatch.Groups[1].Value);
        var sub = ctrMatch.Groups[2].Success ? ctrMatch.Groups[2].Value : "";
        if (!state.Containers.TryGetValue(cref, out var c))
          c = state.Containers.Values.FirstOrDefault(x => x.Name == cref);
        if (c is null)
        {
          if (cref == "trigger-500")
          {
            await WriteJsonAsync(ctx, 500, new JsonObject { ["message"] = "daemon failure" });
            return;
          }
          await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"No such container: {cref}" });
          return;
        }

        if (method == "GET" && sub == "json")
        {
          await WriteJsonAsync(ctx, 200, MakeInspect(c));
          return;
        }
        if (method == "POST" && sub == "start")
        {
          c.State = "running";
          c.StartedAt = "2026-01-02T03:04:06Z";
          ctx.Response.StatusCode = 204;
          return;
        }
        if (method == "POST" && sub == "stop")
        {
          c.State = "exited";
          ctx.Response.StatusCode = 204;
          return;
        }
        if (method == "POST" && sub == "pause")
        {
          c.State = "paused";
          ctx.Response.StatusCode = 204;
          return;
        }
        if (method == "POST" && sub == "unpause")
        {
          c.State = "running";
          ctx.Response.StatusCode = 204;
          return;
        }
        if (method == "DELETE" && sub == "")
        {
          state.Containers.Remove(c.Id);
          ctx.Response.StatusCode = 204;
          return;
        }
        if (method == "POST" && sub == "update")
        {
          if (bodyJson is not null) state.UpdatePayloads.Add((JsonObject)bodyJson.DeepClone());
          await WriteJsonAsync(ctx, 200, new JsonObject { ["Warnings"] = new JsonArray() });
          return;
        }
        if (method == "POST" && sub == "wait")
        {
          var code = c.ProbeKind switch
          {
            "internet" => state.EgressMode == "open-internet" ? 9 : 0,
            "host-client" => state.EgressMode == "open-host" ? 9 : 0,
            "listener" => state.EgressMode == "open-host" ? 10 : 11,
            _ => 0
          };
          await WriteJsonAsync(ctx, 200, new JsonObject { ["StatusCode"] = code });
          return;
        }
        if (method == "GET" && sub == "logs")
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "text/plain";
          await ctx.Response.WriteAsync(c.ProbeKind == "listener" ? "MOL_LISTENER_READY\n" : "");
          return;
        }
        if (sub == "archive")
        {
          var aPath = ctx.Request.Query["path"].ToString();
          if (method == "GET")
          {
            ctx.Response.StatusCode = 200;
            ctx.Response.ContentType = "application/x-tar";
            await ctx.Response.Body.WriteAsync(state.TarPayload);
            return;
          }
          if (method == "PUT")
          {
            state.ArchivePutCalls.Add((c.Id, aPath, bodyBytes.Length));
            ctx.Response.StatusCode = 200;
            return;
          }
        }
        if (sub == "checkpoints" && method == "POST")
        {
          if (state.CriuUnsupported)
          {
            await WriteJsonAsync(ctx, 501, new JsonObject { ["message"] = "experimental feature checkpoint is not enabled" });
            return;
          }
          var cpName = bodyJson?["CheckpointID"]?.GetValue<string>() ?? "mol-hibernate";
          state.Checkpoints[$"{c.Id}:{cpName}"] = cpName;
          if (bodyJson?["Exit"]?.GetValue<bool>() == true) c.State = "exited";
          ctx.Response.StatusCode = 201;
          return;
        }
        if (sub.StartsWith("checkpoints/", StringComparison.Ordinal) && method == "DELETE")
        {
          var cpName = Uri.UnescapeDataString(sub["checkpoints/".Length..]);
          state.Checkpoints.Remove($"{c.Id}:{cpName}");
          ctx.Response.StatusCode = 204;
          return;
        }
        if (method == "POST" && sub == "exec")
        {
          if (state.FailFirstExec409For.Remove(c.Id))
          {
            await WriteJsonAsync(ctx, 409, new JsonObject { ["message"] = $"Container {c.Id} is not running" });
            return;
          }
          var execId = $"exec-{++state.ExecSeq}";
          var cmdArr = bodyJson?["Cmd"] as JsonArray;
          var parts = cmdArr?.Select(x => x?.GetValue<string>() ?? "").ToArray() ?? [];
          var shellCmd = parts.Length >= 3 && parts[0] == "sh" && parts[1] == "-c" ? parts[2] : string.Join(' ', parts);
          state.Execs[execId] = new StubExec(shellCmd);
          await WriteJsonAsync(ctx, 201, new JsonObject { ["Id"] = execId });
          return;
        }
      }

      var execMatch = Regex.Match(rawPath, @"^/exec/([^/]+)/(start|json|resize)$");
      if (execMatch.Success)
      {
        var execId = Uri.UnescapeDataString(execMatch.Groups[1].Value);
        var op = execMatch.Groups[2].Value;
        if (!state.Execs.TryGetValue(execId, out var ex))
        {
          await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"No such exec instance: {execId}" });
          return;
        }
        if (op == "start")
        {
          var cmd = ex.ShellCmd;
          var stdout = "";
          var stderr = "";
          if (cmd.Contains("__INDETERMINATE__", StringComparison.Ordinal))
          {
            ex.ExitCode = null;
          }
          else if (cmd.StartsWith("cat ", StringComparison.Ordinal))
          {
            var m = Regex.Match(cmd, @"^cat '([^']+)'$");
            var p = m.Success ? m.Groups[1].Value : "";
            if (state.Files.TryGetValue(p, out var content))
            {
              stdout = content;
              ex.ExitCode = 0;
            }
            else
            {
              stderr = $"cat: {p}: No such file or directory";
              ex.ExitCode = 1;
            }
          }
          else if (cmd.Contains("| base64 -d > ", StringComparison.Ordinal))
          {
            var m = Regex.Match(cmd, @"echo '([^']*)' \| base64 -d > '([^']+)'");
            if (m.Success)
              state.Files[m.Groups[2].Value] = Encoding.UTF8.GetString(Convert.FromBase64String(m.Groups[1].Value));
            ex.ExitCode = 0;
          }
          else if (cmd.Contains("| base64 -d >> ", StringComparison.Ordinal))
          {
            var m = Regex.Match(cmd, @"echo '([^']*)' \| base64 -d >> '([^']+)'");
            if (m.Success)
            {
              var prev = state.Files.GetValueOrDefault(m.Groups[2].Value, "");
              state.Files[m.Groups[2].Value] = prev + Encoding.UTF8.GetString(Convert.FromBase64String(m.Groups[1].Value));
            }
            ex.ExitCode = 0;
          }
          else if (cmd.StartsWith("ls -la --time-style=+%s ", StringComparison.Ordinal))
          {
            if (cmd.Contains("/missing", StringComparison.Ordinal))
            {
              stderr = "ls: cannot access '/missing/': No such file or directory";
              ex.ExitCode = 2;
            }
            else
            {
              stdout = string.Join('\n', [
                "total 12",
                "drwxr-xr-x 2 root root 4096 1700000000 .",
                "drwxr-xr-x 3 root root 4096 1700000000 ..",
                "drwxr-xr-x 2 root root 4096 1700000001 src",
                "-rw-r--r-- 1 root root 42 1700000002 hello.txt",
                "lrwxrwxrwx 1 root root 9 1700000003 link.txt -> hello.txt"
              ]) + "\n";
              ex.ExitCode = 0;
            }
          }
          else if (cmd.StartsWith("rm -rf ", StringComparison.Ordinal))
          {
            var m = Regex.Match(cmd, @"^rm -rf '([^']+)'$");
            if (m.Success) state.Files.Remove(m.Groups[1].Value);
            ex.ExitCode = 0;
          }
          else if (cmd.Contains("echo out && echo err >&2", StringComparison.Ordinal))
          {
            stdout = "out\n";
            stderr = "err\n";
            ex.ExitCode = 0;
          }
          else
          {
            stdout = $"ran:{cmd}";
            ex.ExitCode = 0;
          }
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/vnd.docker.raw-stream";
          await ctx.Response.Body.WriteAsync(EncodeDockerMux(stdout, stderr));
          return;
        }
        if (op == "json")
        {
          var obj = new JsonObject
          {
            ["Id"] = execId,
            ["Running"] = false,
            ["ExitCode"] = ex.ExitCode.HasValue ? JsonValue.Create(ex.ExitCode.Value) : null
          };
          await WriteJsonAsync(ctx, 200, obj);
          return;
        }
        if (op == "resize")
        {
          ctx.Response.StatusCode = 200;
          return;
        }
      }

      if (method == "POST" && rawPath == "/commit")
      {
        var repo = ctx.Request.Query["repo"].ToString();
        var tag = ctx.Request.Query["tag"].ToString();
        var imgRef = $"{repo}:{tag}";
        var labels = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var ch in ctx.Request.Query["changes"])
        {
          if (ch is null) continue;
          var m = Regex.Match(ch, @"^LABEL\s+([^=]+)=(.*)$");
          if (m.Success) labels[m.Groups[1].Value] = m.Groups[2].Value.Trim('"');
        }
        var imgId = $"sha256:tpl{++state.ImageSeq:D8}";
        state.Images[imgRef] = new StubImage(imgId, [imgRef], "2026-01-03T00:00:00Z", 45_000_000, labels);
        await WriteJsonAsync(ctx, 201, new JsonObject { ["Id"] = imgId });
        return;
      }

      if (method == "GET" && rawPath == "/images/json")
      {
        var filtersParam = ctx.Request.Query["filters"].ToString();
        var labelFilters = new List<string>();
        if (!string.IsNullOrEmpty(filtersParam))
        {
          var fObj = JsonNode.Parse(filtersParam) as JsonObject;
          if (fObj?["label"] is JsonArray lfArr)
          {
            foreach (var item in lfArr)
              if (item is not null) labelFilters.Add(item.GetValue<string>());
          }
        }
        var rows = new JsonArray();
        foreach (var img in state.Images.Values)
        {
          var match = true;
          foreach (var lf in labelFilters)
          {
            var eq = lf.IndexOf('=');
            if (eq == -1)
            {
              if (!img.Labels.ContainsKey(lf)) match = false;
            }
            else
            {
              if (!img.Labels.TryGetValue(lf[..eq], out var actual) || actual != lf[(eq + 1)..]) match = false;
            }
          }
          if (!match) continue;
          var rt = new JsonArray();
          foreach (var t in img.RepoTags) rt.Add(t);
          var lObj = new JsonObject();
          foreach (var (k, v) in img.Labels) lObj[k] = v;
          rows.Add(new JsonObject
          {
            ["Id"] = img.Id,
            ["RepoTags"] = rt,
            ["Created"] = DateTimeOffset.Parse(img.Created).ToUnixTimeSeconds(),
            ["Size"] = img.Size,
            ["Labels"] = lObj
          });
        }
        await WriteJsonAsync(ctx, 200, rows);
        return;
      }

      if (method == "POST" && rawPath == "/images/create")
      {
        var fromImage = ctx.Request.Query["fromImage"].ToString();
        var tag = ctx.Request.Query["tag"].ToString();
        if (string.IsNullOrEmpty(tag)) tag = "latest";
        var fullRef = $"{fromImage}:{tag}";
        if (state.PullNotFoundNext)
        {
          state.PullNotFoundNext = false;
          await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"manifest for {fullRef} not found: manifest unknown" });
          return;
        }
        state.Images[fullRef] = new StubImage(
          $"sha256:pulled{++state.ImageSeq:D6}",
          [fullRef],
          "2026-01-04T00:00:00Z",
          50_000_000,
          new Dictionary<string, string>(StringComparer.Ordinal)
          {
            ["molecule.template"] = "true",
            ["molecule.template-id"] = tag,
            ["molecule.template-project"] = "proj-1"
          });
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = "application/x-ndjson";
        await ctx.Response.WriteAsync("{\"status\":\"Pulling\"}\n{\"status\":\"Status: Downloaded\"}\n");
        return;
      }

      var imgMatch = Regex.Match(rawPath, @"^/images/(.+?)/(json|tag|push)$");
      if (imgMatch.Success)
      {
        var imgRef = Uri.UnescapeDataString(imgMatch.Groups[1].Value);
        var op = imgMatch.Groups[2].Value;
        if (op == "json" && method == "GET")
        {
          if (!state.Images.TryGetValue(imgRef, out var img))
          {
            await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"No such image: {imgRef}" });
            return;
          }
          var rt = new JsonArray();
          foreach (var t in img.RepoTags) rt.Add(t);
          var lObj = new JsonObject();
          foreach (var (k, v) in img.Labels) lObj[k] = v;
          await WriteJsonAsync(ctx, 200, new JsonObject
          {
            ["Id"] = img.Id,
            ["RepoTags"] = rt,
            ["Created"] = img.Created,
            ["Size"] = img.Size,
            ["Config"] = new JsonObject { ["Labels"] = lObj }
          });
          return;
        }
        if (op == "tag" && method == "POST")
        {
          if (!state.Images.TryGetValue(imgRef, out var src))
          {
            await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"No such image: {imgRef}" });
            return;
          }
          var repo = ctx.Request.Query["repo"].ToString();
          var tag = ctx.Request.Query["tag"].ToString();
          if (string.IsNullOrEmpty(tag)) tag = "latest";
          var target = $"{repo}:{tag}";
          state.Images[target] = new StubImage(src.Id, [target], src.Created, src.Size, new Dictionary<string, string>(src.Labels, StringComparer.Ordinal));
          ctx.Response.StatusCode = 201;
          return;
        }
        if (op == "push" && method == "POST")
        {
          ctx.Response.StatusCode = 200;
          ctx.Response.ContentType = "application/x-ndjson";
          if (state.PushErrorNext)
          {
            state.PushErrorNext = false;
            await ctx.Response.WriteAsync("{\"status\":\"Pushing\"}\n{\"errorDetail\":{\"message\":\"unauthorized: access denied\"},\"error\":\"unauthorized: access denied\"}\n");
            return;
          }
          await ctx.Response.WriteAsync("{\"status\":\"Pushing\"}\n{\"aux\":{\"Digest\":\"sha256:abc\"}}\n");
          return;
        }
      }

      if (method == "DELETE" && rawPath.StartsWith("/images/", StringComparison.Ordinal))
      {
        var imgRef = Uri.UnescapeDataString(rawPath["/images/".Length..]);
        if (!state.Images.Remove(imgRef))
        {
          await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"No such image: {imgRef}" });
          return;
        }
        await WriteJsonAsync(ctx, 200, new JsonArray { new JsonObject { ["Untagged"] = imgRef } });
        return;
      }

      await WriteJsonAsync(ctx, 404, new JsonObject { ["message"] = $"Unhandled stub route: {method} {rawPath}" });
    });

    await app.StartAsync();
    var uri = new Uri(app.Urls.First());
    return (app, uri.Port, state);
  }

  [Fact]
  public async Task DockerCodeSandboxMatchesPublishedContract()
  {
    var expected = await Published.RunJson("code-sandbox-docker-e2b.mjs", "{\"mode\":\"docker\"}");

    // 1. Pure helpers: ResolvePublishPorts & WithTransientRetryAsync
    AssertJsonEqual(expected["publishPorts"]!["defaults"], JsonSerializer.SerializeToNode(DockerCodeSandboxProvider.ResolvePublishPorts(null)), "publishPorts.defaults");
    AssertJsonEqual(expected["publishPorts"]!["deduped"], JsonSerializer.SerializeToNode(DockerCodeSandboxProvider.ResolvePublishPorts([3000, 3000, 8080])), "publishPorts.deduped");
    AssertJsonEqual(expected["publishPorts"]!["zeroErr"], CaptureSync(() => JsonSerializer.SerializeToNode(DockerCodeSandboxProvider.ResolvePublishPorts([0]))), "publishPorts.zeroErr");
    AssertJsonEqual(expected["publishPorts"]!["highErr"], CaptureSync(() => JsonSerializer.SerializeToNode(DockerCodeSandboxProvider.ResolvePublishPorts([70000]))), "publishPorts.highErr");

    var retryCount = 0;
    var retrySuccess = await DockerCodeSandboxProvider.WithTransientRetryAsync(
      () =>
      {
        retryCount++;
        if (retryCount < 3) throw new IOException("connect ECONNREFUSED 127.0.0.1:2375");
        return Task.FromResult("recovered");
      },
      "test-retry",
      attempts: 3,
      delayMs: _ => 0,
      sleep: (_, _) => Task.CompletedTask);
    Assert.Equal(expected["retry"]!["retrySuccess"]!.GetValue<string>(), retrySuccess);
    Assert.Equal(expected["retry"]!["retryCount"]!.GetValue<int>(), retryCount);

    var adoptCalls = 0;
    var retryAdopted = await DockerCodeSandboxProvider.WithTransientRetryAsync<string>(
      () =>
      {
        adoptCalls++;
        throw new TimeoutException("Docker API timeout on POST /containers/create");
      },
      "test-adopt",
      attempts: 3,
      onRetry: () => Task.FromResult<string?>("adopted-id"),
      delayMs: _ => 0,
      sleep: (_, _) => Task.CompletedTask);
    Assert.Equal(expected["retry"]!["retryAdopted"]!.GetValue<string>(), retryAdopted);
    Assert.Equal(expected["retry"]!["adoptCalls"]!.GetValue<int>(), adoptCalls);

    var nonTransientCalls = 0;
    var retryNonTransient = await CaptureAsync(async () =>
    {
      var val = await DockerCodeSandboxProvider.WithTransientRetryAsync<string>(
        () =>
        {
          nonTransientCalls++;
          throw new InvalidOperationException("Docker API 404: No such image");
        },
        "test-404",
        attempts: 3,
        delayMs: _ => 0,
        sleep: (_, _) => Task.CompletedTask);
      return JsonValue.Create(val);
    });
    AssertJsonEqual(expected["retry"]!["retryNonTransient"], retryNonTransient, "retry.nonTransient");
    Assert.Equal(expected["retry"]!["nonTransientCalls"]!.GetValue<int>(), nonTransientCalls);

    // 2. Production & endpoint guards
    static Func<string, string?> ProdEnv(string? dockerHost = null) => key => key switch
    {
      "NODE_ENV" => "production",
      "DOCKER_HOST" => dockerHost,
      _ => null
    };

    var bridgeProdErr = await CaptureVoidAsync(() =>
      new DockerCodeSandboxProvider(new DockerCodeSandboxConfig(Network: "bridge", Host: "127.0.0.1", Port: 1), env: ProdEnv())
        .CreateAsync(new SandboxConfig(ProjectId: "p1")));
    var wildcardProdErr = await CaptureVoidAsync(() =>
      new DockerCodeSandboxProvider(new DockerCodeSandboxConfig(Host: "127.0.0.1", Port: 1, PublishHostIp: "0.0.0.0", Network: "mol-net"), env: ProdEnv())
        .CreateAsync(new SandboxConfig(ProjectId: "p2")));
    var invalidBindIpErr = await CaptureVoidAsync(() =>
      new DockerCodeSandboxProvider(new DockerCodeSandboxConfig(Host: "127.0.0.1", Port: 1, PublishHostIp: "not-an-ip", Network: "mol-net"), env: ProdEnv())
        .CreateAsync(new SandboxConfig(ProjectId: "p3")));
    var ambientTcpProdErr = await CaptureVoidAsync(() =>
      new DockerCodeSandboxProvider(new DockerCodeSandboxConfig(), env: ProdEnv("tcp://10.0.0.5:2375"))
        .ListAsync("u1"));

    AssertJsonEqual(expected["guards"]!["bridgeProdErr"], bridgeProdErr, "guards.bridgeProdErr");
    AssertJsonEqual(expected["guards"]!["wildcardProdErr"], wildcardProdErr, "guards.wildcardProdErr");
    AssertJsonEqual(expected["guards"]!["invalidBindIpErr"], invalidBindIpErr, "guards.invalidBindIpErr");
    AssertJsonEqual(expected["guards"]!["ambientTcpProdErr"], ambientTcpProdErr, "guards.ambientTcpProdErr");

    // 3. Full Docker Engine HTTP stub
    var (app, port, state) = await StartDockerStubAsync();
    try
    {
      Func<string, string?> cleanEnv = _ => null;
      var fastTransport = new DockerCodeSandboxTransport { SleepAsync = (_, _) => Task.CompletedTask };
      var provider = new DockerCodeSandboxProvider(
        new DockerCodeSandboxConfig(
          Host: "127.0.0.1",
          Port: port,
          BaseImage: "node:22-slim",
          Network: "mol-test-net",
          LabelPrefix: "molecule",
          PublishHostIp: "127.0.0.1",
          TemplateRepository: "mol-tpl"),
        env: cleanEnv,
        transport: fastTransport);

      Assert.Equal(expected["providerName"]!.GetValue<string>(), provider.Name);
      Assert.Equal(expected["hostingCapabilities"]!["longLived"]!.GetValue<bool>(), provider.HostingCapabilities.LongLived);
      Assert.Equal(expected["hostingCapabilities"]!["routable"]!.GetValue<bool>(), provider.HostingCapabilities.Routable);

      // Invalid id guards
      Assert.Null(await provider.GetAsync("../escape"));
      Assert.Null(await provider.DescribeAsync("../escape"));
      AssertJsonEqual(expected["invalidIdDestroy"], await CaptureVoidAsync(() => provider.DestroyAsync("../escape")), "invalidIdDestroy");

      // Volumes
      await provider.CreateVolumeAsync("vol-proj-1");
      await provider.CreateVolumeAsync("vol-proj-1"); // 409 idempotent
      Assert.Equal(expected["volumes"]!["volExistsBefore"]!.GetValue<bool>(), await provider.VolumeExistsAsync("vol-proj-1"));
      Assert.Equal(expected["volumes"]!["volMissing"]!.GetValue<bool>(), await provider.VolumeExistsAsync("vol-none"));

      // Missing templateId throws
      var missingTplErr = await CaptureVoidAsync(() =>
        provider.CreateAsync(new SandboxConfig(ProjectId: "proj-missing", TemplateId: "no-such-tpl")));
      AssertJsonEqual(expected["missingTemplateCreate"], missingTplErr, "missingTemplateCreate");

      // Create sandbox
      var sbx = await provider.CreateAsync(new SandboxConfig(
        ProjectId: "proj-1",
        Env: new Dictionary<string, string> { ["FOO"] = "bar" },
        Labels: new Dictionary<string, string> { ["tier"] = "pro" },
        Resources: new SandboxResources(Cpu: 2, MemoryMB: 1024),
        VolumeName: "vol-proj-1",
        VolumeMountPath: "/workspace",
        Command: ["sleep", "infinity"],
        RestartPolicy: "unless-stopped"));

      var netPayload = state.NetworkCreatePayloads[0];
      Assert.Equal(expected["networkCreated"]!["name"]!.GetValue<string>(), netPayload["Name"]!.GetValue<string>());
      Assert.Equal(expected["networkCreated"]!["driver"]!.GetValue<string>(), netPayload["Driver"]!.GetValue<string>());
      Assert.Equal(expected["networkCreated"]!["enableIcc"]!.GetValue<string>(), netPayload["Options"]!["com.docker.network.bridge.enable_icc"]!.GetValue<string>());

      var ctrPayload = state.CreatedPayloads[0];
      Assert.Equal(expected["createdContainer"]!["image"]!.GetValue<string>(), ctrPayload["Image"]!.GetValue<string>());
      AssertJsonEqual(expected["createdContainer"]!["cmd"], ctrPayload["Cmd"], "createdContainer.cmd");
      Assert.Equal(expected["createdContainer"]!["memory"]!.GetValue<long>(), ctrPayload["HostConfig"]!["Memory"]!.GetValue<long>());
      Assert.Equal(expected["createdContainer"]!["memorySwap"]!.GetValue<long>(), ctrPayload["HostConfig"]!["MemorySwap"]!.GetValue<long>());
      Assert.Equal(expected["createdContainer"]!["nanoCpus"]!.GetValue<long>(), ctrPayload["HostConfig"]!["NanoCPUs"]!.GetValue<long>());
      Assert.Equal(expected["createdContainer"]!["pidsLimit"]!.GetValue<int>(), ctrPayload["HostConfig"]!["PidsLimit"]!.GetValue<int>());
      AssertJsonEqual(expected["createdContainer"]!["binds"], ctrPayload["HostConfig"]!["Binds"], "createdContainer.binds");
      Assert.Equal(expected["createdContainer"]!["restartPolicy"]!.GetValue<string>(), ctrPayload["HostConfig"]!["RestartPolicy"]!["Name"]!.GetValue<string>());
      Assert.Equal("proj-1", ctrPayload["Labels"]!["molecule.projectId"]!.GetValue<string>());
      Assert.Equal("pro", ctrPayload["Labels"]!["tier"]!.GetValue<string>());

      // Volumes listing (normal + dangling failure safe fallback)
      await provider.CreateVolumeAsync("vol-dangling");
      var volsNormal = (await provider.ListVolumesAsync())
        .OrderBy(v => v.Name, StringComparer.Ordinal)
        .Select(v => new JsonObject { ["name"] = v.Name, ["attached"] = v.Attached })
        .ToArray();
      AssertJsonEqual(expected["volumes"]!["volumesNormal"], new JsonArray(volsNormal), "volumes.normal");

      state.DanglingQueryFails = true;
      var volsErr = (await provider.ListVolumesAsync())
        .OrderBy(v => v.Name, StringComparer.Ordinal)
        .Select(v => new JsonObject { ["name"] = v.Name, ["attached"] = v.Attached })
        .ToArray();
      state.DanglingQueryFails = false;
      AssertJsonEqual(expected["volumes"]!["volumesDanglingErr"], new JsonArray(volsErr), "volumes.danglingErr");

      // Describe before start -> startedAt null, stopped
      var descBeforeStart = await provider.DescribeAsync(sbx.Id);
      Assert.NotNull(descBeforeStart);
      Assert.Equal(expected["lookup"]!["beforeStartStatus"]!.GetValue<string>(), descBeforeStart.Status);
      Assert.Equal(expected["lookup"]!["beforeStartStartedAtNull"]!.GetValue<bool>(), descBeforeStart.StartedAt is null);

      await sbx.StartAsync();

      // Get / Describe / List / Find
      var fetched = await provider.GetAsync(sbx.Id);
      Assert.NotNull(fetched);
      Assert.Equal(expected["lookup"]!["fetchedStatus"]!.GetValue<string>(), fetched.Status);
      Assert.Null(await provider.GetAsync("nonexistent-id"));
      AssertJsonEqual(expected["lookup"]!["errorGet"], await CaptureVoidAsync(() => provider.GetAsync("trigger-500")), "lookup.errorGet");

      var described = await provider.DescribeAsync(sbx.Id);
      Assert.NotNull(described);
      Assert.Equal(expected["lookup"]!["describedStatus"]!.GetValue<string>(), described.Status);
      Assert.Equal(expected["lookup"]!["describedProjectId"]!.GetValue<string>(), described.ProjectId);
      Assert.Equal(expected["lookup"]!["describedStartedAtNonNull"]!.GetValue<bool>(), described.StartedAt is not null);
      Assert.Equal(expected["lookup"]!["describedHasPorts"]!.GetValue<bool>(), described.Ports.Count > 0);
      Assert.Null(await provider.DescribeAsync("nonexistent-id"));

      Assert.Equal(expected["lookup"]!["listedCount"]!.GetValue<int>(), (await provider.ListAsync("u1")).Count);
      Assert.Equal(expected["lookup"]!["foundByProjectCount"]!.GetValue<int>(), (await provider.FindAsync(new SandboxQuery(ProjectId: "proj-1"))).Count);
      Assert.Equal(expected["lookup"]!["foundByLabelCount"]!.GetValue<int>(), (await provider.FindAsync(new SandboxQuery(Labels: new Dictionary<string, string> { ["tier"] = "pro" }))).Count);
      Assert.Equal(expected["lookup"]!["foundByStatusStoppedCount"]!.GetValue<int>(), (await provider.FindAsync(new SandboxQuery(Statuses: ["stopped"]))).Count);

      // Preview URL
      Assert.Equal(expected["preview5173"]!.GetValue<string>(), sbx.GetPreviewUrl(5173));
      Assert.Equal(expected["preview4000"]!.GetValue<string>(), sbx.GetPreviewUrl(4000));

      // Exec: mux, 409 auto-start retry, indeterminate -1
      AssertJsonEqual(expected["exec"]!["execMux"], ToExecJson(await sbx.ExecAsync("echo out && echo err >&2")), "exec.mux");
      state.FailFirstExec409For.Add(sbx.Id);
      AssertJsonEqual(expected["exec"]!["exec409Retry"], ToExecJson(await sbx.ExecAsync("echo after-409")), "exec.409Retry");
      AssertJsonEqual(expected["exec"]!["execIndeterminate"], ToExecJson(await sbx.ExecAsync("echo __INDETERMINATE__")), "exec.indeterminate");

      // Files
      await sbx.WriteFileAsync("/workspace/hello.txt", "hello docker");
      Assert.Equal(expected["files"]!["readBack"]!.GetValue<string>(), await sbx.ReadFileAsync("/workspace/hello.txt"));
      AssertJsonEqual(expected["files"]!["readMissing"], await CaptureAsync(async () => JsonValue.Create(await sbx.ReadFileAsync("/workspace/nope.txt"))), "files.readMissing");
      var dirJson = new JsonArray((await sbx.ReadDirAsync("/workspace")).Select(ToDirEntryJson).ToArray());
      AssertJsonEqual(expected["files"]!["dirEntries"], dirJson, "files.dirEntries");
      AssertJsonEqual(expected["files"]!["dirMissing"], await CaptureVoidAsync(() => sbx.ReadDirAsync("/missing")), "files.dirMissing");
      await sbx.DeleteFileAsync("/workspace/hello.txt");

      // Archive export & import
      var exportable = (IArchiveExportSandbox)sbx;
      var importable = (IArchiveImportSandbox)sbx;
      using (var ms = new MemoryStream())
      {
        await foreach (var chunk in await exportable.ExportFilesAsync("/workspace")) ms.Write(chunk);
        Assert.Equal(expected["archive"]!["exportedText"]!.GetValue<string>(), Encoding.UTF8.GetString(ms.ToArray()));
      }
      AssertJsonEqual(expected["archive"]!["exportInvalidPath"], await CaptureVoidAsync(() => exportable.ExportFilesAsync("relative/path")), "archive.exportInvalidPath");
      await importable.ImportFilesAsync("/workspace", BytesStream(Encoding.UTF8.GetBytes("IMPORT-TAR")));
      AssertJsonEqual(expected["archive"]!["importInvalidPath"], await CaptureVoidAsync(() => importable.ImportFilesAsync("../escape", BytesStream("x"u8.ToArray()))), "archive.importInvalidPath");

      // Resources
      var adjustable = (IResourceAdjustableSandbox)sbx;
      await adjustable.SetResourcesAsync(new SandboxResources(Cpu: 4, MemoryMB: 2048));
      AssertJsonEqual(expected["resources"]!["updatePayload"], state.UpdatePayloads[0], "resources.updatePayload");
      AssertJsonEqual(expected["resources"]!["setResourcesDiskErr"], await CaptureVoidAsync(() => adjustable.SetResourcesAsync(new SandboxResources(DiskMB: 10240))), "resources.diskErr");

      // Hibernate & resume (CRIU)
      var hib = (IHibernatableSandbox)sbx;
      AssertJsonEqual(expected["hibernate"]!["hibCriu"], ToHibernationJson(await hib.HibernateAsync()), "hibernate.criu");
      AssertJsonEqual(expected["hibernate"]!["resCriu"], ToHibernationJson(await hib.ResumeAsync()), "resume.criu");

      // Hibernate & resume (501 unsupported fallback)
      state.CriuUnsupported = true;
      var noCriuProvider = new DockerCodeSandboxProvider(
        new DockerCodeSandboxConfig(Host: "127.0.0.1", Port: port, BaseImage: "node:22-slim", Network: "mol-test-net", LabelPrefix: "molecule"),
        env: cleanEnv,
        transport: fastTransport);
      var noCriuSbx = (IHibernatableSandbox)(await noCriuProvider.GetAsync(sbx.Id))!;
      AssertJsonEqual(expected["hibernate"]!["hibFallback"], ToHibernationJson(await noCriuSbx.HibernateAsync()), "hibernate.fallback");
      AssertJsonEqual(expected["hibernate"]!["resFallback"], ToHibernationJson(await noCriuSbx.ResumeAsync()), "resume.fallback");
      state.CriuUnsupported = false;

      // Passive readOnly (running -> available, paused/stopped -> null)
      var roRunning = await provider.ReadOnlyAsync(sbx.Id);
      Assert.Equal(expected["readOnly"]!["runningAvailable"]!.GetValue<bool>(), roRunning is not null);
      Assert.NotNull(roRunning?.ExportFilesAsync);
      using (var ms = new MemoryStream())
      {
        await foreach (var chunk in await roRunning.ExportFilesAsync!("/workspace", CancellationToken.None)) ms.Write(chunk);
        Assert.Equal(expected["readOnly"]!["readOnlyExportText"]!.GetValue<string>(), Encoding.UTF8.GetString(ms.ToArray()));
      }
      await sbx.SleepAsync();
      Assert.Null(await provider.ReadOnlyAsync(sbx.Id));
      await sbx.WakeAsync();
      await sbx.StopAsync();
      Assert.Null(await provider.ReadOnlyAsync(sbx.Id));
      await sbx.StartAsync();

      // Templates
      var committedEmpty = await provider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "tpl-1", CapturePaths: []));
      Assert.Equal(expected["templates"]!["commitEmptyPathsErr"]!["value"]!["id"]!.GetValue<string>(), committedEmpty.Id);
      Assert.Equal(expected["templates"]!["commitEmptyPathsErr"]!["value"]!["ref"]!.GetValue<string>(), committedEmpty.Ref);

      var committed = await provider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "tpl-1", CapturePaths: ["/workspace"], Label: "react"));
      Assert.Equal(expected["templates"]!["committedId"]!.GetValue<string>(), committed.Id);
      Assert.Equal(expected["templates"]!["committedRef"]!.GetValue<string>(), committed.Ref);
      Assert.Equal(expected["templates"]!["gotTplId"]!.GetValue<string>(), (await provider.GetTemplateAsync("tpl-1"))?.Id);
      Assert.Null(await provider.GetTemplateAsync("tpl-missing"));
      Assert.Equal(expected["templates"]!["listedCount"]!.GetValue<int>(), (await provider.ListTemplatesAsync()).Count);
      AssertJsonEqual(expected["templates"]!["publishNoRegistryErr"], await CaptureVoidAsync(() => provider.PublishTemplateAsync("tpl-1")), "templates.publishNoRegistry");
      AssertJsonEqual(expected["templates"]!["fetchNoRegistryErr"], await CaptureVoidAsync(() => provider.FetchTemplateAsync("tpl-1")), "templates.fetchNoRegistry");

      var sbxFromTpl = await provider.CreateAsync(new SandboxConfig(ProjectId: "proj-from-tpl", TemplateId: "tpl-1"));
      AssertJsonEqual(expected["templates"]!["removeInUseErr"], await CaptureVoidAsync(() => provider.RemoveTemplateAsync("tpl-1")), "templates.removeInUse");
      await provider.DestroyAsync(sbxFromTpl.Id);
      await provider.RemoveTemplateAsync("tpl-1");
      Assert.Null(await provider.GetTemplateAsync("tpl-1"));

      // Registry publish/fetch + NDJSON stream error + 404 fetch
      var regProvider = new DockerCodeSandboxProvider(
        new DockerCodeSandboxConfig(
          Host: "127.0.0.1",
          Port: port,
          BaseImage: "node:22-slim",
          Network: "mol-test-net",
          LabelPrefix: "molecule",
          TemplateRepository: "mol-tpl",
          TemplateRegistry: "registry.example.test/org"),
        env: cleanEnv,
        transport: fastTransport);
      await regProvider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "tpl-reg", CapturePaths: ["/workspace"]));
      await regProvider.PublishTemplateAsync("tpl-reg");
      state.PushErrorNext = true;
      AssertJsonEqual(expected["templates"]!["publishStreamErr"], await CaptureVoidAsync(() => regProvider.PublishTemplateAsync("tpl-reg")), "templates.publishStreamErr");
      var fetchedRemote = await regProvider.FetchTemplateAsync("tpl-remote");
      Assert.Equal(expected["templates"]!["fetchedRemoteId"]!.GetValue<string>(), fetchedRemote?.Id);
      state.PullNotFoundNext = true;
      Assert.Null(await regProvider.FetchTemplateAsync("tpl-absent"));

      // Capacity over TCP
      var cap = await provider.CapacityAsync();
      Assert.Null(cap.Admits);
      Assert.Null(cap.Headroom.DiskBytes);
      Assert.Null(cap.Headroom.Inodes);
      Assert.Null(cap.Headroom.MemoryBytes);
      Assert.Equal(expected["capacityTcp"]!["hasDetail"]!.GetValue<bool>(), !string.IsNullOrEmpty(cap.Detail));

      // Egress verification (filtered, open-internet, open-host, no-gateway)
      state.EgressMode = "filtered";
      Assert.Equal(expected["egress"]!["filtered"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
      state.EgressMode = "open-internet";
      Assert.Equal(expected["egress"]!["openInternet"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
      state.EgressMode = "open-host";
      Assert.Equal(expected["egress"]!["openHost"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
      state.EgressMode = "no-gateway";
      Assert.Equal(expected["egress"]!["noGateway"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);

      // Cleanup
      await provider.DestroyAsync(sbx.Id);
      await provider.RemoveVolumeAsync("vol-proj-1");
      await provider.RemoveVolumeAsync("vol-dangling");
      Assert.Equal(expected["volumes"]!["volExistsAfterRemove"]!.GetValue<bool>(), await provider.VolumeExistsAsync("vol-proj-1"));
    }
    finally
    {
      await app.StopAsync();
      await app.DisposeAsync();
    }
  }

  // ==========================================================================
  // E2B Fake Client + Real HTTP Stub Tests
  // ==========================================================================

  private sealed class InMemoryE2bReadHandleStore : IE2bReadHandleStore
  {
    private readonly ConcurrentDictionary<string, string> store = new(StringComparer.Ordinal);
    public Task<string?> GetAsync(string id, CancellationToken cancel = default) =>
      Task.FromResult(store.TryGetValue(id, out var v) ? v : null);
    public Task SetAsync(string id, string serialized, CancellationToken cancel = default)
    {
      store[id] = serialized;
      return Task.CompletedTask;
    }
  }

  private sealed class FakeE2bSandboxRecord(string sandboxId, string templateId)
  {
    public string SandboxId { get; } = sandboxId;
    public string TemplateId { get; } = templateId;
    public string State { get; set; } = "running";
    public Dictionary<string, string> Metadata { get; } = new(StringComparer.Ordinal);
    public bool AutoResume { get; set; }
    public List<E2bVolumeMount> VolumeMounts { get; } = [];
    public Dictionary<string, byte[]> Files { get; } = new(StringComparer.Ordinal);
  }

  private sealed class FakeE2bClient : IE2bSandboxClient
  {
    public Dictionary<string, FakeE2bSandboxRecord> Sandboxes { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, E2bVolume> Volumes { get; } = new(StringComparer.Ordinal);
    public Dictionary<string, E2bSnapshot> Snapshots { get; } = new(StringComparer.Ordinal);
    public List<E2bNetworkUpdateOptions> NetworkUpdates { get; } = [];
    public List<int> KeepAliveCalls { get; } = [];
    public List<SandboxPtySize> PtyResizes { get; } = [];
    public List<string> PtyInputs { get; } = [];
    public bool PauseReturnsFalseNext { get; set; }
    public bool OmitPtyModule { get; set; }
    public bool FailNextNetworkUpdate { get; set; }
    public string EgressMode { get; set; } = "filtered";
    private int sbxSeq;
    private int volSeq;
    private int pidSeq = 100;
    private int descSeq;

    public bool SupportsReadHandle => true;

    public Task<IE2bSandboxHandle> CreateAsync(E2bCreateSandboxRequest request, CancellationToken cancel = default)
    {
      var id = $"e2b-sbx-{++sbxSeq}";
      var rec = new FakeE2bSandboxRecord(id, request.TemplateId) { AutoResume = request.AutoResume };
      foreach (var (k, v) in request.Metadata) rec.Metadata[k] = v;
      if (request.VolumeMounts is not null)
      {
        foreach (var (path, volName) in request.VolumeMounts)
          rec.VolumeMounts.Add(new E2bVolumeMount(volName, path));
      }
      Sandboxes[id] = rec;
      return Task.FromResult<IE2bSandboxHandle>(new FakeE2bHandle(this, rec));
    }

    public Task<IE2bSandboxHandle> ConnectAsync(string sandboxId, int? timeoutMs = null, CancellationToken cancel = default)
    {
      if (sandboxId == "trigger-500") throw new InvalidOperationException("E2B 503 service unavailable");
      if (!Sandboxes.TryGetValue(sandboxId, out var rec))
        throw new E2bSandboxNotFoundException($"Sandbox {sandboxId} not found");
      rec.State = "running";
      return Task.FromResult<IE2bSandboxHandle>(new FakeE2bHandle(this, rec));
    }

    public E2bPassiveReadHandle ReadHandle(string serialized)
    {
      var id = serialized.Split(':')[1];
      return new E2bPassiveReadHandle(id, (filePath, _) =>
      {
        if (!Sandboxes.TryGetValue(id, out var rec) || !rec.Files.TryGetValue(filePath, out var bytes))
          throw new E2bFileNotFoundException($"missing: {filePath}");
        return Task.FromResult(bytes);
      });
    }

    public Task<IReadOnlyList<E2bSandboxListItem>> ListAsync(CancellationToken cancel = default) =>
      Task.FromResult<IReadOnlyList<E2bSandboxListItem>>(Sandboxes.Values.Select(r =>
        new E2bSandboxListItem(r.SandboxId, r.State, r.TemplateId, [.. r.VolumeMounts])).ToArray());

    public Task<bool> KillAsync(string sandboxId, CancellationToken cancel = default) =>
      Task.FromResult(Sandboxes.Remove(sandboxId));

    public Task<E2bSandboxInfo> GetInfoAsync(string sandboxId, CancellationToken cancel = default)
    {
      if (sandboxId == "trigger-500") throw new InvalidOperationException("E2B 503 service unavailable");
      if (!Sandboxes.TryGetValue(sandboxId, out var rec))
        throw new E2bSandboxNotFoundException($"Sandbox {sandboxId} not found");
      return Task.FromResult(new E2bSandboxInfo(
        SandboxId: rec.SandboxId,
        Lifecycle: new E2bSandboxLifecycle(rec.AutoResume),
        TemplateId: rec.TemplateId,
        State: rec.State,
        Metadata: new Dictionary<string, string>(rec.Metadata, StringComparer.Ordinal),
        StartedAt: "2026-01-05T00:00:00Z",
        EndAt: "2026-01-05T01:00:00Z",
        VolumeMounts: [.. rec.VolumeMounts]));
    }

    public Task<E2bVolume> CreateVolumeAsync(string name, CancellationToken cancel = default)
    {
      if (Volumes.Values.Any(v => v.Name == name))
        throw new InvalidOperationException($"volume {name} already exists");
      var vol = new E2bVolume(name, $"vol-{++volSeq}");
      Volumes[vol.VolumeId] = vol;
      return Task.FromResult(vol);
    }

    public Task<IReadOnlyList<E2bVolume>> ListVolumesAsync(CancellationToken cancel = default) =>
      Task.FromResult<IReadOnlyList<E2bVolume>>([.. Volumes.Values]);

    public Task<bool> DestroyVolumeAsync(string volumeId, CancellationToken cancel = default) =>
      Task.FromResult(Volumes.Remove(volumeId));

    public Task<E2bSnapshot> CreateSnapshotAsync(string sandboxId, string name, CancellationToken cancel = default)
    {
      var snapId = $"team/{name}:latest";
      var snap = new E2bSnapshot(snapId, [snapId]);
      Snapshots[snapId] = snap;
      return Task.FromResult(snap);
    }

    public Task<IReadOnlyList<E2bSnapshot>> ListSnapshotsAsync(string? name = null, int? limit = null, CancellationToken cancel = default)
    {
      IEnumerable<E2bSnapshot> q = Snapshots.Values;
      if (!string.IsNullOrEmpty(name)) q = q.Where(s => s.SnapshotId.Contains($"/{name}:", StringComparison.Ordinal));
      return Task.FromResult<IReadOnlyList<E2bSnapshot>>(q.ToArray());
    }

    public Task<bool> DeleteSnapshotAsync(string snapshotId, CancellationToken cancel = default) =>
      Task.FromResult(Snapshots.Remove(snapshotId));

    private int NextPid() => Interlocked.Increment(ref pidSeq);
    private int NextDesc() => Interlocked.Increment(ref descSeq);

    private sealed class FakeE2bHandle(FakeE2bClient owner, FakeE2bSandboxRecord rec) : IE2bSandboxHandle
    {
      public string SandboxId => rec.SandboxId;
      public string? ReadDescriptor() => $"desc:{rec.SandboxId}:{owner.NextDesc()}";
      public IE2bPty? Pty => owner.OmitPtyModule ? null : new FakeE2bPty(owner);
      public bool SupportsDownloadUrl => true;

      public string GetHost(int port) => $"{port}-{rec.SandboxId}.e2b.app";

      public Task SetTimeoutAsync(int ms, CancellationToken cancel = default)
      {
        owner.KeepAliveCalls.Add(ms);
        return Task.CompletedTask;
      }

      public Task KillAsync(CancellationToken cancel = default)
      {
        owner.Sandboxes.Remove(rec.SandboxId);
        return Task.CompletedTask;
      }

      public Task<bool> PauseAsync(CancellationToken cancel = default)
      {
        rec.State = "paused";
        if (owner.PauseReturnsFalseNext)
        {
          owner.PauseReturnsFalseNext = false;
          return Task.FromResult(false);
        }
        return Task.FromResult(true);
      }

      public Task<bool> IsRunningAsync(CancellationToken cancel = default) =>
        Task.FromResult(rec.State == "running");

      public Task UpdateNetworkAsync(E2bNetworkUpdateOptions opts, CancellationToken cancel = default)
      {
        if (owner.FailNextNetworkUpdate)
        {
          owner.FailNextNetworkUpdate = false;
          throw new InvalidOperationException("network policy rejected");
        }
        owner.NetworkUpdates.Add(opts);
        return Task.CompletedTask;
      }

      public Task<string> ReadFileAsync(string path, CancellationToken cancel = default)
      {
        if (!rec.Files.TryGetValue(path, out var bytes))
          throw new E2bFileNotFoundException($"file not found: {path}");
        return Task.FromResult(Encoding.UTF8.GetString(bytes));
      }

      public Task<byte[]> ReadFileBytesAsync(string path, int? requestTimeoutMs = null, CancellationToken cancel = default)
      {
        if (!rec.Files.TryGetValue(path, out var bytes))
          throw new E2bFileNotFoundException($"file not found: {path}");
        return Task.FromResult(bytes);
      }

      public Task WriteFileAsync(string path, string content, CancellationToken cancel = default)
      {
        rec.Files[path] = Encoding.UTF8.GetBytes(content);
        return Task.CompletedTask;
      }

      public Task WriteFileBytesAsync(string path, byte[] data, CancellationToken cancel = default)
      {
        rec.Files[path] = data;
        return Task.CompletedTask;
      }

      public Task RemoveFileAsync(string path, CancellationToken cancel = default)
      {
        rec.Files.Remove(path);
        return Task.CompletedTask;
      }

      public Task<string> GetDownloadUrlAsync(string path, int useSignatureExpirationSeconds, CancellationToken cancel = default)
      {
        var expSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + Math.Max(1, useSignatureExpirationSeconds - 1);
        return Task.FromResult($"https://files.e2b.test/download?path={Uri.EscapeDataString(path)}&signature=sig-test&signature_expiration={expSec}");
      }

      public Task<SandboxExecResult> RunCommandAsync(string cmd, E2bCommandRunOptions? opts = null, CancellationToken cancel = default) =>
        Task.FromResult(new SandboxExecResult($"fg:{cmd}", "", 0));

      public Task<IE2bCommandHandle> RunCommandBackgroundAsync(string cmd, E2bCommandRunOptions opts, CancellationToken cancel = default)
      {
        var pid = owner.NextPid();
        if (cmd.StartsWith("curl ", StringComparison.Ordinal) && cmd.Contains("%{http_code}", StringComparison.Ordinal))
        {
          var isAllow = cmd.Contains("registry.npmjs.org", StringComparison.Ordinal);
          var isDenyHost = cmd.Contains("example.com", StringComparison.Ordinal);
          var output = owner.EgressMode switch
          {
            "filtered" => isAllow ? "200" : "000",
            "open" => isAllow || isDenyHost ? "200" : "000",
            _ => "000"
          };
          opts.OnStdout?.Invoke(output);
          return Task.FromResult<IE2bCommandHandle>(new ImmediateCommandHandle(pid, new SandboxExecResult(output, "", 0)));
        }
        if (cmd.StartsWith("ls -la --time-style=+%s ", StringComparison.Ordinal))
        {
          if (cmd.Contains("/missing", StringComparison.Ordinal))
          {
            var err = "ls: cannot access '/missing/': No such file or directory";
            opts.OnStderr?.Invoke(err);
            return Task.FromResult<IE2bCommandHandle>(new ThrowingCommandHandle(pid, new SandboxExecResult("", err, 2)));
          }
          var output = string.Join('\n', [
            "total 8",
            "drwxr-xr-x 2 root root 4096 1700000000 .",
            "drwxr-xr-x 3 root root 4096 1700000000 ..",
            "drwxr-xr-x 2 root root 4096 1700000001 src",
            "-rw-r--r-- 1 root root 120 1700000002 index.ts",
            "lrwxrwxrwx 1 root root 7 1700000003 .claude -> .agents"
          ]) + "\n";
          opts.OnStdout?.Invoke(output);
          return Task.FromResult<IE2bCommandHandle>(new ImmediateCommandHandle(pid, new SandboxExecResult(output, "", 0)));
        }
        if (cmd.Contains("__FAIL_EXIT_7__", StringComparison.Ordinal))
        {
          opts.OnStderr?.Invoke("boom\n");
          return Task.FromResult<IE2bCommandHandle>(new ThrowingCommandHandle(pid, new SandboxExecResult("", "boom\n", 7)));
        }
        if (cmd.Contains("__SPAWN_PIPE__", StringComparison.Ordinal))
        {
          opts.OnStdout?.Invoke("early-out\n");
          opts.OnStderr?.Invoke("early-err\n");
          return Task.FromResult<IE2bCommandHandle>(new InteractivePipeHandle(pid, opts.OnStdout));
        }
        if (cmd.Contains("tar -czf ", StringComparison.Ordinal) || cmd.Contains("du -sb ", StringComparison.Ordinal))
        {
          var m = Regex.Match(cmd, @"(/[^\s'""]+\.tar\.gz)");
          if (m.Success) rec.Files[m.Groups[1].Value] = Encoding.UTF8.GetBytes("E2B-GZIP-TAR-DATA");
          var output = cmd.Contains("du -sb ", StringComparison.Ordinal) ? "17\n" : "";
          opts.OnStdout?.Invoke(output);
          return Task.FromResult<IE2bCommandHandle>(new ImmediateCommandHandle(pid, new SandboxExecResult(output, "", 0)));
        }
        var okOut = $"ok:{cmd}";
        opts.OnStdout?.Invoke(okOut);
        return Task.FromResult<IE2bCommandHandle>(new ImmediateCommandHandle(pid, new SandboxExecResult(okOut, "", 0)));
      }
    }

    private sealed class ImmediateCommandHandle(int pid, SandboxExecResult result) : IE2bCommandHandle
    {
      public int Pid => pid;
      public string? Stdout => result.Stdout;
      public string? Stderr => result.Stderr;
      public int? ExitCode => result.ExitCode;
      public Task<SandboxExecResult> WaitAsync(CancellationToken cancel = default) => Task.FromResult(result);
      public Task SendStdinAsync(string data, CancellationToken cancel = default) => Task.CompletedTask;
      public Task<bool> KillAsync(CancellationToken cancel = default) => Task.FromResult(true);
    }

    private sealed class ThrowingCommandHandle(int pid, SandboxExecResult result) : IE2bCommandHandle
    {
      public int Pid => pid;
      public string? Stdout => result.Stdout;
      public string? Stderr => result.Stderr;
      public int? ExitCode => result.ExitCode;
      public Task<SandboxExecResult> WaitAsync(CancellationToken cancel = default) =>
        Task.FromException<SandboxExecResult>(new E2bCommandExitException(result));
      public Task SendStdinAsync(string data, CancellationToken cancel = default) => Task.CompletedTask;
      public Task<bool> KillAsync(CancellationToken cancel = default) => Task.FromResult(true);
    }

    private sealed class InteractivePipeHandle(int pid, Action<string>? onStdout) : IE2bCommandHandle
    {
      private readonly TaskCompletionSource<SandboxExecResult> tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
      public int Pid => pid;
      public string? Stdout => "early-out\n";
      public string? Stderr => "early-err\n";
      public int? ExitCode => null;
      public Task<SandboxExecResult> WaitAsync(CancellationToken cancel = default) => tcs.Task;
      public Task SendStdinAsync(string data, CancellationToken cancel = default)
      {
        onStdout?.Invoke($"echo:{data}");
        if (data.Contains("QUIT", StringComparison.Ordinal))
          tcs.TrySetResult(new SandboxExecResult("", "", 0));
        return Task.CompletedTask;
      }
      public Task<bool> KillAsync(CancellationToken cancel = default)
      {
        tcs.TrySetResult(new SandboxExecResult("", "", 143));
        return Task.FromResult(true);
      }
    }

    private sealed class FakeE2bPty(FakeE2bClient owner) : IE2bPty
    {
      private readonly ConcurrentDictionary<int, TaskCompletionSource<SandboxExecResult>> resolvers = new();

      public Task<IE2bCommandHandle> CreateAsync(E2bPtyCreateOptions opts, CancellationToken cancel = default)
      {
        var pid = owner.NextPid();
        opts.OnData(Encoding.UTF8.GetBytes("pty-banner\n"));
        var tcs = new TaskCompletionSource<SandboxExecResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        resolvers[pid] = tcs;
        return Task.FromResult<IE2bCommandHandle>(new PtyCommandHandle(pid, tcs));
      }

      public Task SendInputAsync(int pid, byte[] data, CancellationToken cancel = default)
      {
        owner.PtyInputs.Add(Encoding.UTF8.GetString(data));
        return Task.CompletedTask;
      }

      public Task ResizeAsync(int pid, SandboxPtySize size, CancellationToken cancel = default)
      {
        owner.PtyResizes.Add(size);
        return Task.CompletedTask;
      }

      public Task<bool> KillAsync(int pid, CancellationToken cancel = default)
      {
        if (resolvers.TryRemove(pid, out var tcs))
          tcs.TrySetResult(new SandboxExecResult("", "", 0));
        return Task.FromResult(true);
      }

      private sealed class PtyCommandHandle(int pid, TaskCompletionSource<SandboxExecResult> tcs) : IE2bCommandHandle
      {
        public int Pid => pid;
        public string? Stdout => null;
        public string? Stderr => null;
        public int? ExitCode => null;
        public Task<SandboxExecResult> WaitAsync(CancellationToken cancel = default) => tcs.Task;
        public Task SendStdinAsync(string data, CancellationToken cancel = default) => Task.CompletedTask;
        public Task<bool> KillAsync(CancellationToken cancel = default)
        {
          tcs.TrySetResult(new SandboxExecResult("", "", 0));
          return Task.FromResult(true);
        }
      }
    }
  }

  [Fact]
  public async Task E2bCodeSandboxMatchesPublishedContract()
  {
    var expected = await Published.RunJson("code-sandbox-docker-e2b.mjs", "{\"mode\":\"e2b\"}");

    // 1. Pure exports, missing key guard & ClassifyEgressProbe
    AssertJsonEqual(expected["nonPublicCidrs"], JsonSerializer.SerializeToNode(E2bCodeSandboxProvider.NonPublicIpv4Cidrs), "nonPublicCidrs");

    var noKeyProvider = new E2bCodeSandboxProvider(new E2bCodeSandboxConfig(), env: _ => null);
    AssertJsonEqual(expected["missingKeyErr"], await CaptureVoidAsync(() => noKeyProvider.ListAsync("u1")), "missingKeyErr");

    AssertJsonEqual(expected["classify"]!["filtered"], ToVerdictJson(E2bCodeSandboxProvider.ClassifyEgressProbe(new("200", "000", "000"))), "classify.filtered");
    AssertJsonEqual(expected["classify"]!["openHost"], ToVerdictJson(E2bCodeSandboxProvider.ClassifyEgressProbe(new("200", "301", "000"))), "classify.openHost");
    AssertJsonEqual(expected["classify"]!["openIp"], ToVerdictJson(E2bCodeSandboxProvider.ClassifyEgressProbe(new("200", "000", "200"))), "classify.openIp");
    AssertJsonEqual(expected["classify"]!["noNetwork"], ToVerdictJson(E2bCodeSandboxProvider.ClassifyEgressProbe(new("000", "000", "000"))), "classify.noNetwork");
    AssertJsonEqual(expected["classify"]!["unreadable"], ToVerdictJson(E2bCodeSandboxProvider.ClassifyEgressProbe(new("200", "garbage", "000"))), "classify.unreadable");

    // 2. Provider with injectable IE2bSandboxClient (1:1 parity with published contract)
    var fake = new FakeE2bClient();
    var store = new InMemoryE2bReadHandleStore();
    var provider = new E2bCodeSandboxProvider(
      new E2bCodeSandboxConfig(
        ApiKey: "e2b_test_key",
        TemplateId: "molecule-superset",
        DefaultPreviewPort: 5173,
        DefaultTimeoutMs: 600_000,
        DefaultAllowOut: ["registry.npmjs.org"],
        ReadHandleStore: store),
      clientOverride: fake);

    Assert.Equal(expected["providerName"]!.GetValue<string>(), provider.Name);
    Assert.Equal(expected["hostingCapabilities"]!["longLived"]!.GetValue<bool>(), provider.HostingCapabilities.LongLived);
    Assert.Equal(expected["hostingCapabilities"]!["routable"]!.GetValue<bool>(), provider.HostingCapabilities.Routable);

    // Volume without mountPath throws
    var volNoMountErr = await CaptureVoidAsync(() =>
      provider.CreateAsync(new SandboxConfig(ProjectId: "proj-bad", VolumeName: "vol-a")));
    AssertJsonEqual(expected["volNoMountErr"], volNoMountErr, "volNoMountErr");

    // Network policy failure at create cleans up sandbox before rethrowing
    fake.FailNextNetworkUpdate = true;
    var createNetFailErr = await CaptureVoidAsync(() => provider.CreateAsync(new SandboxConfig(ProjectId: "proj-netfail")));
    AssertJsonEqual(expected["createNetFailErr"], createNetFailErr, "createNetFailErr");
    Assert.Equal(expected["sandboxesAfterNetFail"]!.GetValue<int>(), fake.Sandboxes.Count);

    // Volumes
    await provider.CreateVolumeAsync("vol-data");
    await provider.CreateVolumeAsync("vol-data");
    Assert.Equal(expected["volumes"]!["volExists"]!.GetValue<bool>(), await provider.VolumeExistsAsync("vol-data"));
    Assert.Equal(expected["volumes"]!["volAbsent"]!.GetValue<bool>(), await provider.VolumeExistsAsync("vol-none"));

    // Create with volume + mountPath
    var sbx = await provider.CreateAsync(new SandboxConfig(
      ProjectId: "proj-e2b-1",
      VolumeName: "vol-data",
      VolumeMountPath: "/workspace/app",
      Env: new Dictionary<string, string> { ["MODE"] = "test" }));

    var volsAttached = new JsonArray((await provider.ListVolumesAsync())
      .Select(v => new JsonObject { ["name"] = v.Name, ["attached"] = v.Attached })
      .ToArray());
    AssertJsonEqual(expected["volumes"]!["volumesWithAttached"], volsAttached, "volumes.attached");

    // Preview URL
    Assert.Equal(expected["preview"]!["previewDefault"]!.GetValue<string>(), sbx.GetPreviewUrl());
    Assert.Equal(expected["preview"]!["preview4000"]!.GetValue<string>(), sbx.GetPreviewUrl(4000));

    // Describe / Get / List
    var descRunning = await provider.DescribeAsync(sbx.Id);
    Assert.Equal(expected["lookup"]!["describedRunningStatus"]!.GetValue<string>(), descRunning?.Status);
    Assert.Equal(expected["lookup"]!["describedRunningProjectId"]!.GetValue<string>(), descRunning?.ProjectId);
    Assert.Null(await provider.DescribeAsync("does-not-exist"));
    AssertJsonEqual(expected["lookup"]!["described500"], await CaptureVoidAsync(() => provider.DescribeAsync("trigger-500")), "lookup.described500");
    Assert.Null(await provider.GetAsync("does-not-exist"));
    AssertJsonEqual(expected["lookup"]!["get500"], await CaptureVoidAsync(() => provider.GetAsync("trigger-500")), "lookup.get500");
    Assert.Equal(expected["lookup"]!["listedRunningCount"]!.GetValue<int>(), (await provider.ListAsync("u1")).Count);

    // Exec
    AssertJsonEqual(expected["exec"]!["execOk"], ToExecJson(await sbx.ExecAsync("echo hello")), "exec.ok");
    AssertJsonEqual(expected["exec"]!["execFail"], ToExecJson(await sbx.ExecAsync("echo __FAIL_EXIT_7__")), "exec.fail");

    // Files
    var binSbx = (IBinaryFileSandbox)sbx;
    await sbx.WriteFileAsync("/workspace/app/hi.txt", "hello e2b");
    Assert.Equal(expected["files"]!["readText"]!.GetValue<string>(), await sbx.ReadFileAsync("/workspace/app/hi.txt"));
    await binSbx.WriteFileBytesAsync("/workspace/app/bin.dat", [1, 2, 3, 4]);
    AssertJsonEqual(expected["files"]!["readBytes"], JsonSerializer.SerializeToNode((await binSbx.ReadFileBytesAsync("/workspace/app/bin.dat")).Select(b => (int)b).ToArray()), "files.readBytes");
    AssertJsonEqual(expected["files"]!["dirList"], new JsonArray((await sbx.ReadDirAsync("/workspace/app")).Select(ToDirEntryJson).ToArray()), "files.dirList");
    AssertJsonEqual(expected["files"]!["dirMissing"], await CaptureVoidAsync(() => sbx.ReadDirAsync("/missing")), "files.dirMissing");

    // Passive readOnly
    var passive = await provider.ReadOnlyAsync(sbx.Id);
    Assert.NotNull(passive?.ReadFileBytesAsync);
    Assert.Equal(expected["passive"]!["passiveBytes"]!.GetValue<string>(), Encoding.UTF8.GetString(await passive.ReadFileBytesAsync!("/workspace/app/hi.txt", CancellationToken.None)));
    AssertJsonEqual(expected["passive"]!["passiveMissing"], await CaptureVoidAsync(() => passive.ReadFileBytesAsync!("/workspace/app/missing.txt", CancellationToken.None)), "passive.missing");

    // Spawn (pipe with backlog replay + close)
    var spawnSbx = (ISpawnCapableSandbox)sbx;
    var pipeProc = await spawnSbx.SpawnAsync("echo __SPAWN_PIPE__");
    var pipeOut = new List<string>();
    var pipeErr = new List<string>();
    var pipeDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    pipeProc.OnClose(() => pipeDone.TrySetResult());
    pipeProc.OnStdout(d => pipeOut.Add(d));
    pipeProc.OnStderr(d => pipeErr.Add(d));
    pipeProc.Write("hello\n");
    pipeProc.Write("QUIT\n");
    await pipeDone.Task;
    AssertJsonEqual(expected["spawn"]!["pipeOut"], JsonSerializer.SerializeToNode(pipeOut), "spawn.pipeOut");
    AssertJsonEqual(expected["spawn"]!["pipeErr"], JsonSerializer.SerializeToNode(pipeErr), "spawn.pipeErr");

    // Spawn (PTY + resize + input + kill)
    var ptyProc = await spawnSbx.SpawnAsync("bash", new SandboxSpawnOptions(Pty: new SandboxPtySize(80, 24)));
    var ptyOut = new List<string>();
    var ptyDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    ptyProc.OnClose(() => ptyDone.TrySetResult());
    ptyProc.OnStdout(d => ptyOut.Add(d));
    ptyProc.Resize(new SandboxPtySize(120, 40));
    ptyProc.Write("ls\n");
    // Give async fire-and-forget PTY writes a brief turn to flush before kill
    await Task.Delay(25);
    ptyProc.Kill();
    await ptyDone.Task;
    AssertJsonEqual(expected["spawn"]!["ptyOut"], JsonSerializer.SerializeToNode(ptyOut), "spawn.ptyOut");
    Assert.Single(fake.PtyResizes);
    Assert.Equal(120, fake.PtyResizes[0].Cols);
    Assert.Equal(40, fake.PtyResizes[0].Rows);
    AssertJsonEqual(expected["spawn"]!["ptyInputs"], JsonSerializer.SerializeToNode(fake.PtyInputs), "spawn.ptyInputs");

    // Spawn PTY when SDK lacks pty throws
    fake.OmitPtyModule = true;
    var noPtySbx = (ISpawnCapableSandbox)(await provider.GetAsync(sbx.Id))!;
    AssertJsonEqual(expected["spawn"]!["ptyMissingErr"], await CaptureVoidAsync(() => noPtySbx.SpawnAsync("bash", new SandboxSpawnOptions(Pty: new SandboxPtySize(80, 24)))), "spawn.ptyMissingErr");
    fake.OmitPtyModule = false;

    // keepAlive & applyNetwork
    await ((IKeepAliveSandbox)sbx).KeepAliveAsync(900_000);
    Assert.Equal(expected["keepAliveLastMs"]!.GetValue<int>(), fake.KeepAliveCalls[^1]);

    var netSbx = (INetworkPolicySandbox)sbx;
    await netSbx.ApplyNetworkAsync(["api.github.com"]);
    await netSbx.ApplyNetworkAsync([], open: true);
    await netSbx.ApplyNetworkAsync([]); // no-op

    // Archive export + import + exportArchive
    var expSbx = (IExpiringArchiveExportSandbox)sbx;
    AssertJsonEqual(
      expected["expArchiveMissingLimitErr"],
      await CaptureVoidAsync(() => expSbx.ExportArchiveAsync("/workspace/app", new SandboxArchiveExportOptions(1024 * 1024, 0))),
      "expArchiveMissingLimitErr");
    await using (var lease = await expSbx.ExportArchiveAsync("/workspace/app", new SandboxArchiveExportOptions(1024 * 1024, 30_000)))
    {
      Assert.StartsWith("https://files.e2b.test/download?", lease.Url, StringComparison.Ordinal);
    }
    await ((IArchiveImportSandbox)sbx).ImportFilesAsync("/workspace/app", BytesStream(Encoding.UTF8.GetBytes("TAR-DATA")));

    // Hibernate / resume / sleeping describe / readOnly null
    var hibSbx = (IHibernatableSandbox)sbx;
    AssertJsonEqual(expected["hibernate"]!["hib1"], ToHibernationJson(await hibSbx.HibernateAsync()), "hibernate.hib1");
    Assert.Equal(expected["lookup"]!["describedPausedStatus"]!.GetValue<string>(), (await provider.DescribeAsync(sbx.Id))?.Status);
    Assert.Null(await provider.ReadOnlyAsync(sbx.Id));
    Assert.Equal(expected["lookup"]!["listedWhilePausedCount"]!.GetValue<int>(), (await provider.ListAsync("u1")).Count);
    fake.PauseReturnsFalseNext = true;
    AssertJsonEqual(expected["hibernate"]!["hibAlreadyPaused"], ToHibernationJson(await hibSbx.HibernateAsync()), "hibernate.alreadyPaused");
    AssertJsonEqual(expected["hibernate"]!["res1"], ToHibernationJson(await hibSbx.ResumeAsync()), "hibernate.res1");

    // Snapshots
    AssertJsonEqual(
      expected["snapshots"]!["commitMountedVolErr"],
      await CaptureVoidAsync(() => provider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "snap-bad", CapturePaths: ["/workspace/app/sub"]))),
      "snapshots.commitMountedVolErr");
    var snap = await provider.CommitTemplateAsync(new CommitTemplateOptions(sbx.Id, "snap-clean", CapturePaths: ["/opt/clean"]));
    Assert.Equal(expected["snapshots"]!["committedSnapId"]!.GetValue<string>(), snap.Id);
    Assert.Equal(expected["snapshots"]!["committedSnapRef"]!.GetValue<string>(), snap.Ref);
    Assert.Equal(expected["snapshots"]!["gotSnapId"]!.GetValue<string>(), (await provider.GetTemplateAsync("snap-clean"))?.Id);
    Assert.Equal(expected["snapshots"]!["listedSnapsCount"]!.GetValue<int>(), (await provider.ListTemplatesAsync()).Count);
    await provider.RemoveTemplateAsync("snap-clean");
    Assert.Null(await provider.GetTemplateAsync("snap-clean"));

    // Verify egress
    fake.EgressMode = "filtered";
    Assert.Equal(expected["egress"]!["filtered"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
    fake.EgressMode = "open";
    Assert.Equal(expected["egress"]!["open"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);
    fake.EgressMode = "no-network";
    Assert.Equal(expected["egress"]!["noNet"]!.GetValue<string>(), (await provider.VerifyEgressAsync()).State);

    // Network updates parity
    var actualNetUpdates = new JsonArray(fake.NetworkUpdates.Select(u =>
    {
      var o = new JsonObject();
      if (u.AllowOut is not null) o["allowOut"] = JsonSerializer.SerializeToNode(u.AllowOut);
      if (u.DenyOut is not null) o["denyOut"] = JsonSerializer.SerializeToNode(u.DenyOut);
      return o;
    }).ToArray());
    AssertJsonEqual(expected["networkUpdates"], actualNetUpdates, "networkUpdates");

    // Cleanup
    await sbx.DeleteFileAsync("/workspace/app/hi.txt");
    await provider.DestroyAsync(sbx.Id);
    await provider.RemoveVolumeAsync("vol-data");
    Assert.Equal(expected["volumes"]!["volExistsAfter"]!.GetValue<bool>(), await provider.VolumeExistsAsync("vol-data"));

    // 3. Real E2bHttpSandboxClient wire round-trip against local Kestrel HTTP stub
    var httpBuilder = WebApplication.CreateSlimBuilder();
    httpBuilder.Logging.ClearProviders();
    httpBuilder.WebHost.UseUrls("http://127.0.0.1:0");
    var httpApp = httpBuilder.Build();
    var httpSandboxes = new ConcurrentDictionary<string, string>(StringComparer.Ordinal);
    httpApp.Run(async ctx =>
    {
      var path = ctx.Request.Path.Value ?? "/";
      var method = ctx.Request.Method;
      ctx.Response.ContentType = "application/json";
      if (method == "POST" && path == "/sandboxes")
      {
        httpSandboxes["http-sbx-1"] = "running";
        ctx.Response.StatusCode = 201;
        await ctx.Response.WriteAsync("{\"sandboxID\":\"http-sbx-1\",\"clientID\":\"cli-1\",\"envdAccessToken\":\"tok-1\"}");
        return;
      }
      if (method == "GET" && path == "/sandboxes/http-sbx-1")
      {
        if (!httpSandboxes.TryGetValue("http-sbx-1", out var st))
        {
          ctx.Response.StatusCode = 404;
          await ctx.Response.WriteAsync("{\"message\":\"not found\"}");
          return;
        }
        ctx.Response.StatusCode = 200;
        await ctx.Response.WriteAsync($"{{\"sandboxID\":\"http-sbx-1\",\"templateID\":\"base\",\"state\":\"{st}\",\"metadata\":{{\"projectId\":\"proj-http\"}}}}");
        return;
      }
      if (method == "POST" && path == "/sandboxes/http-sbx-1/pause")
      {
        httpSandboxes["http-sbx-1"] = "paused";
        ctx.Response.StatusCode = 204;
        return;
      }
      if (method == "DELETE" && path == "/sandboxes/http-sbx-1")
      {
        httpSandboxes.TryRemove("http-sbx-1", out _);
        ctx.Response.StatusCode = 204;
        return;
      }
      ctx.Response.StatusCode = 404;
      await ctx.Response.WriteAsync("{\"message\":\"not found\"}");
    });
    await httpApp.StartAsync();
    try
    {
      var httpUrl = httpApp.Urls.First();
      var httpProvider = new E2bCodeSandboxProvider(new E2bCodeSandboxConfig(
        ApiKey: "e2b_wire_key",
        BaseUrl: httpUrl,
        GuestBaseUrl: httpUrl));
      var wireSbx = await httpProvider.CreateAsync(new SandboxConfig(ProjectId: "proj-http"));
      Assert.Equal("http-sbx-1", wireSbx.Id);
      Assert.Equal("running", (await httpProvider.DescribeAsync("http-sbx-1"))?.Status);
      await ((IHibernatableSandbox)wireSbx).HibernateAsync();
      Assert.Equal("sleeping", (await httpProvider.DescribeAsync("http-sbx-1"))?.Status);
      await httpProvider.DestroyAsync("http-sbx-1");
      Assert.Null(await httpProvider.DescribeAsync("http-sbx-1"));
    }
    finally
    {
      await httpApp.StopAsync();
      await httpApp.DisposeAsync();
    }
  }
}
