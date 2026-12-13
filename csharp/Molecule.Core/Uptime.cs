using Molecule.Core.Delegates;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public interface IUptime
{
  Task<JsonObject> Probe(JsonObject spec);
}
public sealed record ResolvedAddress(string Address, int Family);
public sealed class Uptime(Bonds bonds) : ProviderFacade<IUptime>(bonds, "uptime", "Uptime provider not configured. Call setProvider() first.")
{
  public Task<JsonObject> Probe(JsonObject spec) => GetProvider().Probe(spec);
  public static readonly object Limits = new { maxUrlChars = 2048, minTimeoutMs = 1000, maxTimeoutMs = 30000, defaultTimeoutMs = 10000, maxExpectTextChars = 256, defaultDegradedLatencyMs = 2000, maxDegradedLatencyMs = 30000, maxRedirects = 3, maxBodyBytes = 1000000 };
  internal static bool Between(JsonNode? n, int min, int max) => n?.GetValueKind() == JsonValueKind.Number && n.Deserialize<double>() is var value && double.IsInteger(value) && value >= min && value <= max;
  public static JsonObject ValidateProbeSpec(JsonNode? raw)
  {
    static JsonObject Bad(string message) => new() { ["ok"] = false, ["message"] = message };
    if (raw is not JsonObject s) return Bad("\"spec\" must be an object with a \"url\".");
    if (s["url"]?.GetValueKind() != JsonValueKind.String || s["url"]!.ToString().Length is 0 or > 2048) return Bad("\"url\" must be 1-2048 characters.");
    var url = s["url"]!.ToString();
    if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")) return Bad("\"url\" must be an absolute http(s) URL.");
    var method = s.ContainsKey("method") ? s["method"]?.ToString() : "GET";
    if (method is not ("GET" or "HEAD")) return Bad("\"method\" must be \"GET\" or \"HEAD\".");
    if (s.ContainsKey("timeoutMs") && !Between(s["timeoutMs"], 1000, 30000)) return Bad("\"timeoutMs\" must be an integer from 1000 to 30000.");
    if (s.ContainsKey("expectStatus") && !Between(s["expectStatus"], 100, 599)) return Bad("\"expectStatus\" must be an integer from 100 to 599.");
    if (s.ContainsKey("expectText"))
    {
      if (s["expectText"]?.GetValueKind() != JsonValueKind.String || s["expectText"]!.ToString().Length is 0 or > 256) return Bad("\"expectText\" must be 1-256 characters.");
      if (method == "HEAD") return Bad("\"expectText\" needs the body — HEAD carries none; use GET.");
    }
    if (s.ContainsKey("degradedLatencyMs") && !Between(s["degradedLatencyMs"], 0, 30000)) return Bad("\"degradedLatencyMs\" must be an integer from 0 to 30000.");
    var spec = new JsonObject { ["url"] = url, ["method"] = method, ["timeoutMs"] = s["timeoutMs"]?.DeepClone() ?? 10000, ["degradedLatencyMs"] = s["degradedLatencyMs"]?.DeepClone() ?? 2000 };
    foreach (var key in new[] { "expectStatus", "expectText" }) if (s.ContainsKey(key)) spec[key] = s[key]!.DeepClone();
    return new JsonObject { ["ok"] = true, ["spec"] = spec };
  }
  public static JsonObject DeriveProbeStatus(JsonObject observation, JsonObject spec)
  {
    static JsonObject Result(string status, string? message = null)
    {
      var result = new JsonObject { ["status"] = status }; if (message != null) result["message"] = message; return result;
    }
    if (observation["failure"] is { } error) return Result("down", error.ToString());
    if (observation["httpStatus"] is not { } raw) return Result("down", "No response arrived.");
    var status = raw.Deserialize<int>();
    string state = "operational"; string? msg = null;
    if (spec["expectStatus"] is { } wanted)
    {
      if (wanted.Deserialize<double>() != status) { state = "down"; msg = $"\"expectStatus\" wanted {wanted}, got {status}."; }
    }
    else if (status is >= 300 and < 400) { state = "degraded"; msg = $"Ended on a redirect status ({status})."; }
    else if (status is < 200 or >= 400) { state = "down"; msg = $"HTTP {status}."; }
    if (spec.ContainsKey("expectText") && observation["expectTextMatched"]?.GetValueKind() == JsonValueKind.False) return Result("down", "\"expectText\" not found in the first 1000000 bytes" + (msg == null ? "" : " — " + msg) + ".");
    if (state == "operational" && observation["latencyMs"] is { } latency && latency.Deserialize<double>() > spec["degradedLatencyMs"]!.Deserialize<double>()) return Result("degraded", $"Responded in {latency}ms (degraded threshold {spec["degradedLatencyMs"]}ms).");
    return Result(state, msg);
  }
  public static bool IsPublicIpv4(string address)
  {
    var quad = address.Split('.');
    if (quad.Length != 4 || quad.Any(p => !byte.TryParse(p, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out _))) return false;
    var v = quad.Select(byte.Parse).ToArray();
    return v is not ([0 or 10 or 127 or >= 224, _, _, _] or [100, >= 64 and <= 127, _, _] or [169, 254, _, _] or [172, >= 16 and <= 31, _, _] or [192, 168, _, _] or [192, 0, 0 or 2, _] or [198, 18 or 19, _, _] or [198, 51, 100, _] or [203, 0, 113, _]);
  }
  public static byte[]? Ipv6ToBytes(string? value) => value != null && !value.Contains('%') && !value.Contains('[') && IPAddress.TryParse(value, out var ip) && ip.AddressFamily == AddressFamily.InterNetworkV6 ? ip.GetAddressBytes() : null;
  public static bool IsPublicIpv6(string? value)
  {
    if (Ipv6ToBytes(value) is not { } bytes) return false;
    var address = new IPAddress(bytes);
    if (address.IsIPv4MappedToIPv6) return IsPublicIpv4(address.MapToIPv4().ToString());
    return (bytes[0] & 224) == 32 && bytes is not ([32, 2, ..] or [32, 1, 13, 184, ..] or [32, 1, 0, <= 3, ..]);
  }
  public static bool IsDialable(IEnumerable<ResolvedAddress> addresses) => addresses.All(a => a.Family == 6 ? IsPublicIpv6(a.Address) : IsPublicIpv4(a.Address));
  public static async Task<ResolvedAddress?> ResolvePublicAddress(string hostname, Func<string, Task<IPAddress[]>>? lookup = null)
  {
    var answers = IPAddress.TryParse(hostname, out var literal) ? [literal] : await (lookup ?? Dns.GetHostAddressesAsync)(hostname);
    var rows = answers.Select(ip => new ResolvedAddress(literal != null ? hostname : ip.ToString(), ip.AddressFamily == AddressFamily.InterNetworkV6 ? 6 : 4)).ToArray();
    return IsDialable(rows) ? rows.FirstOrDefault() : null;
  }
}

public sealed partial class Hosted : IUptime
{
  private static JsonObject Checked(JsonObject input)
  {
    var result = Uptime.ValidateProbeSpec(input);
    return result["spec"]?.AsObject() ?? throw Invalid(result["message"]!.ToString());
  }
  public async Task<JsonObject> Probe(JsonObject spec)
  {
    var result = await Post("uptime", "uptime/probe", Checked(spec), 45000) as JsonObject;
    if (result?["status"]?.GetValueKind() != JsonValueKind.String || result["checkedAt"]?.GetValueKind() != JsonValueKind.String) throw new HostedError("molecule.dev returned no probe verdict.", 502, "hostedServices.error.upstreamFailed");
    return result;
  }
  public async Task<JsonObject> ScheduleMonitor(JsonObject input)
  {
    if (!Uptime.Between(input["intervalSeconds"], 60, 86400)) throw Invalid("\"intervalSeconds\" must be a whole number between 60 and 86400.");
    var spec = Checked(input);
    foreach (var field in new[] { "intervalSeconds", "id", "alertPush", "paused" }) if (input.ContainsKey(field)) spec[field] = input[field]?.DeepClone();
    var result = await Post("uptime", "uptime/schedule", spec, 45000);
    if (result["monitor"] is not JsonObject monitor || string.IsNullOrEmpty(monitor["id"]?.ToString())) throw new HostedError("molecule.dev returned no monitor.", 502, "hostedServices.error.upstreamFailed");
    return monitor;
  }
  public async Task<JsonArray> ListMonitors() => (await Post("uptime", "uptime/monitors", new(), 45000))["monitors"]?.AsArray() ?? [];
  public async Task<JsonNode> MonitorHistory(string monitorId, double limit = 100)
  {
    if (monitorId.Length == 0) throw Invalid("\"monitorId\" is required.");
    if (!double.IsInteger(limit) || limit is < 1 or > 500) throw Invalid("\"limit\" must be a whole number between 1 and 500.");
    return await Post("uptime", "uptime/history", new() { ["monitorId"] = monitorId, ["limit"] = limit }, 45000);
  }
  public async Task<JsonNode> RemoveMonitor(string id)
  {
    if (id.Length == 0) throw Invalid("\"id\" is required.");
    return await Post("uptime", "uptime/remove", new() { ["id"] = id }, 45000);
  }
}
